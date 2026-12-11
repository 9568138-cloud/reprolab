
"""Rebuild the licensed Stage 5 samples from their pinned releases."""
import csv
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from datetime import date, timedelta
from decimal import Decimal
import hashlib
import http.client
import io
import json
from pathlib import Path
import urllib.request
import xml.etree.ElementTree as ET
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parents[1]
SOURCES = {
    "bitre": ("https://data.gov.au/data/dataset/c5029f2a-39b3-4aef-8ae1-73e7962f6170/resource/c8c5774c-bfbc-498b-83b6-154a6545b1ca/download/dom_totals_web.csv",
              "DBC9912695DA0C3C9768B8D26C482D14493088CD0C8425A695A91DCF8EA9EFE9"),
    "beijing": ("https://archive.ics.uci.edu/static/public/501/beijing+multi+site+air+quality+data.zip",
                "B04DA438B2F331AC0FFD45AEBDFEC0D20D2367FEB5F6948C4B1F7CE1191E33C4"),
    "ccpp": ("https://archive.ics.uci.edu/static/public/294/combined+cycle+power+plant.zip",
             "CC7B2A4977C0A44E8221C91D9A7E5746B3C68186CFF7E5C61C70AF6432B98C7A"),
}
IRIS_SHA256 = "27AE50B33722DA23F76475E7FD89B5E0282574D3CCE570F1AE2D8773D596278B"


def digest(data):
    return hashlib.sha256(data).hexdigest().upper()


def fetch(source):
    url, expected = source
    request = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0", "Accept-Encoding": "identity"})
    for attempt in range(3):
        try:
            with urllib.request.urlopen(request, timeout=45) as response:
                data = bytearray()
                for chunk in iter(lambda: response.read(128_000), b""):
                    data.extend(chunk)
                    if len(data) > 30_000_000:
                        raise ValueError(f"Official response exceeded limit: {url}")
            if digest(data) == expected:
                return bytes(data)
            error = ValueError(f"Pinned SHA-256 differs: {url}; observed {digest(data)}")
        except (http.client.HTTPException, OSError) as failure:
            error = failure
    raise ValueError(f"Could not verify the complete source: {url}: {error}")


def output_csv(header, rows):
    out = io.StringIO(newline="")
    writer = csv.writer(out, lineterminator="\n")
    writer.writerow(header)
    writer.writerows(rows)
    return out.getvalue().encode("utf-8")


def bitre(raw):
    selected = {}
    for row in csv.DictReader(io.StringIO(raw.decode("utf-8-sig"))):
        year, month = int(row["Year"]), int(row["Month_num"])
        if not 2001 <= year <= 2012:
            continue
        value = int(row["Passenger_Trips"])
        if (year, month) in selected or value < 0:
            raise ValueError("Unexpected duplicate or negative BITRE month")
        selected[year, month] = value
    months = [(year, month) for year in range(2001, 2013) for month in range(1, 13)]
    if set(selected) != set(months):
        raise ValueError("BITRE window is incomplete")
    return output_csv(("month", "passengers"), [(f"{y}-{m:02d}", selected[y, m]) for y, m in months])


def beijing(raw):
    with ZipFile(io.BytesIO(raw)) as outer:
        nested, = [name for name in outer.namelist() if name.endswith(".zip")]
        with ZipFile(io.BytesIO(outer.read(nested))) as inner:
            station, = [name for name in inner.namelist() if "/PRSA_Data_Aotizhongxin_" in "/" + name and name.endswith(".csv")]
            text = inner.read(station).decode("utf-8-sig")
    start, end = date(2014, 5, 1), date(2014, 9, 30)
    observed = set()
    groups = defaultdict(lambda: defaultdict(list))
    cols = ("O3", "TEMP", "WSPM")
    for row in csv.DictReader(io.StringIO(text)):
        day = date(int(row["year"]), int(row["month"]), int(row["day"]))
        if not start <= day <= end:
            continue
        hour = int(row["hour"])
        if row["station"] != "Aotizhongxin" or not 0 <= hour < 24 or (day, hour) in observed:
            raise ValueError("Invalid Beijing station/hour key")
        observed.add((day, hour))
        for column in cols:
            if row[column] != "NA":
                groups[day][column].append(Decimal(row[column]))
    dates = [start + timedelta(days=i) for i in range((end-start).days+1)]
    if len(observed) != len(dates)*24:
        raise ValueError("Expected 24 source rows for every selected day")
    def average(data):
        return f"{sum(data)/len(data):.6f}" if len(data) >= 18 else ""
    rows = [(day.isoformat(), *(average(groups[day][c]) for c in cols)) for day in dates]
    return output_csv(("date", "o3_ug_m3", "temperature_c", "wind_speed_m_s"), rows)


def ccpp(raw):
    ns = {"s": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"}
    with ZipFile(io.BytesIO(raw)) as outer:
        file, = [name for name in outer.namelist() if name.endswith("/Folds5x2_pp.xlsx")]
        with ZipFile(io.BytesIO(outer.read(file))) as workbook:
            root = ET.fromstring(workbook.read("xl/worksheets/sheet1.xml"))
            strings = ["".join(si.itertext()) for si in ET.fromstring(workbook.read("xl/sharedStrings.xml"))]
    rows = []
    for row in root.findall("s:sheetData/s:row", ns)[:273]:
        cells = {}
        for cell in row.findall("s:c", ns):
            column = cell.attrib["r"].rstrip("0123456789")
            if column in ("A", "B"):
                value = cell.findtext("s:v", namespaces=ns)
                cells[column] = strings[int(value)] if cell.get("t") == "s" else value
        rows.append((cells["A"], cells["B"]))
    if rows[0] != ("AT", "V") or len(rows) != 273 or len(set(rows[1:])) != 272:
        raise ValueError("Unexpected CCPP source header or row count")
    for row in rows[1:]:
        if not all(Decimal(value).is_finite() for value in row):
            raise ValueError("Unexpected non-finite value")
    return output_csv(rows[0], rows[1:])


def synthetic():
    return output_csv(
        ("row", "temperature_index", "o3_index", "solar_index"),
        [(i + 1, 60 + i % 31, "" if i < 148 and i % 4 == 0 else 12 + (i * 7) % 53,
          "" if i < 147 and i % 21 == 0 else 80 + (i * 13) % 120) for i in range(153)],
    )


def main():
    with ThreadPoolExecutor(max_workers=3) as workers:
        source_data = dict(zip(SOURCES, workers.map(fetch, SOURCES.values())))
    iris_path = "sample-data/iris.csv"
    iris = (ROOT/iris_path).read_bytes()
    if digest(iris) != IRIS_SHA256:
        raise ValueError("Iris bytes differ from the approved UCI corrected fingerprint")
    records = [
        ("sample-data/bitre-domestic-2001-2012.csv", bitre(source_data["bitre"]), 144, "real", "CC BY 3.0 Australia", "bitre"),
        ("sample-data/beijing-aotizhongxin-daily-2014.csv", beijing(source_data["beijing"]), 153, "real", "CC BY 4.0", "beijing"),
        ("sample-data/ccpp-at-v-272.csv", ccpp(source_data["ccpp"]), 272, "real", "CC BY 4.0", "ccpp"),
        ("tests/fixtures/synthetic-missing-153.csv", synthetic(), 153, "synthetic", "MIT (ReproLab fixture)", None),
        (iris_path, iris, 150, "real", "CC BY 4.0", None),
    ]
    manifest = {}
    for path, payload, rows, kind, license_id, source in records:
        if path != iris_path:
            dest = ROOT/path
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_bytes(payload)
        manifest[path] = {"sha256": digest(payload), "bytes": len(payload), "rows": rows, "kind": kind, "license": license_id}
        if source:
            manifest[path].update({"source": SOURCES[source][0], "sourceSHA256": SOURCES[source][1]})
        elif path == iris_path:
            manifest[path]["source"] = "https://archive.ics.uci.edu/dataset/53/iris"
    path = ROOT/"sample-data/input-manifest.json"
    path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2)+"\n", encoding="utf-8", newline="\n")
    print(json.dumps(manifest, ensure_ascii=False))


if __name__ == "__main__":
    main()
