// Leest de openbare regiopagina: één verzoek levert alle Twentse locaties met hun opgaven per zorgvorm.
import assert from 'node:assert/strict';
const REGION='https://beschikbaarheidswijzer.nl/jeugdhulp/twente';
const DAY=86400000;

// Aanbieders die in index.html onder een andere naam staan. Overige namen worden daar genormaliseerd vergeleken.
const SITE_NAMES={
 'Boncura GGz':'Boncura','Karakter Kinder- en Jeugd Psychiatrie':'Karakter','Helios Kind en Jeugd':'Helios / KIDSclinic',
 'Jarabee, Stichting voor Jeugdzorg in Twente':'Jarabee','Mediant Geestelijke Gezondheidszorg':'Mediant Centrum voor Jeugd',
 'Parnassia Groep B.V.':'Youz Twente','Stichting Tactus Verslavingszorg':'Tactus',
 'ZMTwente praktijk voor orthopedagogiek en psychologie':'ZMTwente','Ijsselgroep':'Psychologische Dienstverlening IJsselgroep',
 'De Synergie Psychologie':'De Synergie','Een Stapje Verder':'Eenstapjeverder','Mio Mondo':'Praktijk Mio-Mondo',
 'Limpers pedagogisch en psychologisch advies':'Limpers Pedagogisch Advies','Muziek & Meer':'Praktijk Muziek&Meer',
 'MentalScope Zutphen':'MentalScope','JeugdX - Zorgmaat de Slinge':'Jeugdx','FamilySupporters':'FamilySupporters Twente',
 'WBJV Twente':'Stichting Woonbegeleiding Jong Volwassenen','Jeugd ggz (Dimence Groep)':'Dimencegroep'
};
// Een ingevuld getal telt niet als de toelichting zegt dat de zorg er niet is.
const NOT_OFFERED=/niet (?:meer )?(?:geboden|beschikbaar|van toepassing)|niet apart aangeboden|leveren wij niet|bieden (?:wij|we) (?:dit moment )?(?:niet|geen)|(?:wij|we) bieden (?:dit moment )?geen|worden er geen|geen aanbod|is gestopt|moment geen (?:groeps|begeleiding)|nog geen groepslessen|momenteel geen groepen|alleen ABHIR|nog in ontwikkeling|niet in Twente/i;
const STOP=/aanmeldstop te hanteren|geen (?:ruimte|plaats)|tijdelijk gesloten/i;
const VAGUE=/^(?:n\.?v\.?t\.?|in overleg|-)$/i;

// Tekst van derden komt als HTML op de site terecht.
const clean=value=>String(value??'').replace(/[<>"]/g,' ').replace(/\s+/g,' ').trim();

export function decode(html){
 let stream='';
 for(const [,json] of html.matchAll(/self\.__next_f\.push\((\[[\s\S]*?\])\)<\/script>/g)){
  const part=JSON.parse(json);
  if(part[0]===1)stream+=part[1];
 }
 const bytes=Buffer.from(stream),chunks=new Map();
 for(let at=0;at<bytes.length;){
  const colon=bytes.indexOf(':',at);
  if(colon<0)break;
  const id=bytes.toString('utf8',at,colon);
  let end;
  if(bytes[colon+1]===84){ // T<hexlengte>,<tekst>
   const comma=bytes.indexOf(',',colon);
   end=comma+1+parseInt(bytes.toString('utf8',colon+2,comma),16);
   chunks.set(id,{value:bytes.toString('utf8',comma+1,end)});
   at=end;
  }else{
   end=bytes.indexOf('\n',colon);
   if(end<0)end=bytes.length;
   chunks.set(id,{json:bytes.toString('utf8',colon+1,end)});
   at=end+1;
  }
 }
 const chunk=id=>{
  const c=chunks.get(id);
  if(c&&!('value' in c))c.value=JSON.parse(c.json);
  return c?.value;
 };
 const resolve=value=>{
  if(typeof value!=='string'||value[0]!=='$')return value;
  if(value.startsWith('$D'))return value.slice(2);
  const ref=value.match(/^\$([0-9a-f]+)((?::[^:]+)*)$/);
  if(!ref||!chunks.has(ref[1]))return value;
  return ref[2].split(':').filter(Boolean).reduce((node,key)=>{
   const target=resolve(node);
   return resolve(key==='props'&&Array.isArray(target)?target[3]:target?.[key]); // React-element: props staan op plek 3
  },chunk(ref[1]));
 };
 const deep=value=>{
  const v=resolve(value);
  if(Array.isArray(v))return v.map(deep);
  if(v&&typeof v==='object')return Object.fromEntries(Object.entries(v).map(([k,x])=>[k,deep(x)]));
  return v;
 };
 const id=stream.match(/"locationsPromise":"\$@([0-9a-f]+)"/)?.[1];
 const region=id&&chunk(id);
 if(!Array.isArray(region?.locations))throw Error('Beschikbaarheidswijzer: locatiegegevens niet gevonden');
 return region.locations.map(deep);
}

const weeks=days=>days%7?`${days} dgn`:`${days/7} wk`;
// Geeft null wanneer er geen bruikbare opgave is. Een vrije plek of 'in overleg' is geen wachttijd van nul weken.
export function readWait(w){
 const remarks=clean([w.waitingRemarks,w.intakeDaysRemarks].filter(Boolean).join(' '));
 if(NOT_OFFERED.test(remarks))return null;
 const intake=Number.isFinite(w.intakeDays)?{i:w.intakeDays/7,iText:weeks(w.intakeDays)}:{i:null,iText:null};
 const route=(bText,extra={i:null,iText:null})=>({...extra,b:null,bText,k:'route'});
 if(w.waitingType==='CLIENT_STOP')return route('Cliëntenstop');
 if(STOP.test(remarks))return route('Aanmeldstop');
 if(w.waitingType==='IN_CONSULTATION')return route('In overleg',intake);
 if(!Number.isFinite(w.waitingAmount))return null;
 if(w.waitingType==='BEDS'){
  if(w.waitingAmount>0)return {...intake,b:0,bText:`${w.waitingAmount} ${w.waitingAmount===1?'plek':'plekken'} vrij`,k:'concrete'};
  const days=w.spotsWaitingDays;
  return Number.isFinite(days)&&days>0?{...intake,b:days/7,bText:`Geen plek vrij, ± ${weeks(days)}`,k:'concrete'}:route('Geen plek vrij',intake);
 }
 if(w.waitingType!=='DAYS')return null;
 if(w.waitingAmount===0&&VAGUE.test(remarks))return route('Navraag nodig',intake);
 return {...intake,b:w.waitingAmount/7,bText:weeks(w.waitingAmount),k:'concrete'};
}

const RESIDENTIAL=/woongroep|gezinshuis|kamertraining|logeren|milieuvoorziening|behandelgroep|ouder-kindgroep|pleeggezin|jeugdzorgplus|verblijf/i;
function offerOf(name,features){
 if(/crisis/i.test(name))return ['Crisis'];
 if(RESIDENTIAL.test(name))return ['Wonen'];
 if(/begeleiding/i.test(name))return ['Begeleiding'];
 if(/diagnostiek/i.test(name))return ['Diagnostiek'];
 const diagnostics=/^Behandeling Individueel/.test(name)&&features.some(f=>f.featureId===89&&f.name!=='Dyslexie');
 return diagnostics?['Behandeling','Diagnostiek']:['Behandeling'];
}
const cityOf=name=>clean(name).toLowerCase().replace(/ ov$/,'').replace(/^regio (?:twente|breed)$/,'twente')
 .replace(/(^|[\s-])([a-zë])/g,(_,gap,c)=>gap+c.toUpperCase()).replace(/ Aan Den /,' aan den ').replace(/ En /,' en ').replace(/\bIj/g,'IJ')||'Twente';

export function toRows(locations,now=Date.now()){
 const groups=new Map();
 for(const loc of locations){
  const provider=loc.careprovider;
  if(!provider||!/^[\w-]+$/.test(provider.slug)||!/^[\w-]+$/.test(loc.slug))continue;
  for(const w of loc.waitingTimes||[]){
   const wait=readWait(w);
   const date=[loc.refreshedAt,w.updatedAt].filter(Boolean).sort().at(-1)?.slice(0,10);
   if(!wait||!date||Date.parse(date)>now+DAY)continue;
   // Juno publiceert onderzoek als aparte locatie onder de generieke behandelcode.
   const research=provider.slug==='praktijk-juno'&&loc.slug==='praktijk-juno-diagnostiek'&&/^Behandeling Individueel(?: - |$)/i.test(w.category.name);
   const name=research?'Onderzoek / diagnostiek':clean(w.category.name).replace(/ - [A-Z0-9-]+$/,'').replace(/^Bij ADHD en gedragsproblemen$/,'Medicatiecontrole ADHD en gedrag');
   const features=w.features||[],named=id=>features.filter(f=>f.featureId===id).map(f=>clean(f.name));
   const remark=[...new Set([w.waitingRemarks,w.intakeDaysRemarks].map(clean).filter(t=>t&&!/^(?:nvt|n\.v\.t\.?|-)$/i.test(t)))].join(' · ');
   const municipalities=(w.municipalities||[]).map(m=>clean(m.name));
   const a=offerOf(name,features);
   const relation=(provider.regionRelations||[]).map(r=>`${r.type==='ONDERAANNEMER'?'Onderaannemer':'Lid'} van ${clean(r.parent?.name)}.`).join(' ');
   const row={
    p:clean(SITE_NAMES[provider.name]||provider.name),w:name,a,l:'',d:'Jeugd',
    e:[...new Set([...named(13),...named(7),...named(89)].map(t=>t.replace(/^Kind van Ouder.*/,'KOPP / KOV')))],
    ages:named(1),g:municipalities.length&&municipalities.length<14?municipalities:null,
    c:'Jeugdhulp Twente',...wait,remark,
    s:[remark,relation].filter(Boolean).join('<br>'),
    ...(relation&&{sub:true}),
    u:`${REGION}/${provider.slug}/${loc.slug}`,date,bw:true,live:true,checked:true,refreshState:'updated',checkedAt:new Date(now).toISOString()
   };
   if(a[0]==='Crisis')row.cr=true;
   if(a[0]==='Wonen')row.res=true;
   const old=Date.parse(date)<now-90*DAY;
   const key=JSON.stringify([row.p,row.w,row.iText,row.bText,remark,row.g,old]);
   const same=groups.get(key);
   if(!same){groups.set(key,{...row,cities:new Set([cityOf(loc.address?.city?.name)])});continue;}
   same.cities.add(cityOf(loc.address?.city?.name));
   same.e=[...new Set([...same.e,...row.e])];same.ages=[...new Set([...same.ages,...row.ages])];
   if(date<same.date)same.date=date;
  }
 }
 return [...groups.values()].map(({cities,remark,...row})=>({...row,l:[...cities].sort().join(' / '),...(remark?{r:true}:{})}))
  .sort((x,y)=>x.p.localeCompare(y.p,'nl')||x.w.localeCompare(y.w,'nl')||x.l.localeCompare(y.l,'nl')||String(x.bText).localeCompare(String(y.bText)));
}

export async function collect(){
 for(let attempt=1;;attempt++){
  try{
   const response=await fetch(REGION,{headers:{'user-agent':'Mozilla/5.0 (X11; Linux x86_64) WachtlijstenTwente/34','accept-language':'nl-NL'},signal:AbortSignal.timeout(45000)});
   if(!response.ok)throw Error('Beschikbaarheidswijzer: HTTP '+response.status);
   const locations=decode(await response.text()),rows=toRows(locations);
   if(locations.length<300||rows.length<300)throw Error(`Beschikbaarheidswijzer: onverwacht weinig gegevens (${locations.length} locaties, ${rows.length} opgaven)`);
   return rows;
  }catch(error){
   if(attempt===2)throw error;
   await new Promise(done=>setTimeout(done,5000));
  }
 }
}

export function test(){
 const wait=(waitingType,waitingAmount,extra={})=>readWait({waitingType,waitingAmount,...extra});
 assert.equal(wait('DAYS',70,{intakeDays:14}).bText,'10 wk');
 assert.equal(wait('DAYS',70,{intakeDays:14}).i,2);
 assert.equal(wait('DAYS',3).bText,'3 dgn');
 assert.equal(wait('DAYS',0).b,0);
 assert.equal(wait('DAYS',null),null);
 assert.equal(wait('IN_CONSULTATION',null).b,null);
 assert.equal(wait('CLIENT_STOP',0).bText,'Cliëntenstop');
 assert.equal(wait('BEDS',3).bText,'3 plekken vrij');
 assert.equal(wait('BEDS',0).b,null);
 assert.equal(wait('BEDS',0,{spotsWaitingDays:56}).b,8);
 assert.equal(wait('DAYS',0,{waitingRemarks:'In overleg'}).b,null);
 for(const waitingRemarks of ['Bieden wij niet aan.','Wordt momenteel niet geboden.','We bieden geen groepsbehandeling','n.v.t, deze zorg leveren wij niet','Op dit moment geen groepsbehandeling','TEAM ANDERS is GESTOPT! zie onze alternatieven'])assert.equal(wait('DAYS',0,{waitingRemarks}),null,waitingRemarks);
 assert.equal(wait('DAYS',28,{waitingRemarks:'Op dit moment is er geen ruimte om een casus op te pakken.'}).bText,'Aanmeldstop');
 assert.equal(wait('DAYS',91,{waitingRemarks:'Er is een lange wachttijd, de aanmeldstop is er af.'}).bText,'13 wk');
 assert.equal(wait('DAYS',0,{waitingRemarks:'Geen wachttijd'}).b,0);

 const category={name:'Behandeling Individueel'},careprovider={name:'Karakter Kinder- en Jeugd Psychiatrie',slug:'karakter'};
 const text='<b>é</b>';
 const region={locations:[
  {slug:'a',refreshedAt:'$D2026-12-16T08:00:00.000Z',address:{city:{name:'HENGELO OV'}},careprovider,waitingTimes:[{waitingType:'DAYS',waitingAmount:70,waitingRemarks:'$9',updatedAt:'$D2026-12-01T08:00:00.000Z',category,features:[],municipalities:'$c:1:props:list'}]},
  {slug:'b',refreshedAt:'$D2026-12-16T08:00:00.000Z',address:{city:{name:'Almelo'}},careprovider:'$b:locations:0:careprovider',waitingTimes:['$b:locations:0:waitingTimes:0']}
 ]};
 const stream=`9:T${Buffer.byteLength(text).toString(16)},${text}c:[null,["$","div",null,{"list":[{"name":"Hengelo"}]}]]\nb:${JSON.stringify(region)}\n5:{"locationsPromise":"$@b"}\n`;
 const push=part=>`<script>self.__next_f.push(${JSON.stringify([1,part])})</script>`;
 const html=push(stream.slice(0,40))+push(stream.slice(40));
 const [row,...rest]=toRows(decode(html),Date.parse('2026-12-23'));
 assert.equal(rest.length,0);
 assert.deepEqual([row.p,row.l,row.b,row.date,row.g],['Karakter','Almelo / Hengelo',10,'2026-12-16',['Hengelo']]);
 assert.equal(row.s,'b é /b');
 const juno={...region.locations[0],careprovider:{name:'Praktijk Juno',slug:'praktijk-juno'},waitingTimes:[{waitingType:'DAYS',waitingAmount:84,category,features:[]}]};
 const entries=toRows([{...juno,slug:'praktijk-juno-diagnostiek'},{...juno,slug:'praktijk-juno'}],Date.parse('2026-12-23'));
 assert.deepEqual(entries.map(r=>r.a[0]).sort(),['Behandeling','Diagnostiek']);
 assert.equal(toRows(decode(html),Date.parse('2026-12-01')).length,0);
 assert.throws(()=>decode('<html></html>'));
}
