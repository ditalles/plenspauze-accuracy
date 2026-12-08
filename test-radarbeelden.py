#!/usr/bin/env python3
"""
test-radarbeelden.py — controleert de verwerking van radarbeelden zonder
KNMI-sleutel, op een nagemaakt bestand met de verwachte HDF5-structuur.

Wat dit WEL aantoont: het vinden van het beeldgegeven, het uitlezen van de
kalibratieformule, de projectie, het afsnijden, het downsamplen met max, de
sparse codering, de ontdubbeling en het uitvoerformaat.

Wat dit NIET aantoont: of een ECHT KNMI-bestand deze structuur heeft. Dat is
precies waarom radarbeelden.py een --dump stand heeft: die print de structuur
van het echte bestand, en dan weten we het in plaats van het aan te nemen.

Draaien:  python3 test-radarbeelden.py
"""
import importlib.util
import json
import subprocess
import sys
import tempfile
from pathlib import Path

import h5py
import numpy as np

HIER = Path(__file__).resolve().parent
RIJEN, KOLOMMEN = 765, 700
SCHAAL = 0.01

spec = importlib.util.spec_from_file_location("rb", HIER / "radarbeelden.py")
rb = importlib.util.module_from_spec(spec)
spec.loader.exec_module(rb)

fouten = []


def eis(voorwaarde, wat):
    print(f"   {'✓' if voorwaarde else '✗'}  {wat}")
    if not voorwaarde:
        fouten.append(wat)


def maak_bestand(pad: Path, bui_rij: int, bui_kol: int, bui_mm: float) -> None:
    """Nagemaakt KNMI-radarbestand met één bui van 3x3 cellen."""
    with h5py.File(pad, "w") as f:
        ov = f.create_group("overview")
        ov.attrs["product_datetime_start"] = np.bytes_("08-DEC-2026;11:35:00.000")
        geo = f.create_group("geographic")
        # Vier hoekpunten als lon/lat, zoals KNMI ze opgeeft: de rechthoek is
        # in de PROJECTIE recht, in lat/lon niet.
        hoeken = []
        for x, y in [(0, 0), (KOLOMMEN, 0), (KOLOMMEN, -RIJEN), (0, -RIJEN)]:
            hoeken += list(xy_naar_lonlat(x, y))
        geo.attrs["geo_product_corners"] = np.array(hoeken, dtype="float64")
        geo.attrs["geo_number_columns"] = KOLOMMEN
        geo.attrs["geo_number_rows"] = RIJEN
        img = f.create_group("image1")
        data = np.zeros((RIJEN, KOLOMMEN), dtype="uint16")
        data[bui_rij - 1:bui_rij + 2, bui_kol - 1:bui_kol + 2] = int(bui_mm / SCHAAL)
        data[0, 0] = 65535          # ongeldige cel, moet genegeerd worden
        img.create_dataset("image_data", data=data)
        kal = img.create_group("calibration")
        kal.attrs["calibration_formulas"] = np.bytes_(f"GEO = {SCHAAL:.6f} * PV + 0.000000")
        kal.attrs["calibration_missing_data"] = 65535
        kal.attrs["calibration_out_of_image"] = 65535


def xy_naar_lonlat(x: float, y: float) -> tuple[float, float]:
    """Numerieke inverse van naar_xy: genoeg voor een testbestand."""
    import math
    x0, y0 = rb.naar_xy(55.974, 0.0)
    lon, lat = 5.0, 52.0
    for _ in range(80):
        cx, cy = rb.naar_xy(lat, lon)
        dx, dy = (x0 + x) - cx, (y0 + y) - cy
        if abs(dx) < 1e-7 and abs(dy) < 1e-7:
            break
        e = 0.01
        ax, ay = rb.naar_xy(lat, lon + e)
        bx, by = rb.naar_xy(lat + e, lon)
        j = [[(ax - cx) / e, (bx - cx) / e], [(ay - cy) / e, (by - cy) / e]]
        det = j[0][0] * j[1][1] - j[0][1] * j[1][0]
        if abs(det) < 1e-12:
            break
        lon += (dx * j[1][1] - j[0][1] * dy) / det
        lat += (j[0][0] * dy - dx * j[1][0]) / det
    return lon, lat


print("\n🧪 radarbeelden.py op een nagemaakt bestand\n")

locaties = json.loads((HIER / "locations.json").read_text())
amsterdam = next(l for l in locaties if l["naam"] == "Amsterdam")
x, y = rb.naar_xy(amsterdam["lat"], amsterdam["lon"])
nw_x, nw_y = rb.naar_xy(55.974, 0.0)
a_rij, a_kol = int((y - nw_y) / -1.0), int((x - nw_x) / 1.0)
BUI_MM = 1.23

with tempfile.TemporaryDirectory() as tmp:
    bestand = Path(tmp) / "RAD_NL25_RAC_RT_202612081135.h5"
    maak_bestand(bestand, a_rij, a_kol, BUI_MM)

    # ── losse onderdelen ──
    with h5py.File(bestand, "r") as f:
        beeldpad = rb.zoek_beeld(f)
        eis(beeldpad == "image1/image_data", f"beeldgegeven gevonden: {beeldpad}")
        a, b, ongeldig = rb.kalibratie(f, beeldpad)
        eis(abs(a - SCHAAL) < 1e-9 and b == 0.0, f"kalibratie uit het bestand: mm = {a} * PV + {b}")
        eis(65535 in ongeldig, f"ongeldige waarden herkend: {sorted(ongeldig)}")
        t = rb.tijd_van(f, bestand.name)
        eis(t.isoformat().startswith("2026-12-08T11:35"), f"tijd uit het bestand: {t.isoformat()}")
        trans = rb.rooster(f, (RIJEN, KOLOMMEN))
        eis(abs(trans[2] - 1.0) < 0.02 and abs(trans[3] + 1.0) < 0.02,
            f"celgrootte uit de hoekpunten: dx={trans[2]:.4f} dy={trans[3]:.4f} km")
        venster = rb.snij((RIJEN, KOLOMMEN), trans, (
            min(rb.naar_xy(l["lat"], l["lon"])[0] for l in locaties) - rb.MARGE_KM,
            max(rb.naar_xy(l["lat"], l["lon"])[0] for l in locaties) + rb.MARGE_KM,
            min(rb.naar_xy(l["lat"], l["lon"])[1] for l in locaties) - rb.MARGE_KM,
            max(rb.naar_xy(l["lat"], l["lon"])[1] for l in locaties) + rb.MARGE_KM,
        ))
        eis(venster[0] < a_rij < venster[1] and venster[2] < a_kol < venster[3],
            f"Amsterdam (rij {a_rij}, kol {a_kol}) ligt in het venster {venster}")

    # ── hele keten ──
    uit = HIER / "data" / "radar" / "2026-12-08.ndjson"
    bestond = uit.exists()
    voor = uit.read_text() if bestond else ""
    try:
        r = subprocess.run([sys.executable, str(HIER / "radarbeelden.py"),
                            "--bestand", str(bestand)],
                           capture_output=True, text=True, cwd=HIER,
                           env={"KNMI_OPENDATA_KEY": "niet-gebruikt", "PATH": "/usr/bin:/bin"})
        eis(r.returncode == 0, f"script liep door (afloopcode {r.returncode})")
        regels = [l for l in uit.read_text().split("\n")[len(voor.split("\n")) - 1:] if l.strip()] \
            if bestond else [l for l in uit.read_text().split("\n") if l.strip()]
        eis(len(regels) == 1, f"één regel weggeschreven ({len(regels)})")
        d = json.loads(regels[0])
        eis(d["kmPerCel"] == rb.STAP, f"celgrootte in de regel: {d['kmPerCel']} km")
        eis(d["nietnul"] > 0, f"natte cellen bewaard: {d['nietnul']}")
        waarden = d["cellen"][1::2]
        verwacht = round(BUI_MM * 100)
        eis(max(waarden) == verwacht,
            f"waarde klopt na max-downsamplen: {max(waarden)} (verwacht {verwacht})")
        eis(len(waarden) <= 4,
            f"3x3 bui wordt {len(waarden)} cellen op {rb.STAP} km (max 4)")
        # ongeldige cel zat op (0,0), buiten het venster, maar mag nooit als
        # 655,35 mm opduiken
        eis(max(waarden) < 10000, "ongeldige waarde 65535 is niet meegeschreven")

        # tweede keer: moet ontdubbelen
        r2 = subprocess.run([sys.executable, str(HIER / "radarbeelden.py"),
                             "--bestand", str(bestand)],
                            capture_output=True, text=True, cwd=HIER,
                            env={"KNMI_OPENDATA_KEY": "niet-gebruikt", "PATH": "/usr/bin:/bin"})
        na = len([l for l in uit.read_text().split("\n") if l.strip()])
        eerst = len([l for l in voor.split("\n") if l.strip()]) + 1
        eis(na == eerst, f"tweede keer niets toegevoegd (ontdubbeling): {na} regels")
    finally:
        if bestond:
            uit.write_text(voor)
        elif uit.exists():
            uit.unlink()

print()
if fouten:
    print(f"   {len(fouten)} controle(s) mislukt:")
    for f in fouten:
        print(f"     - {f}")
    sys.exit(1)
print("   Alle controles geslaagd.\n")
