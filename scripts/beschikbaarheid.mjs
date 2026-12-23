// Public, rendered Twente location pages only. Never infer a municipality from a nearby row.
export const locations={
 'Praktijk Juno':['praktijk-juno/praktijk-juno-diagnostiek','praktijk-juno/praktijk-juno'],
 'Karakter':['karakter-kinder-en-jeugd-psychiatrie/karakter-enschede','karakter-kinder-en-jeugd-psychiatrie/karakter-almelo','karakter-kinder-en-jeugd-psychiatrie/karakter-hengelo'],
 'De Korenschoof Samen Groeien':['','-2','-3','-4'].map(s=>'de-korenschoof-samen-groeien/de-korenschoof-samen-groeien'+s),
 'Eenstapjeverder':['een-stapje-verder/speltherapie-een-stapje-verder-weemelanden-vriezenveen','een-stapje-verder/speltherapie-een-stapje-verder-oldenzaal-gco'],
 'Instituut Nijenkamp':['instituut-nijenkamp/instituut-nijenkamp'],
 'Boncura':['boncura-ggz/boncura-ggz-kieftbeekslaan-almelo','boncura-ggz/boncura-jeugd-m-h-tromplaan-47-enschede'],
 'Praktijk Asgard':['asgard-orthopedagogische-en-psychologische-praktijk/praktijk-asgard'],
 'Praktijk Ontdek':['praktijk-ontdek/praktijk-ontdek-2'],
 'Mentaal Losser':['mentaal-losser/mentaal-losser'],
 'Instituut van der Stam':['instituut-van-der-stam/instituut-van-der-stam'],
 'Helios / KIDSclinic':['helios-kind-en-jeugd/helios-kind-en-jeugd'],
 'Cuidate Jeugd':['cuidate-jeugd/cuidate-jeugd-2'],
 'Juventas':['juventas/juventas'],
 'Praktijk Mio-Mondo':['mio-mondo/praktijk-mio-mondo'],
 'De Synergie':['de-synergie-psychologie/de-synergie-psychologie'],
 'Praktijk Muziek&Meer':['muziekmeer/muziekmeer'],
 'Limpers Pedagogisch Advies':['limpers-pedagogisch-en-psychologisch-advies/gezondheidscentrum-markelo-het-straoten-beaufortplein-3-markelo','limpers-pedagogisch-en-psychologisch-advies/limpers-pedagogisch-en-psychologisch-advies'],
 'Doe Therapie':['doe-therapie/doe-therapie','doe-therapie/doe-therapie-2'],
 'TUORO Zorg B.V.':['tuoro-zorg/tuoro-zorg'],
 'Helderzorg B.V.':['helderzorg-bv/helderzorg'],
 'InZicht Twente':['inzicht-twente/inzicht-twente'],
 'HK Zorg':['hk-zorg/hk-zorg'],
 'DOPPA zorg':['doppa-zorg/doppa-zorg']
};
export function extract(){
 const headings=[...document.querySelectorAll('h2')].map(e=>e.innerText.trim());
 const section=[...document.querySelectorAll('h3')].find(e=>e.innerText.trim()==='Beschikbaarheid');
 if(!section||headings.length<2)return null;
 const date=section.parentElement.parentElement.innerText.split('Beschikbaarheid').pop().trim().split('\n')[0];
 const groups=[];
 for(const a of document.querySelectorAll('article')){
  if(!(section.compareDocumentPosition(a)&4))continue;
  const grid=[...a.children].find(e=>e.firstElementChild?.innerText.trim()==='Categorie');
  if(!grid)continue;
  groups.push({group:a.firstElementChild.innerText.trim(),cells:[...grid.children].map(c=>c.innerText.trim().split(/\n+/).map(v=>v.trim()).filter(Boolean))});
 }
 return {provider:headings[0],title:headings[1],date,groups};
}
export function normalize(raw){
 if(!raw?.provider||!raw.title||!raw.groups.length)throw Error('Geen openbare tabel');
 const m=raw.date.match(/^(\d\d)-(\d\d)-(\d{2}|\d{4})$/);
 if(!m)throw Error('Geen herkenbare brondatum');
 const date=m[3].padStart(4,'20')+'-'+m[2]+'-'+m[1];
 if(!Number.isFinite(Date.parse(date))||new Date(date).toISOString().slice(0,10)!==date||Date.parse(date)>Date.now()+86400000)throw Error('Datum ongeldig');
 const products=[];
 for(const {group,cells} of raw.groups){
  if(cells.slice(0,3).map(c=>c.join(' ')).join('|')!=='Categorie|Wachttijd|Intake'||cells.length%3)continue;
  for(let j=3;j<cells.length;j+=3){
   const [label,wait,intake]=cells.slice(j,j+3);
   if(!label.length||!wait.length||!intake.length)continue;
   products.push({group,label,wait,intake});
  }
 }
 if(!products.length)throw Error('Kolommen ontbreken of zijn gewijzigd');
 return {provider:raw.provider,title:raw.title,date,products};
}
export async function collect(){
 const {chromium}=await import('playwright-core');
 const browser=await chromium.launch({channel:'chrome',headless:true});
 const queue=Object.entries(locations).flatMap(([p,paths])=>paths.map(path=>({p,url:'https://beschikbaarheidswijzer.nl/jeugdhulp/twente/'+path})));
 const result=[];
 async function worker(){
  const page=await browser.newPage({locale:'nl-NL',serviceWorkers:'block'});
  await page.route('**/*',r=>['image','font','media'].includes(r.request().resourceType())?r.abort():r.continue());
  while(queue.length){
   const item=queue.shift();
   try{
    const response=await page.goto(item.url,{waitUntil:'domcontentloaded',timeout:20000});
    if(!response?.ok())throw Error('HTTP '+response?.status());
    await page.getByRole('heading',{name:'Beschikbaarheid',exact:true}).waitFor({timeout:11000});
    await page.locator('article').filter({hasText:'Wachttijd'}).first().waitFor({timeout:5000});
    if(page.url().split('?')[0].replace(/\/$/,'')!==item.url)throw Error('Andere locatie');
    const info=normalize(await page.evaluate(extract));
    result.push({...item,...info,checkedAt:new Date().toISOString()});
    console.log(item.p,info.date,info.products.length);
   }catch(e){console.warn(item.p,String(e.message).split('\n')[0]);result.push({...item,error:'Geen bruikbare locatiegegevens'});}
   await new Promise(resolve=>setTimeout(resolve,500));
  }
 }
 try{await Promise.all([worker(),worker()]);}finally{await browser.close()}
 return result.sort((a,b)=>a.url.localeCompare(b.url));
}
