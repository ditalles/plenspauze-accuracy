/**
 * gepaard.mjs — vergelijk configuraties op DEZELFDE buien.
 * Alleen buien waarbij alle vier de bronnen een reeks hadden, zodat een
 * ontbrekende bron geen enkele configuratie bevoordeelt. Correctie geijkt op
 * de eerste helft, gemeten op de tweede. Verschillen gepaard getoetst
 * (McNemar), want dezelfde bui in twee configuraties is geen los experiment.
 */
import { readdir, readFile } from 'node:fs/promises';
const DREMPEL=0.1, DROOG_VOOR_MIN=30, VOORUIT_MIN=30, SPELING_MIN=8, ZOEK_MIN=120;
const DIR='data';
const gebruikMeter = process.argv.includes('--meter');

const opnames=[];
for (const f of (await readdir(DIR)).filter(f=>f.endsWith('.ndjson')).sort())
  for (const r of (await readFile(`${DIR}/${f}`,'utf8')).split('\n')) {
    if(!r.trim()) continue; try{opnames.push(JSON.parse(r));}catch{}
  }
const waarheid = r => gebruikMeter ? (r.waterschap?.mmh ?? null) : (r.station?.regenNu ?? null);
function voorspeldeStart(reeks, epoch){
  if(!reeks?.length) return null;
  const nu=reeks.filter(p=>p.mAhead<=0).sort((a,b)=>b.mAhead-a.mAhead)[0];
  if(nu && nu.mmh>=DREMPEL) return null;
  for(const p of reeks.filter(p=>p.mAhead>0).sort((a,b)=>a.mAhead-b.mAhead)){
    if(p.mAhead>ZOEK_MIN) break;
    if(p.mmh>=DREMPEL) return epoch+p.mAhead*60000;
  } return null;
}
const BRONNEN={buienradar:'buienradar',knmiradar:'knmiradar',harmonie:'knmi',seamless:'ours'};
const perLoc={}; for(const r of opnames)(perLoc[r.loc]??=[]).push(r);
let alleBuien=0;
const buien=[];
for(const reeks of Object.values(perLoc)){
  reeks.sort((a,b)=>a.epoch-b.epoch);
  for(let i=1;i<reeks.length;i++){
    const nat=waarheid(reeks[i]), vorig=waarheid(reeks[i-1]);
    if(nat==null||vorig==null) continue;
    if(!(nat>=DREMPEL&&vorig<DREMPEL)) continue;
    const start=reeks[i].epoch;
    const voor=reeks.filter(x=>x.epoch>=start-DROOG_VOOR_MIN*60000&&x.epoch<start);
    if(voor.length<2||voor.some(x=>(waarheid(x)??0)>=DREMPEL)) continue;
    const doel=start-VOORUIT_MIN*60000;
    const kand=reeks.filter(x=>Math.abs(x.epoch-doel)<=SPELING_MIN*60000);
    if(!kand.length) continue;
    const v=kand.sort((a,b)=>Math.abs(a.epoch-doel)-Math.abs(b.epoch-doel))[0];
    alleBuien++;
    if(!Object.values(BRONNEN).every(veld=>v[veld]?.length)) continue;  // eerlijke deelverzameling
    const afw={};
    for(const [naam,veld] of Object.entries(BRONNEN)){
      const p=voorspeldeStart(v[veld],v.epoch);
      afw[naam]=p==null?null:Math.round((p-start)/60000);
    }
    buien.push({epoch:start,afw});
  }
}
buien.sort((a,b)=>a.epoch-b.epoch);
const mediaan=a=>{if(!a.length)return null;const s=[...a].sort((x,y)=>x-y);const m=s.length>>1;
  return s.length%2?s[m]:Math.round((s[m-1]+s[m])/2);};
const knip=Math.floor(buien.length/2);
const ijk=buien.slice(0,knip), toets=buien.slice(knip);
const corr={};
for(const n of Object.keys(BRONNEN)){
  const a=ijk.map(b=>b.afw[n]).filter(x=>x!=null);
  corr[n]=a.length>=10?-mediaan(a):0;
}
const los=n=>b=>b.afw[n]==null?null:b.afw[n]+corr[n];
const keten=ns=>b=>{for(const n of ns){const e=los(n)(b);if(e!=null)return e;}return null;};
const opTijd=(kies,b,marge=15)=>{const e=kies(b);return e!=null&&Math.abs(e)<=marge;};

const CONFIG={
  'NU (met Buienradar)': keten(['buienradar','knmiradar','seamless']),
  'SCHOON (KNMI-radar→Harmonie)': keten(['knmiradar','harmonie']),
  'Buienradar alleen': los('buienradar'),
  'KNMI-radar alleen': los('knmiradar'),
};
console.log(`\n📐 waarheid: ${gebruikMeter?'regenmeter':'KNMI-station'}`);
console.log(`   ${alleBuien} buien totaal · ${buien.length} met alle vier de bronnen · ijk ${ijk.length} / toets ${toets.length}`);
console.log(`   correcties: ${Object.entries(corr).map(([k,v])=>`${k} ${v>0?'+':''}${v}`).join('  ')}\n`);
const wald=(k,n)=>{const p=k/n;return 1.96*Math.sqrt(p*(1-p)/n)*100;};
console.log('   configuratie                      op tijd (±15 min)      ±95%');
for(const [naam,kies] of Object.entries(CONFIG)){
  const k=toets.filter(b=>opTijd(kies,b)).length;
  console.log(`   ${naam.padEnd(32)} ${String(k).padStart(3)}/${toets.length}  = ${(k/toets.length*100).toFixed(0).padStart(3)}%        ±${wald(k,toets.length).toFixed(0)}`);
}
// gepaarde toets: NU vs SCHOON
const A=CONFIG['NU (met Buienradar)'], B=CONFIG['SCHOON (KNMI-radar→Harmonie)'];
let alleenA=0, alleenB=0, beide=0, geen=0;
for(const b of toets){
  const a=opTijd(A,b), c=opTijd(B,b);
  if(a&&c) beide++; else if(a) alleenA++; else if(c) alleenB++; else geen++;
}
// tweezijdige binomiaaltoets op de discordante paren
const n=alleenA+alleenB;
let p=0; for(let i=0;i<=n;i++){
  let c=1; for(let j=0;j<i;j++) c=c*(n-j)/(j+1);
  p+=c*Math.pow(0.5,n);
  if(i===Math.min(alleenA,alleenB)) break;
}
console.log(`\n   gepaard op dezelfde ${toets.length} buien:`);
console.log(`     beide op tijd           ${beide}`);
console.log(`     alleen NU               ${alleenA}   ← dit kost het verbod`);
console.log(`     alleen SCHOON           ${alleenB}`);
console.log(`     geen van beide          ${geen}`);
console.log(`   discordant ${n}, tweezijdig p ≈ ${(2*p).toFixed(3)}  (p<0,05 = echt verschil)\n`);
