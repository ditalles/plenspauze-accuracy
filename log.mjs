/**
 * log.mjs — neemt één momentopname per locatie:
 *   - onze nowcast (Open-Meteo / KNMI seamless), komende ~2 uur per 15 min
 *   - Buienradars officiële nowcast (gpsgadget raintext), komende 2 uur per 5 min
 *   - de officiële KNMI-radar-nowcast op je EXACTE punt (WMS, mm/uur) — bron + meetlat
 *   - de échte meting NU bij het dichtstbijzijnde KNMI-station (grondwaarheid)
 *
 * Schrijft één NDJSON-regel per locatie naar data/JJJJ-MM-DD.ndjson.
 * Elke voorspelpunt krijgt `mAhead` (minuten vooruit t.o.v. de opname) zodat
 * score.mjs een voorspelling-voor-tijd-T kan matchen met de meting-op-T.
 */
import { readFile, mkdir, appendFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(fileURLToPath(import.meta.url));
const WET_MMH = 0.1; // drempel "het regent" in mm/uur

// ── Bron-helpers ─────────────────────────────────────────────────────────────
function buienradarToMmh(waarde) {
  const v = Number(waarde);
  if (!Number.isFinite(v) || v <= 0) return 0;
  const mmh = Math.pow(10, (v - 109) / 32);
  return mmh < 0.05 ? 0 : Math.round(mmh * 100) / 100;
}

// Amsterdam minuten-van-de-dag, voor het omzetten van Buienradars HH:MM.
function amsMinutesOfDay(d) {
  const s = d.toLocaleString('en-GB', {
    timeZone: 'Europe/Amsterdam',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  const [h, m] = s.split(':').map(Number);
  return h * 60 + m;
}

async function fetchBuienradar(lat, lon, runEpoch) {
  const r = await fetch(`https://gpsgadget.buienradar.nl/data/raintext?lat=${lat}&lon=${lon}`);
  const txt = await r.text();
  const nowMin = amsMinutesOfDay(new Date(runEpoch));
  return txt.trim().split('\n').map((line) => {
    const [w, t] = line.split('|');
    const [hh, mm] = t.trim().split(':').map(Number);
    let ahead = hh * 60 + mm - nowMin;
    if (ahead < -120) ahead += 1440; // over middernacht
    return { mAhead: ahead, mmh: buienradarToMmh(w) };
  });
}

// Open-Meteo per model. 'knmi_seamless' = wat Plenspauze gebruikt;
// 'knmi_harmonie_arome_netherlands' = het rúwe officiële KNMI HARMONIE-model.
async function fetchOpenMeteo(lat, lon, runEpoch, model) {
  const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}` +
    `&minutely_15=precipitation,precipitation_probability&models=${model}` +
    `&timezone=Europe%2FAmsterdam&forecast_minutely_15=10`;
  // Herkansen. Dit was de ENIGE bron zonder, en dat was te zien: op de
  // GitHub-runner faalden 7 tot 9 van de 18 aanroepen per ronde met 'fetch
  // failed' — een netwerkfout, geen 429. Vanaf hier lijkt dezelfde API
  // kerngezond (5 van 5 in 0,2 s), dus het zit in de runner of in hoe
  // Open-Meteo drukke cloud-adressen behandelt.
  //
  // Dat het pas nu opviel, komt doordat een mislukte aanroep eerder de HELE
  // locatie weggooide. Sinds elke bron zijn eigen fout opvangt, zie je in
  // plaats van minder records gewoon dat dit veld vaker leeg is.
  const wacht = [800, 2500, 6000];
  let j = null;
  for (let poging = 0; poging <= wacht.length; poging++) {
    try {
      const r = await fetch(url);
      if (r.ok) {
        j = await r.json();
        if (j?.minutely_15) break;
      }
      j = null;
    } catch {
      j = null;
    }
    if (poging < wacht.length) await new Promise((res) => setTimeout(res, wacht[poging]));
  }
  if (!j?.minutely_15) throw new Error('Open-Meteo gaf na 4 pogingen niets bruikbaars');
  const off = (j.utc_offset_seconds ?? 0) * 1000;
  const { time, precipitation, precipitation_probability } = j.minutely_15;
  return time.map((iso, i) => {
    const epoch = Date.parse(`${iso}:00Z`) - off;
    return {
      mAhead: Math.round((epoch - runEpoch) / 60000),
      mmh: Math.round((precipitation[i] ?? 0) * 4 * 100) / 100, // mm/15min -> mm/u
      prob: precipitation_probability[i] ?? 0,
    };
  });
}

// ── Officiële KNMI-radar-nowcast op punt (WMS GetFeatureInfo, mm/uur) ────────
// Dit is zowel een VOORSPELBRON (0–2 u) als — op mAhead≈0 — de hyperlokale
// GRONDWAARHEID: de officiële radar op je exacte punt i.p.v. een station op 15 km.
/**
 * Een sleutel uit de omgeving halen, en hard stoppen als hij er niet is.
 *
 * Hier stond vroeger `process.env.X ?? '<sleutel>'`. Dat leek handig, maar het
 * was de reden dat een storing 26 dagen onzichtbaar bleef: toen de secret niet
 * was gezet, viel de logger terug op een verlopen sleutel, kreeg netjes 403,
 * sloeg niets op en ging vrolijk door. De bestanden zagen er prima uit — er
 * stonden alleen twee velden minder in.
 *
 * Een ontbrekende sleutel hoort te knallen, niet te fluisteren. En een openbare
 * repo is sowieso geen plek voor een sleutel.
 *
 * Maar NIET afbreken. Ontbreekt één sleutel, dan zou stoppen ook de bronnen
 * meenemen die het wél doen, en dan verlies je vier metingen om één fout. We
 * klagen luid, slaan die ene bron over, en laten de rest doorlopen. Dat het
 * zichtbaar blijft is nu de taak van bronnen.mjs: die faalt na de ronde en
 * daar krijg je een mail van.
 */
function sleutel(naam, waarvoor) {
  const v = process.env[naam];
  if (!v) {
    console.error(
      `\n  ONTBREKENDE SLEUTEL: ${naam} — ${waarvoor}.\n` +
        `  Deze bron levert niets tot hij er is. De rest gaat door.\n` +
        `  Zet hem als repository-secret (Settings > Secrets > Actions), of lokaal:\n` +
        `    export ${naam}=...\n` +
        `  Nieuwe sleutels: https://developer.dataplatform.knmi.nl\n`,
    );
    return '';
  }
  return v;
}

const KNMI_WMS = 'https://api.dataplatform.knmi.nl/wms/adaguc-server';
const KNMI_WMS_KEY =
  sleutel('KNMI_WMS_KEY', 'de WMS-sleutel (radarkaart en nowcast)');

function flattenAdaguc(data) {
  const out = [];
  const walk = (o) => {
    if (!o || typeof o !== 'object') return;
    for (const [k, v] of Object.entries(o)) {
      if (v && typeof v === 'object') walk(v);
      else {
        const t = Date.parse(k);
        const n = v === 'nodata' || v == null ? NaN : Number(v);
        // Alleen fysisch mogelijke waarden (de forecast-laag geeft soms onzin:
        // negatief, of uitschieters van miljarden mm/u).
        if (Number.isFinite(t) && Number.isFinite(n) && n >= 0 && n <= 200) out.push({ t, mmh: n });
      }
    }
  };
  walk(data);
  return out.sort((a, b) => a.t - b.t);
}

async function fetchKnmiRadar(lat, lon, runEpoch) {
  const iso = (ms) => new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z');
  const e = 0.03;
  const latestRun = Math.floor((runEpoch - 5 * 60000) / 300000) * 300000;

  async function q(dataset, layer, from, to, ref) {
    const p = new URLSearchParams({
      DATASET: dataset, SERVICE: 'WMS', VERSION: '1.3.0', REQUEST: 'GetFeatureInfo',
      LAYERS: layer, QUERY_LAYERS: layer, CRS: 'EPSG:4326',
      BBOX: `${lat - e},${lon - e},${lat + e},${lon + e}`,
      WIDTH: '50', HEIGHT: '50', I: '25', J: '25',
      INFO_FORMAT: 'application/json',
      // Eén tijdstip → exacte TIME; anders een bereik (zie fetchKnmiRadar).
      TIME: from === to ? iso(from) : `${iso(from)}/${iso(to)}`,
    });
    if (ref) p.set('DIM_reference_time', iso(ref));
    const r = await fetch(`${KNMI_WMS}?${p}`, { headers: { Authorization: KNMI_WMS_KEY } });
    if (!r.ok) return null;
    const txt = await r.text();
    if (txt.trim().startsWith('<')) return null; // ServiceException
    const j = JSON.parse(txt);
    const L = Array.isArray(j) ? j[0] : null;
    if (!L || !/mm/i.test(L.units ?? '')) return null;
    const pts = flattenAdaguc(L.data);
    return pts.length ? pts : null;
  }

  // Meting: één bevraging over een tijdsbereik werkt hier prima.
  const obs = await q(
    'radar_reflectivity_composites', 'precipitation',
    runEpoch - 15 * 60000, runEpoch + 5 * 60000,
  );

  // Voorspelling: ELK TIJDSTIP APART opvragen.
  //
  // Gemeten 28 aug 2026 (Utrecht, run 13:05, bui van 27 mm/u in aantocht):
  //   met een tijdsbereik  → 48,7 daarna 0,00  0,00  0,00  0,00 …
  //   per tijdstip apart   → 48,7  12,8  8,2  4,6  1,7  0,36  0,12
  // ADAGUC geeft bij een bereik alleen de eerste stap terug en vult de rest met
  // nullen. Daardoor leek de KNMI-nowcast maandenlang onbruikbaar (0% trefkans
  // vanaf +30 min) terwijl het product gewoon werkt. Exacte tijdstippen MOETEN
  // op 5 minuten uitgelijnd zijn, anders volgt InvalidDimensionValue.
  const stappen = [15, 30, 45, 60, 75, 90, 105, 120];
  const fc = [];
  for (const min of stappen) {
    const t = Math.round((runEpoch + min * 60000) / 300000) * 300000;
    const pts = await q('radar_forecast_2.0', 'precipitation_nowcast', t, t, latestRun);
    if (pts?.length) fc.push(pts[0]);
  }

  if (!obs && !fc.length) throw new Error('geen radar-data');
  return [...(obs ?? []), ...fc]
    .sort((a, b) => a.t - b.t)
    .map((p) => ({ mAhead: Math.round((p.t - runEpoch) / 60000), mmh: p.mmh }));
}

// ── Regenmeters van de waterschappen (KNMI Data Platform, CC BY 4.0) ─────────
// 16 waterschappen leveren hun eigen meetnet aan; het gecombineerde bestand
// wordt elke 5 minuten ververst en bevat ~147 meters met coördinaten.
//
// Waarom dit ertoe doet: het dichtstbijzijnde KNMI-station staat gemiddeld
// 8,5 km weg (Westzaan zelfs 14,2 km) en dat gat maakte onze meetlat onbruikbaar
// bij verspreide buien. Met deze meters erbij is dat gemiddeld 4,4 km, en bij
// Westzaan 2,8 km.
//
// LET OP: dit bestand loopt ~31 minuten achter. Daarom slaan we de MEETTIJD op
// en niet alleen de waarde — score.mjs matcht een voorspelling-voor-T met de
// metermeting óp T, ongeacht wanneer wij hem ophaalden.
const KNMI_OPENDATA = 'https://api.dataplatform.knmi.nl/open-data/v1';
const KNMI_OPENDATA_KEY =
  sleutel('KNMI_OPENDATA_KEY', 'de open-data-sleutel (regenmeters, waarschuwingen)');
const WATERSCHAP_DS = 'waterboard_raingauge_quality_controlled_all_combined';

async function knmiOpenData(pad, params) {
  const q = params ? `?${new URLSearchParams(params)}` : '';
  // Ruim wachten bij 429. De sleutel hieronder is de GEDEELDE anonieme
  // open-data-sleutel; die wordt door iedereen gebruikt en knijpt regelmatig af.
  // Gemeten 9 sep 2026: een run haalde 0 regenmeters op omdat alle vijf pogingen
  // binnen 22 seconden vielen. Nu tot ruim twee minuten, oplopend.
  //
  // De echte oplossing is een eigen sleutel (gratis, developer.dataplatform.knmi.nl).
  // Tot die er is, is dit een pleister — en een run zonder meters is niet erg,
  // zolang hij maar geen verzonnen data wegschrijft.
  const wacht = [2000, 5000, 10000, 20000, 35000, 55000];
  for (let poging = 0; poging <= wacht.length; poging++) {
    const r = await fetch(`${KNMI_OPENDATA}${pad}${q}`, {
      headers: { Authorization: KNMI_OPENDATA_KEY },
    });
    if (r.status === 429 && poging < wacht.length) {
      await new Promise((res) => setTimeout(res, wacht[poging]));
      continue;
    }
    if (!r.ok) return null;
    return r.json();
  }
  return null;
}

/**
 * FEWS-PI XML uitlezen. Geen XML-parser in Node, maar het bestand is
 * machinaal gegenereerd en volstrekt regelmatig, dus regexen volstaan.
 * De bron bevat een encodingfout (accenten komen kapot binnen); daarom lezen we
 * tolerant in en negeren we onleesbare tekens in de stationsnaam.
 */
function parseRegenmeters(xml) {
  const uit = [];
  for (const blok of xml.split('<series>').slice(1)) {
    const pak = (tag) => blok.match(new RegExp(`<${tag}>([^<]*)</${tag}>`))?.[1];
    const lat = Number(pak('lat'));
    const lon = Number(pak('lon'));
    const stap = Number(blok.match(/<timeStep[^>]*multiplier="(\d+)"/)?.[1]);
    const ev = blok.match(/<event date="([^"]+)" time="([^"]+)" value="([^"]+)"(?: flag="([^"]+)")?/);
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || !ev) continue;
    const mm = Number(ev[3]);
    const vlag = ev[4] ?? '000000';
    // Vlag 50 = meter of radar leverde niets. Zulke punten weglaten: een
    // ontbrekende meting mag nooit als "droog" meetellen.
    if (!Number.isFinite(mm) || vlag.includes('50')) continue;
    uit.push({
      naam: (pak('stationName') ?? '').replace(/[^\x20-\x7e\u00c0-\u017f]/g, '').trim(),
      lat,
      lon,
      mm,
      // timeZone in het bestand is 0.0 → UTC.
      tijd: `${ev[1]}T${ev[2]}Z`,
      // 5-minuutssom → mm/uur, zodat het vergelijkbaar is met alle andere bronnen.
      mmh: Math.round((mm * (3600 / (stap || 300))) * 100) / 100,
    });
  }
  return uit;
}

async function fetchRegenmeters() {
  const lijst = await knmiOpenData(`/datasets/${WATERSCHAP_DS}/versions/1.0/files`, {
    maxKeys: '1',
    orderBy: 'created',
    sorting: 'desc',
  });
  const naam = lijst?.files?.[0]?.filename;
  if (!naam) return [];
  const link = await knmiOpenData(
    `/datasets/${WATERSCHAP_DS}/versions/1.0/files/${naam}/url`,
  );
  if (!link?.temporaryDownloadUrl) return [];
  const r = await fetch(link.temporaryDownloadUrl);
  if (!r.ok) return [];
  return parseRegenmeters(await r.text());
}

function nearestMeter(meters, lat, lon) {
  let best = null;
  let bestD = Infinity;
  for (const m of meters) {
    const d = Math.hypot((m.lat - lat) * 111, (m.lon - lon) * 68);
    if (d < bestD) {
      bestD = d;
      best = m;
    }
  }
  if (!best) return null;
  return {
    naam: best.naam,
    afstandKm: Math.round(bestD * 10) / 10,
    mm: best.mm,
    mmh: best.mmh,
    tijd: best.tijd,
    // De coördinaten van de meter zelf, om de radar dáár uit te lezen.
    lat: best.lat,
    lon: best.lon,
  };
}

/**
 * Wat de radar zag OP DE COÖRDINATEN VAN DE REGENMETER, op het moment dat de
 * meter mat.
 *
 * Waarom dit apart wordt gelogd: de radar afrekenen op onze stadspunten meet
 * twee dingen tegelijk — de kalibratiefout van de radar én de afstand tot de
 * meter. Op de meter zelf valt die afstand weg en houd je de zuivere
 * kalibratiefout over.
 *
 * Aanleiding (gemeten 9 sep 2026, 103 regen-momenten): waar een meter binnen
 * 4 km regen mat, las de radar er mediaan 31% van, en zag hij 23% van de keren
 * helemaal niets. Bij 8-20 km was dat 0% en 69% — dat is de afstand, niet de
 * radar. Om die twee uit elkaar te trekken is deze meting nodig.
 */
async function radarOpMeter(meter, runEpoch) {
  if (!meter || meter.lat == null || !meter.tijd) return null;
  const meetTijd = Date.parse(meter.tijd);
  if (!Number.isFinite(meetTijd)) return null;
  const iso = (ms) => new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z');
  const e = 0.02;
  const p = new URLSearchParams({
    DATASET: 'radar_reflectivity_composites', SERVICE: 'WMS', VERSION: '1.3.0',
    REQUEST: 'GetFeatureInfo', LAYERS: 'precipitation', QUERY_LAYERS: 'precipitation',
    CRS: 'EPSG:4326',
    BBOX: `${meter.lat - e},${meter.lon - e},${meter.lat + e},${meter.lon + e}`,
    WIDTH: '20', HEIGHT: '20', I: '10', J: '10', INFO_FORMAT: 'application/json',
    // Rond de MEETTIJD van de meter, niet rond nu: het bestand loopt ~31 min
    // achter en anders vergelijk je twee verschillende momenten.
    TIME: `${iso(meetTijd - 6 * 60000)}/${iso(meetTijd + 6 * 60000)}`,
  });
  try {
    const r = await fetch(`${KNMI_WMS}?${p}`, { headers: { Authorization: KNMI_WMS_KEY } });
    if (!r.ok) return null;
    const txt = await r.text();
    if (txt.trim().startsWith('<')) return null;
    const j = JSON.parse(txt);
    const L = Array.isArray(j) ? j[0] : null;
    if (!L || !/mm/i.test(L.units ?? '')) return null;
    const pts = flattenAdaguc(L.data);
    if (!pts.length) return null;
    // De waarde het dichtst bij de meettijd.
    const best = pts.reduce((b, x) =>
      Math.abs(x.t - meetTijd) < Math.abs(b.t - meetTijd) ? x : b);
    return { mmh: best.mmh, tijd: new Date(best.t).toISOString(), afwijkingMin: Math.round((best.t - meetTijd) / 60000) };
  } catch {
    return null;
  }
}

// ── KNMI EDR: officiële 10-minuten stationswaarnemingen ─────────────────────
// 77 stations, CC BY 4.0, dezelfde bron als de rest. Vervangt op termijn de
// Buienradar-stationfeed (40 stations, niet-commercieel) als grondwaarheid.
// Levert behalve neerslag ook GEMETEN wind — richting en snelheid, 10-minuten.
//
// LET OP: `datetime` moet absolute ISO-tijden zijn; `PT60M/now` wordt geweigerd.
// De oude open-data set `Actuele10mindataKNMIstations` is bevroren sinds okt
// 2025 — die geeft stilletjes stokoude data. Dit is de opvolger.
const EDR = 'https://api.dataplatform.knmi.nl/edr/v1/collections/10-minute-in-situ-meteorological-observations';
const EDR_KEY =
  sleutel('KNMI_EDR_KEY', 'de EDR-sleutel (10-minuten stationswaarnemingen)');

async function edr(pad, params) {
  const q = params ? `?${new URLSearchParams(params)}` : '';
  for (let poging = 0; poging < 4; poging++) {
    const r = await fetch(`${EDR}${pad}${q}`, { headers: { Authorization: EDR_KEY } });
    if (r.status === 429) {
      await new Promise((res) => setTimeout(res, 1200 * (poging + 1)));
      continue;
    }
    if (!r.ok) return null;
    return r.json();
  }
  return null;
}

let _edrLocaties = null;
async function edrStations() {
  if (_edrLocaties) return _edrLocaties;
  const j = await edr('/locations');
  _edrLocaties = (j?.features ?? [])
    .map((f) => ({
      id: f.id,
      naam: f.properties?.name ?? f.id,
      lat: f.geometry?.coordinates?.[1],
      lon: f.geometry?.coordinates?.[0],
    }))
    .filter((s) => Number.isFinite(s.lat) && Number.isFinite(s.lon));
  return _edrLocaties;
}

/**
 * Temperatuur + dauwpunt bij het dichtstbijzijnde station dat ze ÉCHT meet.
 * Alleen nodig als het regenstation ze niet heeft (tempC is daar ~10% leeg).
 * Voor "landt het?": T − dauwpunt zegt hoe droog de lucht onder de wolk is.
 */
async function fetchLuchtNabij(lat, lon, runEpoch) {
  const stations = await edrStations();
  const van = new Date(runEpoch - 40 * 60000).toISOString().replace(/\.\d+Z$/, 'Z');
  const tot = new Date(runEpoch).toISOString().replace(/\.\d+Z$/, 'Z');
  const met = stations
    .map((s) => ({ ...s, km: Math.hypot((s.lat - lat) * 111, (s.lon - lon) * 68) }))
    .sort((a, b) => a.km - b.km);
  for (const s of met.slice(0, 5)) {
    const j = await edr(`/locations/${s.id}`, { 'parameter-name': 'ta,td,rh', datetime: `${van}/${tot}` });
    const cov = j?.coverages?.[0];
    const t = laatste(cov, 'ta'), d = laatste(cov, 'td');
    if (!t || !d) continue;
    return {
      naam: s.naam, id: s.id, afstandKm: Math.round(s.km * 10) / 10,
      tempC: t.waarde, dauwpuntC: d.waarde, vochtPct: laatste(cov, 'rh')?.waarde ?? null, tijd: d.tijd,
    };
  }
  return null;
}

/** Laatste niet-lege waarde uit een CoverageJSON-reeks, met bijbehorende tijd. */
function laatste(cov, param) {
  const vals = cov?.ranges?.[param]?.values;
  const tijden = cov?.domain?.axes?.t?.values;
  if (!vals || !tijden) return null;
  for (let i = vals.length - 1; i >= 0; i--) {
    if (vals[i] != null) return { waarde: vals[i], tijd: tijden[i] };
  }
  return null;
}

/**
 * Waarneming bij het dichtstbijzijnde EDR-station. Niet elk station meet alles:
 * wind heeft 16/16 in de steekproef, neerslagintensiteit 9/16. Ontbrekende
 * waarden blijven null — nooit invullen als 0.
 */
async function fetchEdrNabij(lat, lon, runEpoch) {
  const stations = await edrStations();
  if (!stations.length) return null;
  const met = stations
    .map((s) => ({ ...s, km: Math.hypot((s.lat - lat) * 111, (s.lon - lon) * 68) }))
    .sort((a, b) => a.km - b.km);

  const van = new Date(runEpoch - 40 * 60000).toISOString().replace(/\.\d+Z$/, 'Z');
  const tot = new Date(runEpoch).toISOString().replace(/\.\d+Z$/, 'Z');

  // Hooguit drie stations proberen: het dichtstbijzijnde meet niet altijd regen.
  for (const s of met.slice(0, 3)) {
    const j = await edr(`/locations/${s.id}`, {
      // td/rh: droogte onder de wolk ("landt het?"); dr: regenduur in s per
      // 10 min — gevoeliger dan de intensiteit bij motregen.
      'parameter-name': 'dd,ff,fx,ta,rg,td,rh,dr',
      datetime: `${van}/${tot}`,
    });
    const cov = j?.coverages?.[0];
    if (!cov) continue;
    const regen = laatste(cov, 'rg');
    const wind = laatste(cov, 'ff');
    const richting = laatste(cov, 'dd');
    if (!regen && !wind) continue;
    return {
      naam: s.naam,
      id: s.id,
      afstandKm: Math.round(s.km * 10) / 10,
      regenNu: regen ? regen.waarde : null, // mm/uur, gemeten
      windMs: wind ? wind.waarde : null,
      windRichting: richting ? richting.waarde : null,
      stootMs: laatste(cov, 'fx')?.waarde ?? null,
      tempC: laatste(cov, 'ta')?.waarde ?? null,
      dauwpuntC: laatste(cov, 'td')?.waarde ?? null,
      vochtPct: laatste(cov, 'rh')?.waarde ?? null,
      regenDuurS: laatste(cov, 'dr')?.waarde ?? null,
      tijd: (regen ?? wind).tijd,
    };
  }
  return null;
}

// ── Samen Meten: burgersensoren van het RIVM (14.519 in de index) ───────────
// Ongekend dicht — gemiddeld 0,9 km tot de dichtstbijzijnde LEVENDE sensor,
// tegen 8,5 km voor KNMI. Maar er zitten drie flinke haken aan, en die zijn
// gemeten, niet vermoed:
//
//  1. Slechts 25% leeft nog. De mediane sensor in de index meette voor het
//     laatst anderhalf jaar geleden.
//  2. Ze verversen PER UUR. Voor een app over de komende twee uur is dat grof.
//  3. De waarden zijn ongekalibreerd en soms onmogelijk: 0,0% vochtigheid
//     bestaat niet, en 34% in Rotterdam naast 99,9% in Groningen op hetzelfde
//     uur is geen weer maar ruis.
//
// We loggen het toch, want de vraag "voegt een vochtigheidssprong iets toe aan
// het voorspellen van regen" is beter te beantwoorden met data dan met een
// vermoeden. Maar de verwachting is laag, en dat hoort hier te staan.
const SAMENMETEN = 'https://api-samenmeten.rivm.nl/v1.0';
let _smIndex = null;

async function samenMetenIndex() {
  if (_smIndex !== null) return _smIndex;
  try {
    const { readFile } = await import('node:fs/promises');
    _smIndex = JSON.parse(await readFile(new URL('./samenmeten-index.json', import.meta.url), 'utf8'));
  } catch {
    _smIndex = [];
  }
  return _smIndex;
}

async function laatsteMeting(datastreamId) {
  const u = `${SAMENMETEN}/Datastreams(${datastreamId})/Observations?%24top=1&%24orderby=phenomenonTime%20desc`;
  try {
    const r = await fetch(u);
    if (!r.ok) return null;
    const v = (await r.json()).value ?? [];
    if (!v.length) return null;
    return { waarde: Number(v[0].result), tijd: v[0].phenomenonTime };
  } catch {
    return null;
  }
}

/**
 * Dichtstbijzijnde LEVENDE vochtigheidssensor. Loopt de kandidaten op afstand
 * af tot er één antwoordt met een verse, plausibele waarde.
 *
 * 0 en 100 procent worden geweigerd: dat zijn de standaardwaarden van een kapotte
 * sensor, en een kapotte meting is erger dan geen meting.
 */
async function fetchSamenMeten(lat, lon, maxKandidaten = 12, budgetMs = 25000) {
  const deadline = Date.now() + budgetMs;
  const idx = await samenMetenIndex();
  if (!idx.length) return null;
  const dicht = idx
    .filter((s) => s.rh)
    .map((s) => ({ ...s, km: Math.hypot((s.lat - lat) * 111, (s.lon - lon) * 68) }))
    .sort((a, b) => a.km - b.km)
    .slice(0, maxKandidaten);

  for (const s of dicht) {
    // Tijdbudget: rond Amsterdam is de dichtstbijzijnde levende sensor zo ver
    // weg dat het aflopen van twaalf kandidaten een minuut kostte. Eén ontbrekende
    // waarneming is dat niet waard — de ronde moet door.
    if (Date.now() > deadline) break;
    const m = await laatsteMeting(s.rh);
    if (!m || !Number.isFinite(m.waarde)) continue;
    const uurOud = (Date.now() - Date.parse(m.tijd)) / 3600000;
    if (uurOud > 3) continue;
    if (m.waarde <= 0.5 || m.waarde >= 99.99) continue;
    return {
      station: s.station,
      afstandKm: Math.round(s.km * 10) / 10,
      vocht: m.waarde,
      tijd: m.tijd,
    };
  }
  return null;
}

async function fetchStations() {
  const r = await fetch('https://data.buienradar.nl/2.0/feed/json');
  const j = await r.json();
  return j.actual.stationmeasurements.filter((s) => s.lat != null && s.lon != null);
}

function nearestStation(stations, lat, lon) {
  let best = null, bestD = Infinity;
  for (const s of stations) {
    const d = Math.hypot((s.lat - lat) * 111, (s.lon - lon) * 70);
    if (d < bestD) { bestD = d; best = s; }
  }
  if (!best) return null;
  return {
    naam: best.stationname,
    afstandKm: Math.round(bestD * 10) / 10,
    regenNu: best.precipitation ?? null, // mm/u, échte meting
  };
}

// ── Hoofdlus ─────────────────────────────────────────────────────────────────
const locations = JSON.parse(await readFile(join(ROOT, 'locations.json'), 'utf8'));
const runEpoch = Date.now();
const runIso = new Date(runEpoch).toISOString();

let stations = [];
try {
  stations = await fetchStations();
} catch (e) {
  console.error('Stationfeed mislukt:', e.message);
}

let meters = [];
try {
  meters = await fetchRegenmeters();
  console.log(`${meters.length} waterschaps-regenmeters opgehaald`);
} catch (e) {
  console.error('Regenmeters mislukt:', e.message);
}

const records = [];
for (const loc of locations) {
  try {
    // Elke bron vangt zijn eigen fout op. Dat is het hele punt van deze opzet:
    // valt er één om, dan bewaren we nog steeds de vier die het wél deden.
    //
    // Hiervoor hadden `ours`, `knmi` en `buienradar` geen vangnet, en gooide
    // een hik van Open-Meteo de HELE locatie weg — inclusief de radar, de
    // EDR-meting, de regenmeter en Samen Meten, die allemaal antwoord hadden
    // gegeven. Gemeten op 16 okt 2026 tijdens een 429-bui: zes van de negen
    // locaties verdwenen zo, en met elke locatie vier goede metingen.
    const vang = (naam) => (e) => {
      console.error(`  ${naam} ${loc.naam}: ${e.message}`);
      return null;
    };
    const [ours, knmi, buienradar, knmiradar] = await Promise.all([
      fetchOpenMeteo(loc.lat, loc.lon, runEpoch, 'knmi_seamless').catch(vang('model')),
      fetchOpenMeteo(loc.lat, loc.lon, runEpoch, 'knmi_harmonie_arome_netherlands')
        .catch(vang('KNMI-model')),
      fetchBuienradar(loc.lat, loc.lon, runEpoch).catch(vang('Buienradar')),
      fetchKnmiRadar(loc.lat, loc.lon, runEpoch).catch(vang('KNMI-radar')),
    ]);
    const station = stations.length ? nearestStation(stations, loc.lat, loc.lon) : null;
    const waterschap = meters.length ? nearestMeter(meters, loc.lat, loc.lon) : null;
    // Radar op de meter zelf: zonder afstand ertussen is dit de zuivere
    // kalibratiefout van de radar.
    const meterRadar = await radarOpMeter(waterschap, runEpoch).catch(() => null);
    const samenmeten = await fetchSamenMeten(loc.lat, loc.lon).catch(() => null);
    const edrstation = await fetchEdrNabij(loc.lat, loc.lon, runEpoch).catch((e) => {
      console.error(`  EDR ${loc.naam}: ${e.message}`);
      return null;
    });
    // Droogte onder de wolk: van het regenstation als dat temp+dauwpunt
    // meet, anders het dichtstbijzijnde station dat dat wel doet.
    const lucht = edrstation?.tempC != null && edrstation?.dauwpuntC != null
      ? { naam: edrstation.naam, id: edrstation.id, afstandKm: edrstation.afstandKm, tempC: edrstation.tempC,
          dauwpuntC: edrstation.dauwpuntC, vochtPct: edrstation.vochtPct, tijd: edrstation.tijd }
      : await fetchLuchtNabij(loc.lat, loc.lon, runEpoch).catch(() => null);
    records.push({
      ts: runIso,
      epoch: runEpoch,
      loc: loc.naam,
      lat: loc.lat,
      lon: loc.lon,
      station,
      waterschap,
      meterRadar,
      samenmeten,
      edrstation,
      lucht,
      ours,
      knmi,
      buienradar,
      knmiradar,
    });
    // '?' betekent hier "niet gemeten", en dat is iets anders dan "droog".
    const wet = (arr) =>
      !arr?.length ? '?' : arr.some((p) => p.mAhead >= 0 && p.mAhead <= 120 && p.mmh >= WET_MMH)
        ? 'REGEN'
        : 'droog';
    console.log(
      `${loc.naam.padEnd(11)} nu:${station?.regenNu ?? '?'}mm/u ` +
      `(meter ${waterschap ? `${waterschap.mmh}mm/u @${waterschap.afstandKm}km` : '—'}` +
      `${edrstation ? `, EDR ${edrstation.regenNu ?? '?'}mm/u wind ${edrstation.windMs ?? '?'}m/s @${edrstation.afstandKm}km` : ''})  ` +
      `Plenspauze:${wet(ours)}  KNMI:${wet(knmi)}  ` +
      `Buienradar:${wet(buienradar)}  KNMIradar:${wet(knmiradar)}`,
    );
  } catch (e) {
    console.error(`${loc.naam}: mislukt — ${e.message}`);
  }
}

// Wegschrijven: één bestand per dag (Amsterdam-datum).
const dag = new Date(runEpoch).toLocaleDateString('en-CA', { timeZone: 'Europe/Amsterdam' });
const outDir = join(ROOT, 'data');
await mkdir(outDir, { recursive: true });
const outFile = join(outDir, `${dag}.ndjson`);
await appendFile(outFile, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
console.log(`\n${records.length} records → data/${dag}.ndjson`);
