/**
 * pagina.mjs — bouwt docs/index.html uit de logdata.
 *
 * WAAROM DEZE PAGINA TWEE KOLOMMEN HEEFT
 * Alles wat de app nu kan, rust deels op bronnen die niet commercieel gebruikt
 * mogen worden (Buienradar, Open-Meteo). Eén getal publiceren zou een claim
 * zijn die na de licentieschoonmaak niet meer waar is. Daarom staat er naast
 * elke uitkomst wat er overblijft met ALLEEN vrij gelicentieerde bronnen
 * (KNMI, waterschappen). Dat is eerlijk, het is blijvend waar, en het is een
 * interessanter verhaal: dit is wat de open Nederlandse weerdata echt kan.
 *
 * EERLIJKE DEELVERZAMELING
 * Vergelijken mag alleen op opnames waar álle kandidaten hun invoer hebben.
 * Zonder die regel voorspelt een bron zonder data per definitie 'droog', mist
 * elke bui en krijgt een onzinnige score — dat gebeurde eerder met de
 * regenmeter (CSI 9%).
 *
 * Draaien:  node pagina.mjs        (schrijft docs/index.html)
 */
import { readdir, readFile, mkdir, writeFile } from 'node:fs/promises';

const WET = 0.1;          // mm/u — grens tussen droog en nat, zelfde als de app
const ZEKER = 0.5;        // mm/u — radar mag hierboven alleen beslissen
const HORIZONS = [30, 60];
const TOL = 8 * 60000;    // hoe ver de waarheidsmeting van het doeltijdstip mag liggen

// timing (zelfde meetlat als licentie.mjs)
const DROOG_VOOR_MIN = 30, VOORUIT_MIN = 30, SPELING_MIN = 8, ZOEK_MIN = 120;

// ── inlezen ──────────────────────────────────────────────────────────────────
const bestanden = (await readdir('data')).filter((f) => f.endsWith('.ndjson')).sort();
const records = [];
for (const f of bestanden) {
  for (const r of (await readFile(`data/${f}`, 'utf8')).split('\n')) {
    if (r.trim()) try { records.push(JSON.parse(r)); } catch { /* halve regel */ }
  }
}
records.sort((a, b) => a.epoch - b.epoch);

const perLoc = {};
for (const r of records) (perLoc[r.loc] ??= []).push(r);
for (const v of Object.values(perLoc)) v.sort((a, b) => a.epoch - b.epoch);

// Waarheid opzoeken met binair zoeken. grondfusie.mjs doet dit lineair en
// doet er daardoor minuten over; deze pagina draait na elke logronde.
const waarheidIndex = {};
for (const [loc, reeks] of Object.entries(perLoc)) {
  waarheidIndex[loc] = reeks
    .filter((r) => r.station?.regenNu != null)
    .map((r) => [r.epoch, r.station.regenNu]);
}
function stationOp(loc, epoch) {
  const a = waarheidIndex[loc];
  if (!a?.length) return null;
  let lo = 0, hi = a.length - 1;
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    if (a[m][0] < epoch) lo = m + 1; else hi = m;
  }
  let best = null, bestD = Infinity;
  for (const i of [lo - 1, lo, lo + 1]) {
    if (i < 0 || i >= a.length) continue;
    const d = Math.abs(a[i][0] - epoch);
    if (d < bestD) { bestD = d; best = a[i][1]; }
  }
  return bestD <= TOL ? best : null;
}

const bij = (reeks, m) => {
  if (!reeks?.length) return null;
  let best = null, bestD = Infinity;
  for (const p of reeks) {
    const d = Math.abs(p.mAhead - m);
    if (d < bestD) { bestD = d; best = p; }
  }
  return best;
};

/** Het oordeel van de app: radar beslist alleen als hij zeker is, anders meerderheid. */
const fuseer = (rad, mod, g) => {
  if (rad >= ZEKER) return true;
  return [rad >= WET, mod >= WET, g != null && g >= WET].filter(Boolean).length >= 2;
};

// ── nat/droog per horizon ────────────────────────────────────────────────────
const natDroog = {};
for (const h of HORIZONS) {
  const tel = {
    nu:        { hit: 0, miss: 0, fa: 0 },
    nuRadar:   { hit: 0, miss: 0, fa: 0 },
    schoon:    { hit: 0, miss: 0, fa: 0 },
    schoonRad: { hit: 0, miss: 0, fa: 0 },
  };
  let n = 0;
  for (const r of records) {
    const bRad = bij(r.buienradar, h)?.mmh;
    const bMod = bij(r.ours, h)?.mmh;
    const kRad = bij(r.knmiradar, h)?.mmh;
    const kMod = bij(r.knmi, h)?.mmh;
    const g = r.waterschap?.mmh ?? null;
    // Eerlijke deelverzameling: élke kandidaat moet invoer hebben.
    if (bRad == null || bMod == null || kRad == null || kMod == null || g == null) continue;
    const echt = stationOp(r.loc, r.epoch + h * 60000);
    if (echt == null) continue;
    n++;
    const nat = echt >= WET;
    const zegt = {
      nu: fuseer(bRad, bMod, g),
      nuRadar: bRad >= WET,
      schoon: fuseer(kRad, kMod, g),
      schoonRad: kRad >= WET,
    };
    for (const k of Object.keys(tel)) {
      if (zegt[k] && nat) tel[k].hit++;
      else if (!zegt[k] && nat) tel[k].miss++;
      else if (zegt[k] && !nat) tel[k].fa++;
    }
  }
  natDroog[h] = { n, uit: Object.fromEntries(Object.entries(tel).map(([k, t]) => [k, {
    pod: t.hit / (t.hit + t.miss) || 0,
    far: t.fa / (t.hit + t.fa) || 0,
    csi: t.hit / (t.hit + t.miss + t.fa) || 0,
  }])) };
}

// ── timing van de bui-start ──────────────────────────────────────────────────
function voorspeldeStart(reeks, epoch) {
  if (!reeks?.length) return null;
  const nu = reeks.filter((p) => p.mAhead <= 0).sort((a, b) => b.mAhead - a.mAhead)[0];
  if (nu && nu.mmh >= WET) return null;
  for (const p of reeks.filter((p) => p.mAhead > 0).sort((a, b) => a.mAhead - b.mAhead)) {
    if (p.mAhead > ZOEK_MIN) break;
    if (p.mmh >= WET) return epoch + p.mAhead * 60000;
  }
  return null;
}
const VELD = { buienradar: 'buienradar', knmiradar: 'knmiradar', harmonie: 'knmi', seamless: 'ours' };
const buien = [];
for (const reeks of Object.values(perLoc)) {
  for (let i = 1; i < reeks.length; i++) {
    const nat = reeks[i].station?.regenNu, vorig = reeks[i - 1].station?.regenNu;
    if (nat == null || vorig == null || !(nat >= WET && vorig < WET)) continue;
    const start = reeks[i].epoch;
    const voor = reeks.filter((x) => x.epoch >= start - DROOG_VOOR_MIN * 60000 && x.epoch < start);
    if (voor.length < 2 || voor.some((x) => (x.station?.regenNu ?? 0) >= WET)) continue;
    const doel = start - VOORUIT_MIN * 60000;
    const kand = reeks.filter((x) => Math.abs(x.epoch - doel) <= SPELING_MIN * 60000);
    if (!kand.length) continue;
    const v = kand.sort((a, b) => Math.abs(a.epoch - doel) - Math.abs(b.epoch - doel))[0];
    if (!Object.values(VELD).every((veld) => v[veld]?.length)) continue;
    const afw = {};
    for (const [naam, veld] of Object.entries(VELD)) {
      const p = voorspeldeStart(v[veld], v.epoch);
      afw[naam] = p == null ? null : Math.round((p - start) / 60000);
    }
    buien.push({ epoch: start, afw });
  }
}
buien.sort((a, b) => a.epoch - b.epoch);
const mediaan = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y);
  const m = s.length >> 1; return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2); };
const knip = Math.floor(buien.length / 2);
const corr = {};
for (const k of Object.keys(VELD)) {
  const a = buien.slice(0, knip).map((b) => b.afw[k]).filter((x) => x != null);
  corr[k] = a.length >= 10 ? -mediaan(a) : 0;
}
const toets = buien.slice(knip);
const keten = (ns) => (b) => {
  for (const n of ns) if (b.afw[n] != null) return b.afw[n] + corr[n];
  return null;
};
const opTijd = (kies) => toets.filter((b) => { const e = kies(b); return e != null && Math.abs(e) <= 15; }).length;
// Dekking: bij hoeveel van de buien gaf deze bron überhaupt een starttijd?
// Dit stond eerst als vast getal in de lopende tekst. Dat is precies het soort
// bewering dat stil veroudert: het cijfer schuift met de data en de zin niet.
const dekking = (k) => toets.filter((b) => b.afw[k] != null).length / toets.length;
const timing = {
  n: toets.length,
  nu: opTijd(keten(['buienradar', 'knmiradar', 'seamless'])) / toets.length,
  schoon: opTijd(keten(['knmiradar', 'harmonie'])) / toets.length,
  dekkingBuienradar: dekking('buienradar'),
  dekkingKnmiradar: dekking('knmiradar'),
};

// ── per maand, om te zien of het standhoudt ──────────────────────────────────
const maanden = {};
for (const r of records) {
  const m = r.ts.slice(0, 7);
  (maanden[m] ??= { n: 0, hit: 0, miss: 0, fa: 0 });
  const bRad = bij(r.buienradar, 30)?.mmh, bMod = bij(r.ours, 30)?.mmh;
  const g = r.waterschap?.mmh ?? null;
  if (bRad == null || bMod == null || g == null) continue;
  const echt = stationOp(r.loc, r.epoch + 30 * 60000);
  if (echt == null) continue;
  const t = maanden[m]; t.n++;
  const nat = echt >= WET, zegt = fuseer(bRad, bMod, g);
  if (zegt && nat) t.hit++; else if (!zegt && nat) t.miss++; else if (zegt && !nat) t.fa++;
}

// ── HTML ─────────────────────────────────────────────────────────────────────
const pct = (x) => `${(x * 100).toFixed(0)}%`;
const nf = (x) => x.toLocaleString('nl-NL');
const d30 = natDroog[30], d60 = natDroog[60];
const periode = `${records[0].ts.slice(0, 10)} t/m ${records.at(-1).ts.slice(0, 10)}`;
const nu = new Date().toISOString().replace('T', ' ').slice(0, 16);

const maandRijen = Object.entries(maanden).filter(([, t]) => t.n > 500).map(([m, t]) => {
  const pod = t.hit / (t.hit + t.miss) || 0, far = t.fa / (t.hit + t.fa) || 0;
  return `<tr><td>${m}</td><td class="n">${nf(t.n)}</td><td class="n">${pct(pod)}</td><td class="n">${pct(far)}</td></tr>`;
}).join('\n');

const html = `<!DOCTYPE html>
<html lang="nl">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Hoe goed is onze regenvoorspelling? — gemeten, niet beloofd</title>
<meta name="description" content="Een doorlopende meting van onze eigen regenvoorspelling tegen onafhankelijke metingen van het KNMI en de waterschappen. Inclusief wat we fout doen.">
<style>
  :root { --ink:#14171c; --zacht:#5b6472; --lijn:#e3e7ee; --nat:#2F6FE0; --zon:#C98A1F; --vlak:#f7f9fc; }
  * { box-sizing:border-box; }
  body { margin:0; font:17px/1.65 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;
         color:var(--ink); background:#fff; -webkit-font-smoothing:antialiased; }
  .wrap { max-width:720px; margin:0 auto; padding:48px 24px 96px; }
  h1 { font-size:34px; line-height:1.2; letter-spacing:-.02em; margin:0 0 12px; }
  h2 { font-size:21px; letter-spacing:-.01em; margin:48px 0 12px; }
  h3 { font-size:16px; margin:28px 0 8px; color:var(--zacht); font-weight:600; }
  p { margin:0 0 16px; }
  .lead { font-size:19px; color:var(--zacht); margin-bottom:8px; }
  .meta { font-size:14px; color:var(--zacht); border-top:1px solid var(--lijn); padding-top:12px; margin-top:28px; }
  table { width:100%; border-collapse:collapse; margin:16px 0 8px; font-size:15px; }
  th, td { text-align:left; padding:10px 8px; border-bottom:1px solid var(--lijn); }
  th { font-size:13px; text-transform:uppercase; letter-spacing:.04em; color:var(--zacht); font-weight:600; }
  td.n, th.n { text-align:right; font-variant-numeric:tabular-nums; }
  .kaart { background:var(--vlak); border:1px solid var(--lijn); border-radius:12px; padding:20px 22px; margin:20px 0; }
  .groot { display:flex; gap:28px; flex-wrap:wrap; margin:20px 0 4px; }
  .groot div { flex:1 1 140px; }
  .cijfer { font-size:40px; font-weight:700; letter-spacing:-.03em; line-height:1; }
  .cijfer.nat { color:var(--nat); } .cijfer.waarschuwing { color:var(--zon); }
  .label { font-size:14px; color:var(--zacht); margin-top:6px; }
  .balk { height:8px; background:var(--lijn); border-radius:4px; overflow:hidden; margin-top:10px; }
  .balk i { display:block; height:100%; background:var(--nat); }
  ul { margin:0 0 16px; padding-left:22px; } li { margin-bottom:8px; }
  code { background:var(--vlak); padding:2px 5px; border-radius:4px; font-size:14px; }
  a { color:var(--nat); }
  footer { font-size:14px; color:var(--zacht); border-top:1px solid var(--lijn); margin-top:56px; padding-top:20px; }
</style>
</head>
<body><div class="wrap">

<h1>Hoe goed is onze regenvoorspelling?</h1>
<p class="lead">Gemeten, niet beloofd. Elke tien minuten vergelijken we onze
voorspelling met wat er daadwerkelijk uit de lucht kwam, op negen plaatsen in
Nederland. Dit is de uitkomst — inclusief wat we fout doen.</p>
<p class="meta">Periode ${periode} · ${nf(records.length)} opnames · bijgewerkt ${nu} UTC</p>

<h2>Gaat het regenen? Een half uur vooruit</h2>
<div class="groot">
  <div>
    <div class="cijfer nat">${pct(d30.uit.nu.pod)}</div>
    <div class="label">van de buien zien we komen</div>
    <div class="balk"><i style="width:${pct(d30.uit.nu.pod)}"></i></div>
  </div>
  <div>
    <div class="cijfer waarschuwing">${pct(d30.uit.nu.far)}</div>
    <div class="label">van onze meldingen is vals alarm</div>
    <div class="balk"><i style="width:${pct(d30.uit.nu.far)};background:var(--zon)"></i></div>
  </div>
</div>
<p class="meta">${nf(d30.n)} vergelijkingen. Een uur vooruit:
${pct(d60.uit.nu.pod)} gezien, ${pct(d60.uit.nu.far)} vals alarm.</p>

<div class="kaart">
<h3 style="margin-top:0">Dat tweede getal verstoppen we niet</h3>
<p style="margin-bottom:0">Een op de drie meldingen is onterecht. Dat is niet
mooi, en het is de reden dat we het meten: zonder meting weet je het niet, en
dan kun je het ook niet verbeteren. Toen we de regenmeters van de waterschappen
als derde stem gingen meewegen ging het vals alarm van
${pct(d30.uit.nuRadar.far)} naar ${pct(d30.uit.nu.far)}. Dat kostte ons
trefkans — van ${pct(d30.uit.nuRadar.pod)} naar ${pct(d30.uit.nu.pod)} — en dat
vonden we een goede ruil.</p>
</div>

<h2>Wanneer begint het? De timing van de bui-start</h2>
<p>Een voorspelling kan de juiste bui hebben en er een half uur naast zitten.
Daarom meten we dit apart: van alle buien die begonnen, bij hoeveel zaten we
binnen een kwartier op de starttijd — gelezen een half uur van tevoren.</p>
<div class="groot">
  <div>
    <div class="cijfer nat">${pct(timing.nu)}</div>
    <div class="label">binnen een kwartier op de starttijd</div>
    <div class="balk"><i style="width:${pct(timing.nu)}"></i></div>
  </div>
</div>
<p class="meta">${timing.n} bui-starts. De correctie per bron is geijkt op de
eerste helft van de periode en gemeten op de tweede, zodat we ons niet op ons
eigen antwoord ijken.</p>

<h2>Wat kan de open data alleen?</h2>
<p>Een deel van ons resultaat rust op bronnen die niet vrij gebruikt mogen
worden. Daarom zetten we het ernaast: dit is wat er overblijft met uitsluitend
openbaar gelicentieerde data — de KNMI-radar, het KNMI-model Harmonie en de
regenmeters van de waterschappen.</p>
<table>
<thead><tr><th>Wat we meten</th><th class="n">Nu</th><th class="n">Alleen open data</th></tr></thead>
<tbody>
<tr><td>Buien gezien (30 min)</td><td class="n">${pct(d30.uit.nu.pod)}</td><td class="n">${pct(d30.uit.schoon.pod)}</td></tr>
<tr><td>Vals alarm (30 min)</td><td class="n">${pct(d30.uit.nu.far)}</td><td class="n">${pct(d30.uit.schoon.far)}</td></tr>
<tr><td>Starttijd binnen een kwartier</td><td class="n">${pct(timing.nu)}</td><td class="n">${pct(timing.schoon)}</td></tr>
</tbody>
</table>
<p>Het verschil in die laatste regel is groot, en het komt niet doordat de
KNMI-radar onnauwkeurig is. Hij is het juist niet. Het komt doordat hij een bui
veel minder vaak <em>ziet aankomen</em>: ${pct(timing.dekkingKnmiradar)} van de
buien tegen ${pct(timing.dekkingBuienradar)}. De
radarbeelden eronder zijn dezelfde; het verschil zit in de extrapolatie. Dat is
waar we nu aan werken.</p>

<h2>Houdt het stand per maand?</h2>
<p>Eén goed cijfer over een half jaar kan een goede maand zijn met vijf slechte
eromheen. Dus hier is het per maand, zonder opsmuk. De tabel begint later dan
de meetperiode omdat de regenmeters van de waterschappen pas vanaf september
binnenkwamen; daarvoor konden we deze vergelijking niet maken.</p>
<table>
<thead><tr><th>Maand</th><th class="n">Vergelijkingen</th><th class="n">Gezien</th><th class="n">Vals alarm</th></tr></thead>
<tbody>
${maandRijen}
</tbody>
</table>

<h2>Hoe we meten</h2>
<ul>
<li><strong>Waarheid.</strong> De dichtstbijzijnde onafhankelijke meting: een
KNMI-weerstation of een regenmeter van een waterschap. Nooit onze eigen radar —
dan zou je je spiegel meten.</li>
<li><strong>Drempel.</strong> 0,1 mm per uur. Daaronder noemen we het droog.</li>
<li><strong>Nat of droog.</strong> Voor elk tijdstip vergelijken we wat we een
half uur eerder zeiden met wat de meting zegt. "Gezien" is het aandeel natte
momenten dat we voorspelden; "vals alarm" het aandeel van onze meldingen waar
het droog bleef.</li>
<li><strong>Eerlijke vergelijking.</strong> We rekenen alleen op momenten waar
álle vergeleken bronnen data hadden. Zonder die regel voorspelt een bron die
niets geleverd heeft per definitie "droog", mist elke bui en krijgt een
onzinnig cijfer.</li>
<li><strong>Bui-start.</strong> Een overgang van droog naar nat, na minstens een
half uur droog. Eén meting per bui, niet per opname, anders telt een lange bui
twintig keer mee.</li>
</ul>

<h2>Wat we niet beweren</h2>
<ul>
<li>Niet dat we nauwkeuriger zijn dan andere regenapps. Dat hebben we niet
gemeten, en waar we het wel konden vergelijken was het verschil kleiner dan de
foutmarge.</li>
<li>Niet dat deze cijfers overal in Nederland gelden. Ze zijn gemeten op negen
plaatsen, en een regenmeter staat gemiddeld een paar kilometer van je vandaan.</li>
<li>Niet dat ze morgen hetzelfde zijn. Daarom werkt deze pagina zichzelf bij.</li>
</ul>

<footer>
<p>Alle ruwe metingen en de rekenscripts staan openbaar op
<a href="https://github.com/ditalles/plenspauze-accuracy">github.com/ditalles/plenspauze-accuracy</a>.
Je kunt elk cijfer op deze pagina zelf nalopen met <code>node pagina.mjs</code>.</p>
<p>Databronnen: neerslagradar, waarschuwingen, het model Harmonie en de
gecombineerde waterschapsregenmeters van het <strong>KNMI</strong>
(CC BY 4.0) · achtergrondkaart <strong>PDOK / Kadaster</strong> BRT
(CC BY 4.0) · verwachtingen van Open-Meteo · locatiegegevens van
OpenStreetMap.</p>
</footer>

</div></body></html>
`;

await mkdir('docs', { recursive: true });
await writeFile('docs/index.html', html);
console.log(`pagina.mjs: docs/index.html geschreven (${(html.length / 1024).toFixed(1)} KB)`);
console.log(`  periode ${periode}, ${nf(records.length)} opnames`);
console.log(`  30 min: gezien ${pct(d30.uit.nu.pod)} vals ${pct(d30.uit.nu.far)} (n=${nf(d30.n)})`);
console.log(`  schoon: gezien ${pct(d30.uit.schoon.pod)} vals ${pct(d30.uit.schoon.far)}`);
console.log(`  timing: nu ${pct(timing.nu)} schoon ${pct(timing.schoon)} (n=${timing.n})`);
