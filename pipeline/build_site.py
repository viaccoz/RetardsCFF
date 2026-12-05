"""Turn data/daily/*.csv + data/stations.csv into compact JSON for the site
(docs/data/). Metrics arrays are always
    [planned, canc, arr_n, late3, late6, late15, delay_s, stops_ic, stops_ir, h0..h14]
Also writes docs/data/lines/index.json for the line tracker.
"""
import csv
import glob
import json
import os
import sys
from collections import defaultdict

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "docs", "data")
FIELDS = ("planned", "canc", "arr_n", "late3", "late6", "late15", "delay_s",
          "stops_ic", "stops_ir") + tuple(f"h{i}" for i in range(15))  # h* = delay histogram
K = len(FIELDS)


def add(a, b):
    for i in range(K):
        a[i] += b[i]


def main():
    os.makedirs(OUT, exist_ok=True)
    stations = {}
    with open(os.path.join(ROOT, "data", "stations.csv"), newline="") as fh:
        for r in csv.DictReader(fh):
            stations[r["bpuic"]] = r

    by_month = defaultdict(lambda: defaultdict(lambda: [0] * K))   # uic -> month -> m
    by_day_canton = defaultdict(lambda: defaultdict(lambda: [0] * K))  # canton -> day -> m
    days, months = set(), set()
    for p in sorted(glob.glob(os.path.join(ROOT, "data", "daily", "*.csv"))):
        with open(p, newline="") as fh:
            for r in csv.DictReader(fh):
                m = [int(r.get(k) or 0) for k in FIELDS]
                d, uic = r["date"], r["bpuic"]
                days.add(d)
                months.add(d[:7])
                add(by_month[uic][d[:7]], m)
                canton = stations.get(uic, {}).get("canton") or "?"
                add(by_day_canton["CH"][d], m)
                add(by_day_canton[canton][d], m)

    months = sorted(months)
    days = sorted(days)
    if not days:
        sys.exit("no data in data/daily/: nothing to publish")
    st_list, st_series = [], []
    for uic in sorted(by_month):
        s = stations.get(uic)
        if not s or not s["lat"]:
            continue
        total = [0] * K
        for v in by_month[uic].values():
            add(total, v)
        if total[0] < 30 * len(months) * 0.1:  # drop marginal points
            continue
        st_list.append([uic, s["name"], float(s["lat"]), float(s["lon"]), s["canton"]])
        st_series.append([by_month[uic].get(mo) or 0 for mo in months])

    with open(os.path.join(OUT, "stations.json"), "w") as fh:
        json.dump({"months": months, "stations": st_list, "series": st_series},
                  fh, separators=(",", ":"))
    regions = {c: [v.get(d) or 0 for d in days] for c, v in by_day_canton.items()}
    with open(os.path.join(OUT, "regions.json"), "w") as fh:
        json.dump({"days": days, "regions": regions}, fh, separators=(",", ":"))
    with open(os.path.join(OUT, "meta.json"), "w") as fh:
        json.dump({"first": days[0] if days else None, "last": days[-1] if days else None,
                   "stations": len(st_list)}, fh)
    print(f"{len(st_list)} stations, {len(months)} months, {len(days)} days")
    build_lines_index(stations)


def merge_stop_orders(seqs):
    """Union of the stop sequences of a line, in route order.

    Starts from the longest sequence; every other one is flipped if it runs in
    the opposite direction, then its unknown stops are inserted after the
    preceding known stop."""
    seqs = [s for s in seqs if s]
    if not seqs:
        return []
    order = list(max(seqs, key=len))
    for seq in sorted(seqs, key=len, reverse=True):
        pos = [order.index(u) for u in seq if u in order]
        if len(pos) >= 2 and pos[0] > pos[-1]:
            seq = seq[::-1]
        prev = -1
        for u in seq:
            if u in order:
                prev = order.index(u)
            else:
                order.insert(prev + 1, u)
                prev += 1
    return order


def build_lines_index(stations):
    """docs/data/lines/index.json: {lines: {key: {months, stops}}, names: {uic: name}}"""
    base = os.path.join(OUT, "lines")
    lines, used = {}, set()
    for mdir in sorted(glob.glob(os.path.join(base, "????-??"))):
        month = os.path.basename(mdir)
        for p in sorted(glob.glob(os.path.join(mdir, "*.json"))):
            key = os.path.basename(p)[:-5]
            with open(p) as fh:
                v = json.load(fh)["v"]
            L = lines.setdefault(key, {"months": [], "stops": []})
            L["months"].append(month)
            L["stops"] = merge_stop_orders([L["stops"]] + [[x[0] for x in s] for _, s in v])
            for _, s in v:
                used.update(x[0] for x in s)
    names = {u: (stations.get(u) or {}).get("name") or u for u in sorted(used)}
    with open(os.path.join(base, "index.json"), "w") as fh:
        json.dump({"lines": lines, "names": names}, fh, separators=(",", ":"))
    print(f"{len(lines)} lines indexed")


if __name__ == "__main__":
    main()
