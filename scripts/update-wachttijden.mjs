#!/usr/bin/env node
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { collect, test as testRegional } from './beschikbaarheid.mjs';

const execFileAsync=promisify(execFile);
const here=path.dirname(fileURLToPath(import.meta.url));
const root=path.resolve(here,'..');
const embeddedOnly=process.argv.includes('--embedded-only');
const html=await fs.readFile(path.join(root,'index.html'),'utf8');
const scripts=[...html.matchAll(/<script>([\s\S]*?)<\/script>/gi)];
if(!scripts.length)throw new Error('Geen inline script gevonden in index.html');
const code=scripts.at(-1)[1];
const MAX_BYTES=12*1024*1024;
const REMOTE_TIMEOUT_MS=20000;
const nativeFetch=globalThis.fetch;

class FakeElement{
  constructor(id){
    this.id=id;
    this.value=id==='offerType'?'__regular__':'';
    this.innerHTML='';this.textContent='';this.hidden=false;this.disabled=false;
    this.className='';this.title='';
  }
  addEventListener(){} showModal(){} close(){}
}
const elements=new Map();
const getElement=selector=>{
  const id=String(selector).replace(/^#/,'');
  if(!elements.has(id))elements.set(id,new FakeElement(id));
  return elements.get(id);
};
const storage=new Map();

function jsonResponse(payload,status=200){
  return new Response(JSON.stringify(payload),{status,headers:{'content-type':'application/json; charset=utf-8'}});
}
function decodeEntities(text){
  const named={nbsp:' ',amp:'&',lt:'<',gt:'>',quot:'"',apos:"'",euro:'€',ndash:'–',mdash:'—'};
  return text.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi,(all,key)=>{
    if(key[0]==='#'){
      const hex=key[1]?.toLowerCase()==='x';
      const value=parseInt(key.slice(hex?2:1),hex?16:10);
      return Number.isFinite(value)?String.fromCodePoint(value):all;
    }
    return named[key.toLowerCase()]??all;
  });
}
function normalizeText(text){
  return decodeEntities(text)
    .replace(/\r\n?/g,'\n')
    .replace(/[\t\u00a0 ]+/g,' ')
    .replace(/ *\n */g,'\n')
    .replace(/\n{3,}/g,'\n\n')
    .trim();
}
function extractHtml(raw,finalUrl){
  const titleMatch=raw.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title=titleMatch?normalizeText(titleMatch[1].replace(/<[^>]+>/g,' ')):'';
  const links=[];
  for(const match of raw.matchAll(/href\s*=\s*["']([^"']+)["']/gi)){
    try{
      const absolute=new URL(decodeEntities(match[1]),finalUrl).href;
      if(/^https?:/i.test(absolute))links.push(absolute);
    }catch{}
  }
  let text=raw
    .replace(/<(script|style|noscript|svg|canvas)\b[^>]*>[\s\S]*?<\/\1>/gi,' ')
    .replace(/<br\s*\/?\s*>/gi,'\n')
    .replace(/<\/(?:td|th)>/gi,'\t')
    .replace(/<\/(?:p|div|li|tr|h[1-6]|section|article|table|ul|ol)>/gi,'\n')
    .replace(/<[^>]+>/g,' ');
  return {text:normalizeText(text),links:[...new Set(links)],title};
}
async function extractPdf(buffer){
  const temp=path.join(os.tmpdir(),`wachtlijsten-${process.pid}-${Date.now()}.pdf`);
  await fs.writeFile(temp,buffer);
  const program=[
    'from pathlib import Path',
    'from pypdf import PdfReader',
    `p=Path(${JSON.stringify(temp)})`,
    'r=PdfReader(str(p))',
    'print("\\n".join((page.extract_text(extraction_mode="layout") or "") for page in r.pages))',
  ].join(';');
  try{
    const {stdout}=await execFileAsync('python',['-c',program],{cwd:root,maxBuffer:16*1024*1024,timeout:30000});
    return normalizeText(stdout);
  }finally{await fs.unlink(temp).catch(()=>{});}
}
function combinedAbort(outerSignal,timeoutMs){
  const controller=new AbortController();
  const timer=setTimeout(()=>controller.abort(),timeoutMs);
  const abort=()=>controller.abort();
  if(outerSignal){
    if(outerSignal.aborted)controller.abort();
    else outerSignal.addEventListener('abort',abort,{once:true});
  }
  return {signal:controller.signal,cleanup:()=>{clearTimeout(timer);outerSignal?.removeEventListener?.('abort',abort)}};
}
async function fetchRemoteDoc(requestedUrl,outerSignal){
  const temp=path.join(os.tmpdir(),`wachtlijsten-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.bin`);
  const {signal,cleanup}=combinedAbort(outerSignal,REMOTE_TIMEOUT_MS+2000);
  try{
    const args=[
      '--location','--silent','--show-error','--fail',
      '--connect-timeout','10','--max-time',String(Math.ceil(REMOTE_TIMEOUT_MS/1000)),
      '--retry','2','--retry-delay','1','--retry-all-errors',
      '--max-filesize',String(MAX_BYTES),
      '--user-agent','Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 WachtlijstenTwente/33',
      '--header','Accept: text/html,application/xhtml+xml,application/pdf,text/plain;q=0.9,*/*;q=0.7',
      '--header','Accept-Language: nl-NL,nl;q=0.9,en;q=0.5',
      '--output',temp,
      '--write-out','%{url_effective}\n%{content_type}\n%{http_code}',
      requestedUrl,
    ];
    const {stdout}=await execFileAsync('curl',args,{maxBuffer:1024*1024,timeout:REMOTE_TIMEOUT_MS+4000,signal});
    const lines=stdout.trim().split(/\r?\n/);
    const httpCode=Number(lines.pop());
    const contentType=(lines.pop()||'').split(';')[0].trim().toLowerCase();
    const finalUrl=lines.join('\n')||requestedUrl;
    if(!Number.isFinite(httpCode)||httpCode<200||httpCode>=400)throw new Error(`Bron gaf HTTP ${httpCode||'onbekend'}`);
    const buffer=await fs.readFile(temp);
    if(buffer.length>MAX_BYTES)throw new Error('Bron is groter dan de veiligheidslimiet');
    let text='',links=[],title='';
    if(contentType==='application/pdf'||/\.pdf(?:$|\?)/i.test(finalUrl)){
      text=await extractPdf(buffer);
    }else if(contentType.includes('html')||buffer.subarray(0,1000).toString('utf8').toLowerCase().includes('<html')){
      ({text,links,title}=extractHtml(buffer.toString('utf8'),finalUrl));
    }else{
      text=normalizeText(buffer.toString('utf8'));
    }
    return {ok:true,requested_url:requestedUrl,final_url:finalUrl,content_type:contentType,title,text,links,fetched_at:new Date().toISOString(),cached:false};
  }catch(error){
    if(error?.name==='AbortError'||error?.code==='ABORT_ERR'||error?.killed)throw new Error('Broncontrole duurde te lang');
    throw new Error(String(error?.stderr||error?.message||error).trim().slice(0,500));
  }finally{cleanup();await fs.unlink(temp).catch(()=>{});}
}

const wrappedFetch=async(input,init={})=>{
  const raw=typeof input==='string'?input:input.url;
  if(raw==='/api/health')return jsonResponse({ok:true,version:33});
  if(raw.startsWith('/api/text?')){
    const requestUrl=new URL(raw,'http://127.0.0.1').searchParams.get('url');
    if(!requestUrl)return jsonResponse({ok:false,error:'URL ontbreekt'},400);
    try{return jsonResponse(await fetchRemoteDoc(requestUrl,init.signal));}
    catch(error){return jsonResponse({ok:false,error:error.message,url:requestUrl},502);}
  }
  if(raw.startsWith('./wachtlijsten_data.json')){
    if(embeddedOnly)return jsonResponse({ok:false,error:'Embedded modus'},404);
    try{return jsonResponse(JSON.parse(await fs.readFile(path.join(root,'wachtlijsten_data.json'),'utf8')));}
    catch{return jsonResponse({ok:false,error:'Nog geen JSON'},404);}
  }
  return nativeFetch(raw,init);
};

const context={
  console,URL,Date,Intl,Set,Map,Array,Object,String,Number,Boolean,RegExp,Math,JSON,Promise,
  setTimeout,clearTimeout,setInterval,clearInterval,AbortController,
  fetch:wrappedFetch,alert:()=>{},WACHTLIJSTEN_SKIP_FOLLOW:true,
  location:{protocol:'http:',hostname:'127.0.0.1',href:'http://127.0.0.1/'},
  document:{querySelector:getElement},
  localStorage:{getItem:k=>storage.get(k)??null,setItem:(k,v)=>storage.set(k,String(v)),removeItem:k=>storage.delete(k)},
};
context.window=context;context.globalThis=context;
vm.createContext(context);
vm.runInContext(code,context,{filename:'index-inline.js'});
const loaded=await context.WachtlijstenApp.initPromise;
if(process.argv.includes('--test')){
  const assert=(await import('node:assert/strict')).default;
  const run=expr=>vm.runInContext(expr,context);
  function parse(name,host,text){
    context.fixture=new Map([['https://'+host+'/',{text}]]);
    return run(name+'(fixture)');
  }
  assert.equal(parse('parseIjsselgroep','jeugdpraktijkijsselgroep.nl','GGZ behandeling: 99 weken\nTwente\nGemeenten: Enschede, Hengelo\nDyslexie diagnostiek: 3 - 7 weken\nGGZ behandeling: 12 weken\nFlevoland\nDyslexie behandeling: 40 weken'),2);
  assert.equal(run("data.find(r=>r.w==='Jeugd-GGZ'&&r.p.includes('IJssel')).b"),12);
  assert.equal(parse('parseIjsselgroep','jeugdpraktijkijsselgroep.nl','Hof van Twente\nGGZ behandeling: 20 weken'),0);
  assert.equal(parse('parseJuno','praktijkjuno.nl','Onderzoek: 12 – 16 weken Behandeling: 0 - 4 weken'),2);
  assert.equal(run("rowsFor('Praktijk Juno').find(r=>r.w==='Behandeling').bText"),'0–4 wk');
  assert.equal(parse('parseJuno','praktijkjuno.nl','Onderzoek: 8-2 weken Behandeling: 2 weken Behandeling: 6 weken'),0);
  assert.equal(parse('parseYouz','youz.nl','Enschede Hengelosestraat (poli Twente) 18 0 4 0'),2);
  assert.equal(run("rowsFor('Youz poli Twente').find(r=>r.d==='Volwassenen').i"),4);
  assert.equal(parse('parseDoppa','doppazorg.nl','Kind en jeugd Locatie Enschede Behandeling: 3 maanden Diagnostiek: 3 tot 6 maanden Locatie Oldenzaal Behandeling: 8 maanden Volwassenen Locatie Enschede Behandeling/diagnostiek: 11 maanden'),4);
  assert.equal(run("rowsFor('DOPPA zorg').find(r=>r.l==='Enschede'&&r.w==='Diagnostiek').iText"),'3–6 mnd');
  assert.equal(run("matchesLocation({l:'Hof van Twente'},'Hengelo')"),false);
  assert.equal(run("matchesLocation({l:'Enschede / Twente'},'Enschede')"),true);
  assert.equal(run("pageDate('Wachttijden')"),null);
  run("els.search.value='Juno Enschede';render()");
  assert.match(getElement('rows').innerHTML,/Praktijk Juno/);
  assert.equal(run("pageDate('Bijgewerkt op 18 december 2026.')"),'2026-12-18');
  assert.equal(parse('parseDenktank','praktijkdenktank.nl','Kind & Jeugd Locatie Tot het eerste gesprek Haaksbergen 4 weken 0 weken Volwassenzorg Haaksbergen 8 weken 10 weken'),1);
  assert.equal(parse('parseNijenkamp','nijenkamp.nl','Aanmeldingswachttijd diagnostiek: 12-13 weken'),1);
  assert.equal(parse('parsePlurynTwente','pluryn.nl','Behandelcentrum Twente Andere vestiging Wachttijd tot intake: 6 maanden'),0);
  assert.equal(parse('parseJarabee','jarabee.nl','Behandeling Individueel\nJa\n8 weken\nIAG\nJa\n9 weken\nBehandelgroep\nNee\nPleeggezin\nJa\nIn overleg\nGezinshuis\nJa\nIn overleg'),4);
  assert.equal(run("rowsFor('Jarabee').find(r=>r.w==='Gezinshuis').bText"),'In overleg');
  assert.equal(parse('parseAtZorg','at-zorg.nl','Enschede\nArnhem\n4 weken\nEnschede\nOZJT/Samen14 (gemeenten Almelo, Borne) \n24 weken\n> 6 maanden'),2);
  assert.equal(run("rowsFor('at.zorg').find(r=>r.d==='Jeugd').i"),24);
  assert.equal(parse('parseHsk','hsk.nl','a.s.r. Enschede aanmeldpauze\naanmeldpauze'),1);
  assert.equal(run("rowsFor('HSK Enschede')[0].i"),null);
  assert.equal(parse('parseHsk','hsk.nl','CZ Enschede 5 weken 4 weken'),1);
  assert.equal(parse('parseVanDerStam','vdstam.nl','Jeugd (tot 18 jaar)\nVolwassen (18+)\n\nIntakegesprek\n0-3 weken\n6-8 weken\n\nStart behandeling\n12-14 weken\n16-20 weken'),2);
  assert.equal(run("rowsFor('Instituut van der Stam').find(r=>r.d==='Volwassenen').bText"),'16–20 wk');
  assert.equal(parse('parsePpeb','ppeb.nl','Jeugd\nIntake: 2 weken\nVolwassenen\nIntake BGGZ: 2 weken\nIntake SGGZ: 4 weken'),2);
  assert.equal(parse('parseReggedok','reggedok.nl','Sensorische integratietherapie\nEr is een wachtlijst van 2 maanden.\nDiagnostiek\nEr is een wachtlijst van 2-3 maanden.'),2);
  assert.equal(parse('parseDeSynergie','desynergie.nl','Actuele wachttijden.\nJeugd\n6-8 weken\nDiagnostiek\n3-4 maanden\nVolwassenen\nLosser : 4-5 maanden\nVriezenveen : 6 maanden\nAmbulant\nJeugdwet (tot 18 jaar) : 6-8 weken\nContactinfo'),7);
  assert.equal(run("rowsFor('De Synergie').find(r=>r.w==='Behandeling volwassenen'&&r.l==='Vriezenveen').bText"),'6 mnd');
  assert.equal(parse('parseFamilySupporters','familysupporters.nl','Wachttijden bij FamilySupporters Twente\nBijgewerkt op 16 november 2026\nJeugd (tot 18 jaar): 4 tot 5 maanden'),1);
  assert.equal(parse('parseMediant','mediant.nl','Obsessieve-compulsieve en verwante stoornissen\n8\n5\nBipolaire-stemmingsstoornissen\n23\n12'),2);
  assert.equal(run("pageDate('Deze pagina is voor het laatst bijgewerkt op:\\n03 december 2026')"),'2026-12-03');

  // Status: hoe recent wij lazen staat los van hoe oud de opgave is.
  const now=new Date().toISOString();
  const status=row=>{context.fixture=row;return run('statusLabel(fixture)')};
  assert.match(status({live:true,checkedAt:now,date:now.slice(0,10)}),/^$/);
  assert.match(status({live:true,checkedAt:now,date:'2026-01-01'}),/Verouderd/);
  assert.match(status({live:false,checkedAt:now,date:'2026-01-01',refreshState:'checked',k:'concrete'}),/Niet bevestigd/);
  assert.match(status({live:false,checkedAt:now,refreshState:'unavailable'}),/Bron onbereikbaar/);
  assert.match(status({live:true,checkedAt:'2026-01-01T00:00:00Z'}),/Niet gecontroleerd/);
  assert.equal(run("verified({live:false,checkedAt:new Date().toISOString()})"),false);
  assert.equal(run("verified({live:true,checkedAt:new Date().toISOString(),date:'2020-01-01'})"),false);
  assert.equal(run("verified({live:true,checkedAt:new Date().toISOString(),date:null})"),true);
  // Sortering: een onbekende start telt niet als nul weken.
  context.fixture=[{i:1,b:null,k:'concrete'},{i:null,b:null,k:'unknown'},{i:2,b:3},{i:4,b:4,bw:true},{i:null,b:null,k:'route'}];
  assert.equal(JSON.stringify(run('fixture.map(sortRank)')),'[[2,1,1],[2,3,0],[2,0,5],[2,0,4],[2,2,0]]');
  // Een verouderde eigen opgave wijkt voor een recente regionale opgave; volwassenen blijven vindbaar.
  context.fixture=[{p:'Karakter',l:'Hengelo',date:now.slice(0,10)}];
  run("regional=fixture;rowsFor('Karakter')[0].live=false;rowsFor('Karakter')[0].date='2026-08-05'");
  assert.equal(run("visibleRows().filter(r=>r.p==='Karakter').length"),1);
  run('regional=[]');
  // Gemeente: alleen de vestiging telt, en alleen als de opgave voor die gemeente geldt.
  const at=(l,choice,g)=>{Object.assign(context,{l,choice,g});return run('matchesLocation({l,g},choice)')};
  assert.deepEqual([at('Nijverdal','Hellendoorn'),at('Assen / Hengelo','Hengelo'),at('Twente','Hengelo'),at('Alle 14 Twentse gemeenten','Borne'),at('Nijverdal','Hellendoorn',['Tubbergen'])],[true,true,false,false,false]);
  assert.deepEqual([at('Assen',''),at('Assen','all'),at('Twente',''),at('Goor','')],[false,true,true,true]);
  assert.equal(run("matchesLocation({l:'Enschede',cr:true},'Borne')"),true);
  run("regional=[{p:'Jarabee',l:'Assen / Hengelo',date:'2020-01-01',ages:['0-4 jaar']}]");
  assert.equal(run("visibleRows().find(r=>r.p==='Jarabee'&&!r.bw).l"),'Hengelo');
  run('regional=[]');
  // Afkortingen tellen alleen als heel woord en thema's gelden voor elke soort hulp.
  const theme=(e,key,a='Begeleiding')=>{Object.assign(context,{e,key,a});return run('matchesExpertise({e:[e],a:[a]},key)')};
  assert.deepEqual([theme('Trauma','trauma'),theme('Eetproblematiek','eetstoornis'),theme('Suicide','stemming'),theme('Autismespectrumstoornis - ASS','autisme'),theme('Faalangst','angstdwang')],[true,true,true,true,true]);
  assert.deepEqual([theme('Jongvolwassenen','autisme'),theme('Huwelijksdwang','angstdwang'),theme('Persoonlijkheidsonderzoek','ernstigggz'),theme('Diagnostiek','diagnostiek')],[false,false,false,false]);
  assert.deepEqual(['Diagnostiek','IAG'].map(w=>{context.w=w;return run("matchesOfferSelection({w,a:['Behandeling']},'detail:iag')")}),[false,true]);
  // Elke keuze in de filters heeft een werkende zoekregel.
  for(const [,key] of html.split('id="expertise"')[1].split('</select>')[0].matchAll(/value="(\w+)"/g))assert.ok(run('expertiseAliases')[key],key);
  for(const [,key] of html.matchAll(/value="detail:(\w+)"/g))assert.ok(run('offerDetailAliases')[key]||run('expertiseAliases')[key],key);
  assert.deepEqual(['0-4 jaar','5-12 jaar'].map(age=>{context.age=age;return run("matchesAge({ages:['0-4 jaar']},age)")}),[true,false]);
  assert.equal(run("visibleRows().filter(r=>r.p==='Karakter').length"),1);
  // Behandeling en begeleiding blijven gescheiden, ook bij gelijke wachttijd.
  context.fixture=['Behandeling','Begeleiding'].map(kind=>({p:'X',l:'Enschede',d:'Jeugd',a:[kind],w:kind+' Individueel',e:['Gezinsbehandeling'],s:'',c:'',b:4,bText:'4 wk',bw:true,live:true}));
  assert.equal(run('mergeEquivalentResults(fixture).map(r=>r.kinds.join()).join("|")'),'Behandeling|Begeleiding');
  run("regional=fixture;els.search.value='x behandeling';render();regional=[]");
  assert.match(getElement('rows').innerHTML,/kind behandeling/);
  assert.doesNotMatch(getElement('rows').innerHTML,/kind begeleiding/);
  assert.doesNotMatch(getElement('rows').innerHTML,/Invalid Date/);
  // Behandeling staat voor begeleiding, ook als begeleiding sneller kan starten.
  assert.equal(run("[{a:['Begeleiding'],b:0,bw:true},{a:['Behandeling'],b:9,bw:true}].sort((a,b)=>sortRank(a)[0]-sortRank(b)[0])[0].a[0]"),'Behandeling');
  // Een wachttijd voor behandeling telt niet mee onder diagnostiek.
  assert.equal(run("matchesOfferSelection({a:['Behandeling','Diagnostiek'],e:[],bw:true},'Diagnostiek')"),false);
  // Eén regel per aanbieder en soort; uitklappen toont de rest.
  const lines=()=>getElement('rows').innerHTML.split('<tr>').length-1;
  run("regional=[1,2,3].map(b=>({...fixture[0],p:'Zoekpraktijk',b,bText:b+' wk'}));els.search.value='zoekpraktijk';render()");
  assert.equal(lines(),1);assert.match(getElement('rows').innerHTML,/Nog 2 wachttijden[^]*>1 wk</);
  run("expanded.add('zoekpraktijk0');render()");assert.equal(lines(),3);
  run("expanded.clear();regional=[];els.search.value=''");
  // Na de keuze voor begeleiding gaat een gemengde regel niet voor.
  assert.equal(run("els.offerType.value='Begeleiding';const mixedRank=sortRank({a:['Behandeling','Begeleiding'],b:9})[0]-sortRank({a:['Begeleiding'],b:0})[0];els.offerType.value='__regular__';mixedRank"),0);
  // Onderaannemers zijn standaard verborgen, maar op naam wel te vinden.
  const shown=(search,subs)=>{context.search=search;context.subs=subs;run("regional=fixture.map(r=>({...r,p:'Kleinpraktijk',sub:true}));els.search.value=search;$('#subs').checked=subs;render();regional=[];$('#subs').checked=false;els.search.value=''");return getElement('rows').innerHTML.includes('Kleinpraktijk')};
  assert.deepEqual([shown('',false),shown('',true),shown('kleinprak',false)],[false,true,true]);
  testRegional();
  console.log('Regionale wachttijden, brondata, status, sortering en filters OK');
  process.exit(0);
}
if(!loaded&&!embeddedOnly)throw new Error('Publicatie ontbreekt, bestaande gegevens blijven behouden');
const previous=await fs.readFile(path.join(root,'wachtlijsten_data.json'),'utf8').then(JSON.parse).catch(()=>({}));
let regional=previous.regional||[],regionalReport='';
if(!embeddedOnly){
  // Bij een storing blijven de vorige regionale opgaven staan; hun controledatum laat zien dat ze ouder worden.
  try{
    regional=await collect();
    regionalReport=`✓ Beschikbaarheidswijzer Twente: ${regional.length} opgaven van ${new Set(regional.map(row=>row.p)).size} aanbieders gelezen`;
  }catch(error){
    regionalReport=`! Beschikbaarheidswijzer Twente niet gelezen, vorige opgaven blijven staan: ${error.message}`;
  }
  console.log(regionalReport);
}
let progressTimer=null;
if(!embeddedOnly){
  progressTimer=setInterval(()=>console.log(`[voortgang] ${getElement('#statusText').textContent}`),10000);
  await context.WachtlijstenApp.refreshSources();
  clearInterval(progressTimer);
  const app=context.WachtlijstenApp;
  if(!app.getData().some(row=>row.live)||app.getReport().includes('! Parserfout')||app.getSummary()==='Verversing mislukt.')throw new Error(app.getReport());
}
// Eén regionale opgave per regel houdt het bestand klein en de dagelijkse verschillen leesbaar.
const serialize=({regional,...rest})=>JSON.stringify(rest,null,2).replace(/\n\}$/,()=>',\n  "regional": [\n'+regional.map(row=>JSON.stringify(row)).join(',\n')+'\n  ]\n}\n');
const rows=context.WachtlijstenApp.getData().map(row=>{
  const cleaned={...row};
  delete cleaned.rid;delete cleaned.sources;delete cleaned.ws;
  return cleaned;
});
if(!Array.isArray(rows)||rows.length<20)throw new Error(`Onverwacht weinig regels: ${rows.length}`);
const generatedAt=new Date().toISOString();
const payload={
  schemaVersion:2,generatedAt,rows,regional,
  summary:embeddedOnly?'Initiële ingebouwde gegevens gepubliceerd.':context.WachtlijstenApp.getSummary(),
  report:embeddedOnly?'Nog geen automatische broncontrole uitgevoerd.':regionalReport+'\n'+context.WachtlijstenApp.getReport(),
};
await fs.writeFile(path.join(root,'wachtlijsten_data.json'),serialize(payload),'utf8');
console.log(`wachtlijsten_data.json geschreven: ${rows.length} regels (${generatedAt})`);
process.exit(0);
