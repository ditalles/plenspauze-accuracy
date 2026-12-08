#!/usr/bin/env python3
"""
radarbeelden.py — bewaar RUWE KNMI-radarbeelden, zodat we een eigen
extrapolatie kunnen bouwen en meten.

WAAROM DIT BESTAAT
Gemeten 8 dec 2026 (licentie.mjs, gepaard op 347 buien, beide meetlatten):
Buienradar eruit halen halveert het aantal buien waarvoor we op tijd
waarschuwen — 49% naar 28% op de stationmeetlat, 69% naar 34% op de
regenmeter. Het verschil zit NIET in nauwkeurigheid maar in dekking: de
KNMI-radar ziet maar 37% van de buien 30 min vooruit, Buienradar 65%.

De radardata eronder is dezelfde. Het verschil is de extrapolatie. Die mogen
we zelf bouwen op deze bestanden (CC BY 4.0, commercieel toegestaan), en dat
is de enige route naar een app die legaal én goed is. Maar zonder opgeslagen
beelden is dat over een maand nog niet te meten — vandaar dit script.

WAT HET BEWAART
Eén rooster per tijdstap over heel het meetgebied, niet negen uitsneden rond
de steden. Een bui die over 30 minuten aankomt staat nu tot ~25 km weg, dus
een uitsnede zou ±30 km moeten zijn; negen daarvan overlappen en bewaren
hetzelfde drie keer. Eén rooster dient alle locaties, ook de locaties die er
later bij komen.

Op 2 km in plaats van 1 km: voor verplaatsing over een half uur voegt 1 km
niets toe en het kost vier keer zoveel. Downsamplen gebeurt met MAX, niet met
gemiddelde — een gemiddelde verdunt een smalle bui tot onder de drempel.

Alleen cellen met neerslag. Droge cellen zijn de overgrote meerderheid, dus
we betalen alleen als het regent, en dat is precies wanneer we de data nodig
hebben.

DE SCHAALFACTOR KOMT UIT HET BESTAND
KNMI documenteert de HDF5-structuur van deze dataset nergens. Een
hardgecodeerde factor zou stil verkeerde millimeters opleveren en dat zie je
pas maanden later. Daarom lezen we de kalibratieformule uit het bestand zelf
en falen we luid als die er niet staat.

GEBRUIK
  python3 radarbeelden.py            # haal de nieuwste beelden op en bewaar
  python3 radarbeelden.py --dump     # print de structuur, bewaar niets
  python3 radarbeelden.py --frames 6 # meer tijdstappen per keer
  python3 radarbeelden.py --bestand f.h5 --dump   # een bestand van schijf
"""
from __future__ import annotations

import json
import math
import os
import sys
import tempfile
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

HIER = Path(__file__).resolve().parent
API = "https://api.dataplatform.knmi.nl/open-data/v1"
DATASET, VERSIE = "nl_rdr_data_rtcor_5m", "1.0"
UIT = HIER / "data" / "radar"

MARGE_KM = 35.0   # hoe ver buiten de meetlocaties we nog bewaren
DAGLIMIET_MB = 40 # noodrem per dag; bij landelijke regen is 29 MB verwacht
STAP = 2          # downsamplefactor (2 => 2 km cellen)

# ── sleutel ──────────────────────────────────────────────────────────────────
def sleutel() -> str:
    k = os.environ.get("KNMI_OPENDATA_KEY", "").strip()
    if not k:
        print("radarbeelden: KNMI_OPENDATA_KEY ontbreekt — niets opgehaald", file=sys.stderr)
        sys.exit(0)   # geen harde fout: bronnen.mjs klaagt als er een etmaal niets komt
    return k


def haal(pad: str, params: dict | None = None) -> dict:
    url = f"{API}{pad}" + (f"?{urllib.parse.urlencode(params)}" if params else "")
    req = urllib.request.Request(url, headers={"Authorization": sleutel()})
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.load(r)


# ── polaire stereografische projectie ────────────────────────────────────────
# PROJ.4 van de dataset: +proj=stere +lat_0=90 +lon_0=0 +lat_ts=60
#                        +a=6378.14 +b=6356.75   (eenheden: km)
# Zelf gerekend in plaats van pyproj: de formule is twintig regels en dit
# houdt de logger afhankelijkheidsvrij op h5py/numpy na.
A, B = 6378.14, 6356.75
LAT_TS, LON_0 = 60.0, 0.0


def naar_xy(lat: float, lon: float) -> tuple[float, float]:
    e = math.sqrt(1 - (B * B) / (A * A))
    def t(phi: float) -> float:
        s = math.sin(phi)
        return math.tan(math.pi / 4 - phi / 2) / ((1 - e * s) / (1 + e * s)) ** (e / 2)
    phi, lam = math.radians(lat), math.radians(lon - LON_0)
    phi_ts = math.radians(LAT_TS)
    m_ts = math.cos(phi_ts) / math.sqrt(1 - e * e * math.sin(phi_ts) ** 2)
    # Snyder, polaire stereografisch met standaardparallel: rho = a*m_ts*t/t_ts.
    # Eerder stond hier een factor (1+sin phi_ts) extra, waardoor alle afstanden
    # 1,87x te groot werden. Gemeten op de negen meetlocaties: de verhouding
    # projectie/werkelijkheid was constant 1,948 terwijl bij 52 graden NB
    # 1,043 hoort. Een constante fout met 1% spreiding betekende: vorm goed,
    # schaal fout.
    rho = A * m_ts * t(phi) / t(phi_ts)
    return rho * math.sin(lam), -rho * math.cos(lam)


# ── roostergeometrie ─────────────────────────────────────────────────────────
# Het NL25-rooster is in de PROJECTIE rechthoekig, niet in lat/lon. De hoeken
# komen daarom uit het bestand zelf wanneer ze er staan, en anders uit de
# datasetbeschrijving. Zonder deze transformatie kan het rooster niet worden
# afgesneden, en dan bewaren we heel Noordwest-Europa: bij landelijke regen is
# dat honderden megabytes per dag.
# Terugval als het bestand geen hoeken meldt: de noordwesthoek van het
# NL25-rooster plus vierkante kilometercellen, zoals KNMI het rooster
# beschrijft. NIET de lat/lon-omhullende uit de datasetpagina gebruiken: die
# is in de projectie 842 bij 740 km terwijl het rooster 700 bij 765 cellen
# heeft, en dan komt er 1,20 km per cel uit in de breedte en 0,97 in de
# hoogte. Een rooster van vierkante kilometers kan die vorm niet hebben, en
# met zo'n transformatie zou elke locatie tientallen kilometers verschoven
# worden uitgelezen.
NW_TERUGVAL = (0.0, 55.974)   # lon, lat van de noordwesthoek
KM_TERUGVAL = 1.0             # celgrootte


def rooster(h5, vorm):
    """(x0, y0, dx, dy): kolom/rij -> geprojecteerde km. dy is negatief."""
    rijen, kolommen = vorm
    geo = h5.get("geographic") if hasattr(h5, "get") else None
    punten = None
    if geo is not None:
        for k, v in geo.attrs.items():
            if "corners" in k.lower():
                try:
                    g = [float(x) for x in tekst(v).replace(",", " ").split()]
                    if len(g) >= 8:
                        punten = [naar_xy(g[i + 1], g[i]) for i in range(0, 8, 2)]
                except ValueError:
                    pass
    if punten:
        # Vier hoekpunten van een rechthoek IN DE PROJECTIE: daar mag je
        # min/max op nemen. Op lat/lon mag dat niet, want die rechthoek is in
        # lat/lon geen rechthoek.
        xs = [p[0] for p in punten]
        ys = [p[1] for p in punten]
        x0, y0 = min(xs), max(ys)
        return x0, y0, (max(xs) - x0) / kolommen, (min(ys) - y0) / rijen
    x0, y0 = naar_xy(NW_TERUGVAL[1], NW_TERUGVAL[0])
    print("radarbeelden: geen hoeken in het bestand — noordwesthoek en "
          f"{KM_TERUGVAL} km cellen aangenomen", file=sys.stderr)
    return x0, y0, KM_TERUGVAL, -KM_TERUGVAL


def snij(vorm, trans, kader):
    """Indexvenster (rij0, rij1, kol0, kol1) voor het meetkader."""
    rijen, kolommen = vorm
    x0, y0, dx, dy = trans
    ks = sorted(int((x - x0) / dx) for x in (kader[0], kader[1]))
    rs = sorted(int((y - y0) / dy) for y in (kader[2], kader[3]))
    return (max(0, rs[0]), min(rijen, rs[1] + 1),
            max(0, ks[0]), min(kolommen, ks[1] + 1))


# ── HDF5 ─────────────────────────────────────────────────────────────────────
def tekst(v) -> str:
    """
    Attributen uit HDF5 komen als bytes, numpy-scalair of numpy-array. Een
    scalair heeft ook .tolist(), maar dat geeft een getal en geen lijst — daar
    liep de eerste versie op stuk (TypeError bij calibration_missing_data).
    Dus eerst omzetten, dan kijken of het een lijst werd.
    """
    if isinstance(v, bytes):
        return v.decode("utf8", "replace")
    if hasattr(v, "tolist"):
        v = v.tolist()
    if isinstance(v, (list, tuple)):
        return " ".join(tekst(x) for x in v)
    if isinstance(v, bytes):
        return v.decode("utf8", "replace")
    return str(v)


def boom(g, voor: str = "") -> list[str]:
    """Volledige structuur als tekstregels — dit is wat --dump print."""
    uit = []
    for k, v in g.attrs.items():
        uit.append(f"{voor}@{k} = {tekst(v)[:160]}")
    for naam, item in g.items():
        pad = f"{voor}{naam}"
        if hasattr(item, "items"):
            uit.append(f"{pad}/")
            uit += boom(item, pad + "/")
        else:
            uit.append(f"{pad}  shape={item.shape} dtype={item.dtype}")
            for k, v in item.attrs.items():
                uit.append(f"{pad}  @{k} = {tekst(v)[:160]}")
    return uit


def kalibratie(h5, beeldpad: str) -> tuple[float, float, set[int]]:
    """
    Lees 'GEO = a * PV + b' uit het bestand. Geeft (a, b, ongeldige waarden).
    Faalt met een volledige structuurdump als de formule er niet staat: dan
    weten we niet wat de getallen betekenen en is wegschrijven schadelijker
    dan niets doen.
    """
    groep = beeldpad.rsplit("/", 1)[0]
    kal = h5.get(f"{groep}/calibration")
    a = b = None
    ongeldig: set[int] = set()
    if kal is not None:
        for k, v in kal.attrs.items():
            s = tekst(v)
            if "formulas" in k.lower():
                m = s.replace(" ", "")
                try:
                    links = m.split("=", 1)[1]
                    a = float(links.split("*PV")[0])
                    rest = links.split("*PV", 1)[1]
                    b = float(rest.lstrip("+")) if rest else 0.0
                except (IndexError, ValueError):
                    pass
            if "missing" in k.lower() or "out_of_image" in k.lower() or "nodata" in k.lower():
                try:
                    ongeldig.add(int(float(s.split()[0])))
                except (ValueError, IndexError):
                    pass
    if a is None:
        print("radarbeelden: GEEN kalibratieformule gevonden. Structuur:", file=sys.stderr)
        for r in boom(h5):
            print("   " + r, file=sys.stderr)
        sys.exit(1)
    return a, b or 0.0, ongeldig


def zoek_beeld(h5) -> str:
    """Het eerste 2-D gegeven dat op beelddata lijkt."""
    gevonden: list[str] = []

    def loop(g, voor=""):
        for naam, item in g.items():
            pad = f"{voor}{naam}"
            if hasattr(item, "items"):
                loop(item, pad + "/")
            elif len(getattr(item, "shape", ())) == 2:
                gevonden.append(pad)

    loop(h5)
    voorkeur = [p for p in gevonden if "image_data" in p]
    if not (voorkeur or gevonden):
        print("radarbeelden: geen 2-D beeldgegeven gevonden", file=sys.stderr)
        sys.exit(1)
    return (voorkeur or gevonden)[0]


def tijd_van(h5, bestandsnaam: str) -> datetime:
    """Meettijd: eerst uit het bestand, anders uit de naam."""
    ov = h5.get("overview")
    if ov is not None:
        for k in ("product_datetime_start", "product_datetime_end"):
            if k in ov.attrs:
                s = tekst(ov.attrs[k]).strip()
                for fmt in ("%d-%b-%Y;%H:%M:%S.%f", "%d-%b-%Y;%H:%M:%S"):
                    try:
                        return datetime.strptime(s, fmt).replace(tzinfo=timezone.utc)
                    except ValueError:
                        continue
    cijfers = "".join(c for c in bestandsnaam if c.isdigit())
    if len(cijfers) >= 12:
        return datetime.strptime(cijfers[-12:], "%Y%m%d%H%M").replace(tzinfo=timezone.utc)
    raise ValueError(f"geen tijd te bepalen uit {bestandsnaam}")


# ── hoofdwerk ────────────────────────────────────────────────────────────────
def main() -> None:
    import numpy as np
    import h5py

    dump = "--dump" in sys.argv
    n_frames = 3
    for i, a in enumerate(sys.argv):
        if a == "--frames" and i + 1 < len(sys.argv):
            n_frames = max(1, int(sys.argv[i + 1]))

    locaties = json.loads((HIER / "locations.json").read_text())
    xs, ys = zip(*(naar_xy(l["lat"], l["lon"]) for l in locaties))
    kader = (min(xs) - MARGE_KM, max(xs) + MARGE_KM, min(ys) - MARGE_KM, max(ys) + MARGE_KM)

    # --bestand slaat het ophalen over. Dat is er voor het testen: zonder dit
    # is er geen enkele manier om de verwerking te controleren zonder sleutel,
    # en dan zou de hele keten pas in CI voor het eerst draaien.
    lokaal = None
    for i, a in enumerate(sys.argv):
        if a == "--bestand" and i + 1 < len(sys.argv):
            lokaal = Path(sys.argv[i + 1])

    if lokaal:
        bestanden = [lokaal.name]
    else:
        lijst = haal(
            f"/datasets/{DATASET}/versions/{VERSIE}/files",
            {"maxKeys": str(n_frames), "orderBy": "created", "sorting": "desc"},
        )
        bestanden = [f["filename"] for f in lijst.get("files", [])]
        if not bestanden:
            print("radarbeelden: lege bestandslijst", file=sys.stderr)
            sys.exit(0)

    UIT.mkdir(parents=True, exist_ok=True)
    nieuw = 0

    for naam in bestanden:
        if not lokaal:
            link = haal(f"/datasets/{DATASET}/versions/{VERSIE}/files/{naam}/url")
            url = link.get("temporaryDownloadUrl")
            if not url:
                print(f"radarbeelden: geen downloadlink voor {naam}", file=sys.stderr)
                continue
        # Binnengehaald bestand in zijn eigen lege map, nooit naast de scripts.
        with tempfile.TemporaryDirectory() as tmp:
            if lokaal:
                pad = lokaal
            else:
                pad = Path(tmp) / "frame.h5"
                with urllib.request.urlopen(url, timeout=120) as r, open(pad, "wb") as f:
                    f.write(r.read())

            with h5py.File(pad, "r") as h5:
                if dump:
                    print(f"\n=== {naam} ===")
                    for r in boom(h5):
                        print("  " + r)
                    beeldpad = zoek_beeld(h5)
                    rauw = h5[beeldpad][:]
                    a, b, ongeldig = kalibratie(h5, beeldpad)
                    print(f"\n  beeld      {beeldpad} {rauw.shape} {rauw.dtype}")
                    print(f"  formule    mm = {a} * PV + {b}")
                    print(f"  ongeldig   {sorted(ongeldig) or 'geen opgegeven'}")
                    print(f"  tijd       {tijd_van(h5, naam).isoformat()}")
                    print(f"  kader x/y  {kader}")
                    geldig = rauw[~np.isin(rauw, list(ongeldig))] if ongeldig else rauw
                    print(f"  waarden    min={geldig.min()} max={geldig.max()} "
                          f"nietnul={(geldig > 0).sum()} van {geldig.size}")
                    trans = rooster(h5, rauw.shape)
                    print(f"  transform  x0={trans[0]:.2f} y0={trans[1]:.2f} "
                          f"dx={trans[2]:.4f} dy={trans[3]:.4f} km/cel")
                    print(f"  venster    {snij(rauw.shape, trans, kader)} "
                          f"van {rauw.shape}")
                    print("  LOCATIECONTROLE — mm/5min hier moet overeenkomen met")
                    print("  station/meterRadar in de hoofdlog van hetzelfde tijdstip:")
                    for l in locaties:
                        x, y = naar_xy(l["lat"], l["lon"])
                        kol = int((x - trans[0]) / trans[2])
                        rij = int((y - trans[1]) / trans[3])
                        if 0 <= rij < rauw.shape[0] and 0 <= kol < rauw.shape[1]:
                            pv = rauw[rij, kol]
                            w = "ONGELDIG" if int(pv) in ongeldig else f"{pv * a + b:.3f} mm"
                            print(f"    {l['naam']:12s} rij={rij:4d} kol={kol:4d}  PV={pv:6}  {w}")
                        else:
                            print(f"    {l['naam']:12s} rij={rij:4d} kol={kol:4d}  BUITEN ROOSTER")
                    continue

                beeldpad = zoek_beeld(h5)
                a, b, ongeldig = kalibratie(h5, beeldpad)
                rauw = h5[beeldpad][:]
                rooster_cache = rooster(h5, rauw.shape)
                t = tijd_van(h5, naam)

            dagbestand = UIT / f"{t.date().isoformat()}.ndjson"
            # Noodrem. Verwacht is ~1 MB op een droge dag en 29 MB bij
            # landelijke regen; loopt het daarboven, dan is er iets mis met de
            # ontdubbeling of met het venster, en dan is doorschrijven erger
            # dan stoppen.
            if dagbestand.exists() and dagbestand.stat().st_size > DAGLIMIET_MB * 1024 * 1024:
                print(f"radarbeelden: {dagbestand.name} is boven {DAGLIMIET_MB} MB — "
                      "gestopt met bewaren voor vandaag", file=sys.stderr)
                break
            # Ontdubbelen: de logger draait elke 10 min, de beelden komen elke
            # 5 min, dus zonder dit belandt elk beeld twee of drie keer.
            stempel = t.isoformat().replace("+00:00", "Z")
            if dagbestand.exists() and f'"t":"{stempel}"' in dagbestand.read_text():
                continue

            trans = rooster_cache
            r0, r1, k0_, k1 = snij(rauw.shape, trans, kader)
            if r1 - r0 < 10 or k1 - k0_ < 10:
                print(f"radarbeelden: kader valt buiten het rooster "
                      f"(rijen {r0}-{r1}, kolommen {k0_}-{k1}) — beeld overgeslagen",
                      file=sys.stderr)
                continue
            rauw = rauw[r0:r1, k0_:k1]

            waarden = rauw.astype("float64")
            if ongeldig:
                waarden[np.isin(rauw, list(ongeldig))] = 0.0
            mm = waarden * a + b
            mm[mm < 0] = 0.0

            # Downsamplen met MAX, zodat een smalle bui niet verdunt.
            rijen, kolommen = mm.shape
            rr, kk = rijen // STAP * STAP, kolommen // STAP * STAP
            klein = mm[:rr, :kk].reshape(rr // STAP, STAP, kk // STAP, STAP).max(axis=(1, 3))

            # Sparse: alleen cellen met neerslag, als [index, honderdsten mm].
            honderdsten = np.rint(klein * 100).astype("int32")
            idx = np.flatnonzero(honderdsten > 0)
            cellen = np.empty(idx.size * 2, dtype="int32")
            cellen[0::2] = idx
            cellen[1::2] = honderdsten.ravel()[idx]

            regel = {
                "t": stempel,
                "bron": f"{DATASET}/{VERSIE}",
                "rijen": int(klein.shape[0]),
                "kolommen": int(klein.shape[1]),
                "kmPerCel": STAP,
                "eenheid": "mm_per_5min_x100",
                "kader": [round(v, 3) for v in kader],
                "venster": [r0, r1, k0_, k1],
                "proj4": "+proj=stere +lat_0=90 +lon_0=0 +lat_ts=60 +a=6378.14 +b=6356.75",
                "nietnul": int(idx.size),
                "cellen": cellen.tolist(),
            }
            with open(dagbestand, "a", encoding="utf8") as f:
                f.write(json.dumps(regel, separators=(",", ":")) + "\n")
            nieuw += 1
            print(f"radarbeelden: {stempel}  {idx.size} natte cellen van "
                  f"{klein.size}  ({dagbestand.name})")

    if not dump:
        print(f"radarbeelden: {nieuw} nieuwe beelden bewaard van {len(bestanden)} opgevraagd")


if __name__ == "__main__":
    main()
