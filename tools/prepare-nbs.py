"""Prepare or verify official ReproLab data in an evaluator's directory."""
import argparse
from concurrent.futures import ThreadPoolExecutor
from html.parser import HTMLParser
import csv
import hashlib
import io
import json
from pathlib import Path
import re
import urllib.request

ROOT = Path(__file__).resolve().parents[1]
INPUTS = ROOT / "sample-data" / "official-inputs.json"
XSECTION = "nbs-2025-12-cross-section.csv"
RING = "nbs-2025-monthly-ring.csv"
CROSS_SHA256 = "0DCBA07CCC429E20A59F86A36DFC6CC7C1DB5F94AB055C7809ECF749466831D8"
RING_SHA256 = "90DD2032D1D6B2A733CAE840BDAEAF1487D06D5DBAB70C18D36A0439AA3F64E8"
HEADER = ("城市", "新建商品住宅指数", "二手住宅指数")


class Tables(HTMLParser):
    def __init__(self):
        super().__init__()
        self.tables = []
        self.heading = []
        self.table = self.row = self.cell = None

    def handle_starttag(self, tag, attributes):
        if tag == "table":
            self.table = []
            self.title = re.sub(r"\s+", "", "".join(self.heading))[-350:]
            self.heading = []
        elif tag == "tr" and self.table is not None:
            self.row = []
        elif tag in ("td", "th") and self.row is not None:
            self.cell = []

    def handle_data(self, data):
        if self.cell is not None:
            self.cell.append(data)
        elif self.table is None:
            self.heading.append(data)

    def handle_endtag(self, tag):
        if tag in ("td", "th") and self.cell is not None:
            self.row.append(re.sub(r"\s+", "", "".join(self.cell)))
            self.cell = None
        elif tag == "tr" and self.row is not None:
            self.table.append(self.row)
            self.row = None
        elif tag == "table" and self.table is not None:
            self.tables.append((self.title, self.table))
            self.table = None


def sha256(payload):
    return hashlib.sha256(payload).hexdigest().upper()


def get_table(rows, annual):
    city = {}
    if len(rows) != 37:
        raise ValueError("Expected 35 NBS city pairs")
    stride = len(rows[0]) // 2
    if stride not in (3, 4) or len(rows[0]) != 2 * stride or (annual and stride != 4):
        raise ValueError("Unexpected NBS paired table width")
    if rows[0][0] != "城市" or rows[0][stride] != "城市":
        raise ValueError("Missing paired city columns")
    col = 3 if annual else 1
    unit = "上年同期=100" if annual else "上月=100"
    kind = "1-12月平均" if annual else "环比"
    if rows[0][col].replace("—", "-").replace("–", "-") != kind or rows[0][col+stride].replace("—", "-").replace("–", "-") != kind:
        raise ValueError("Unexpected NBS indicator")
    if rows[1][col-1] != unit or rows[1][col+stride-2] != unit:
        raise ValueError("Unexpected NBS reference period")
    for row in rows[2:]:
        if len(row) != 2 * stride:
            raise ValueError("Unexpected NBS city row width")
        for start in (0, stride):
            name, value = row[start], row[start+col]
            if not name or name in city or not re.fullmatch(r"\d+\.\d", value):
                raise ValueError("Missing, duplicate, or malformed NBS city")
            city[name] = value
    if len(city) != 70:
        raise ValueError("Expected exactly 70 unique cities")
    return city


def retrieve(row):
    month, url, digest = row
    request = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(request, timeout=35) as response:
        raw = response.read(4_000_001)
    if len(raw) > 4_000_000 or sha256(raw) != digest:
        raise ValueError(f"Official source edition changed for {month}")
    parser = Tables()
    parser.feed(raw.decode("utf-8-sig"))
    tables = []
    for number, kind in [(1,"新建商品住宅销售价格指数"),(2,"二手住宅销售价格指数")]:
        candidates = [rows for title,rows in parser.tables
                      if len(rows)==37 and re.search(rf"表{number}[:：]?(?:2025年\d{{1,2}}月)?70个?大中城市{kind}",title)]
        if not candidates:
            # Some releases use a space or omit the city-count phrase in the caption.
            candidates = [rows for title,rows in parser.tables if len(rows)==37 and
                          re.search(rf"表{number}[:：][^表]{{0,90}}{kind}",title)]
        if len(candidates) != 1:
            raise ValueError(f"Expected identified table {number} for {month}")
        tables.append(candidates[0])
    return month, tables


def combine(tables, annual):
    new, used = [get_table(t,annual) for t in tables]
    if new.keys() != used.keys():
        raise ValueError("NBS table 1 and 2 cover different cities")
    return [(city, new[city], used[city]) for city in sorted(new)]


def encode_table(header, rows):
    out = io.StringIO(newline="")
    w = csv.writer(out, lineterminator="\n")
    w.writerow(header)
    w.writerows(rows)
    return out.getvalue().encode("utf-8")


def build():
    urls = json.loads(INPUTS.read_text(encoding="utf-8"))["sources"]
    assert [r[0] for r in urls] == [f"2025-{m:02d}" for m in range(1,13)]
    with ThreadPoolExecutor(max_workers=5) as workers:
        official = list(workers.map(retrieve, urls))
    cross = combine(official[-1][1],True)
    ring = [(month,*row) for month,tables in official for row in combine(tables,False)]
    identities={(month,city) for month,city,*_ in ring}
    if len(ring)!=840 or len(identities)!=840 or any({c for m,c in identities if m==month}!={v[0] for v in cross} for month,_ in official):
        raise ValueError("NBS monthly windows mismatch")
    return {XSECTION:encode_table(HEADER,cross),RING:encode_table(("日期",*HEADER),ring)}


def validate(directory, generated=None):
    expected = {XSECTION:CROSS_SHA256,RING:RING_SHA256}
    result = {}
    for name,digest in expected.items():
        payload = generated[name] if generated is not None else (directory/name).read_bytes()
        actual = sha256(payload)
        if digest != actual:
            raise ValueError(f"{name}: expected SHA-256 {digest}, obtained {actual}")
        result[name] = {"sha256":actual, "rows":len(payload.splitlines())-1}
    return result


def main():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument("--mode",choices=("online","offline","preloaded"),required=True)
    p.add_argument("--directory",type=Path,required=True)
    p.add_argument("--authorized-preload",action="store_true")
    args=p.parse_args()
    dest=args.directory.resolve()
    if any((parent / ".git").exists() for parent in (dest, *dest.parents)):
        p.error("The NBS input directory must be outside Git worktrees and object stores.")
    if args.mode=="preloaded" and not args.authorized_preload:
        p.error("BLOCKED: the evaluator/organizer must confirm permission to preload official data.")
    try:
        generated=build() if args.mode=="online" else None
        result=validate(dest,generated)
        if generated:
            dest.mkdir(parents=True,exist_ok=True)
            for name,payload in generated.items():
                target=dest/name
                if not target.exists() or target.read_bytes()!=payload:
                    target.write_bytes(payload)
        print(json.dumps({"mode":args.mode,"inputs":result},ensure_ascii=False))
    except (OSError,ValueError) as error:
        p.exit(2,f"BLOCKED: {error}\n")


if __name__=="__main__":
    main()

