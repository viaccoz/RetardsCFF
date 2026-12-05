"""Aggregate Swiss "Ist-Daten" (actual operating data) for rail traffic.

Usage:
    python pipeline/ingest.py 2025-01 [2025-02 ...] [--force]
    python pipeline/ingest.py --latest          # archived months not yet (fully) ingested
    python pipeline/ingest.py --latest --jobs 4 # same, 4 months in parallel
    python pipeline/ingest.py --local FILE.csv  # one daily file already on disk
    python pipeline/ingest.py --days 2026-11-23:2026-11-29   # only these days

Outputs
1. data/daily/YYYY-MM.csv — per station and day:
     date,bpuic,planned,canc,arr_n,late3,late6,late15,delay_s,stops_ic,stops_ir,h0..h14
   planned      stop events scheduled at the station (train stops, not pass-throughs)
   canc         of which cancelled (FAELLT_AUS_TF)
   arr_n        arrivals with a measured (REAL) time
   late3/6/15   of which >= 3 / 6 / 15 minutes late
   delay_s      sum of positive arrival delays in seconds (over arr_n)
   stops_ic     planned stops by long-distance trains (IC, EC, ICE, TGV, RJX, EN, NJ)
   stops_ir     planned stops by InterRegio trains (IR, IRE)
   h0..h14      histogram of measured arrival delays (for medians), bin edges in
                seconds: HIST_EDGES below; h0 = < -60 s, h14 = >= 1800 s
2. docs/data/lines/YYYY-MM/<line>.json — every train (S-Bahn excluded), per day:
     {"v": [[train_no, [[uic, "HH:MM" arr, "HH:MM" dep], ...]], ...],   # variants
      "d": {"YYYY-MM-DD": [[variant_index, [delay, ...]], ...]}}
   delay per stop in whole minutes: a number = arrival delay (departure delay at
   the first stop), [arr, dep] when the departure delay differs (dwell, waiting
   for a connection), null = no measurement, "x" = stop cancelled.
3. data/stations_seen.csv (bpuic,name) — fallback names; months running in
   parallel may occasionally overwrite each other's additions (harmless:
   stations.py takes names from the GTFS first).
Per-day checkpoints live in .cache/ so an interrupted run resumes where it stopped.
"""
import argparse
import bisect
import calendar
import csv
import datetime as dt
import io
import json
import os
import re
import sys
import urllib.request

sys.path.insert(0, os.path.dirname(__file__))
from remotezip import UA, open_member_via_funzip, open_remote_zip, urlopen_retry  # noqa: E402

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DAILY = os.path.join(ROOT, "data", "daily")
LINES = os.path.join(ROOT, "docs", "data", "lines")
SEEN = os.path.join(ROOT, "data", "stations_seen.csv")
CACHE = os.path.join(ROOT, ".cache")
ARCHIVE = "https://archive.opentransportdata.swiss/"
HIST_EDGES = [-60, 0, 30, 60, 90, 120, 180, 240, 300, 360, 480, 600, 900, 1800]
FIELDS = ["date", "bpuic", "planned", "canc", "arr_n", "late3", "late6", "late15",
          "delay_s", "stops_ic", "stops_ir"] + [f"h{i}" for i in range(len(HIST_EDGES) + 1)]
NSTAT = len(FIELDS) - 2
CAT_IC = {"IC", "EC", "ICE", "TGV", "RJX", "RJ", "EN", "NJ", "ICN"}
CAT_IR = {"IR", "IRE"}
CAT_NO_TRIPS = {"S", "SN"}  # too many trips; stations still count them

_ord_cache = {}


def _day_ord(d):  # "dd.mm.yyyy" -> ordinal
    o = _ord_cache.get(d)
    if o is None:
        o = dt.date(int(d[6:10]), int(d[3:5]), int(d[0:2])).toordinal()
        _ord_cache[d] = o
    return o


def _secs(ts):  # "dd.mm.yyyy HH:MM[:SS]" -> seconds
    s = _day_ord(ts[:10]) * 86400 + int(ts[11:13]) * 3600 + int(ts[14:16]) * 60
    if len(ts) >= 19:
        s += int(ts[17:19])
    return s


def line_key(text, cat, operator):
    """IC1, IR15, RE33 ... ; generic labels ('R', 'EC') get the operator appended."""
    text = text.strip() or cat
    key = text if any(c.isdigit() for c in text) else f"{text}_{operator}"
    return re.sub(r"[^A-Za-z0-9_-]", "", key) or "unknown"


def aggregate_lines(lines, stats, names, trips):
    """lines: iterator of decoded text lines (first = header)."""
    header = next(lines).rstrip("\r\n").lstrip("﻿").split(";")
    ix = {h: i for i, h in enumerate(header)}
    i_day, i_prod, i_canc = ix["BETRIEBSTAG"], ix["PRODUKT_ID"], ix["FAELLT_AUS_TF"]
    i_uic, i_name = ix["BPUIC"], ix["HALTESTELLEN_NAME"]
    i_an, i_anp, i_ans = ix["ANKUNFTSZEIT"], ix["AN_PROGNOSE"], ix["AN_PROGNOSE_STATUS"]
    i_ab, i_abp, i_abs = ix["ABFAHRTSZEIT"], ix["AB_PROGNOSE"], ix["AB_PROGNOSE_STATUS"]
    i_thru, i_trip = ix["DURCHFAHRT_TF"], ix["FAHRT_BEZEICHNER"]
    i_cat, i_ltxt, i_lid, i_op = (ix["VERKEHRSMITTEL_TEXT"], ix["LINIEN_TEXT"],
                                  ix["LINIEN_ID"], ix["BETREIBER_ABK"])
    n = len(header)
    for line in lines:
        f = line.rstrip("\r\n").split(";")
        if len(f) != n:
            if len(f) < n:
                continue
            f = next(csv.reader([line], delimiter=";"))
            if len(f) != n:
                continue
        if f[i_prod] != "Zug" or f[i_thru] == "true":
            continue
        uic = f[i_uic]
        if not uic.startswith("85"):  # Swiss stations only
            continue
        an, ab = f[i_an], f[i_ab]
        if not an and not ab:
            continue
        d = f[i_day]
        day = d[6:10] + "-" + d[3:5] + "-" + d[0:2]
        st = stats.get((day, uic))
        if st is None:
            st = stats[(day, uic)] = [0] * NSTAT
            if uic not in names:
                names[uic] = f[i_name]
        cat = f[i_cat]
        st[0] += 1
        if cat in CAT_IC:
            st[7] += 1
        elif cat in CAT_IR:
            st[8] += 1
        cancelled = f[i_canc] == "true"

        delay = None  # arrival delay (seconds), measured only
        if not cancelled and an and f[i_anp] and f[i_ans] == "REAL":
            try:
                delay = _secs(f[i_anp]) - _secs(an)
            except (ValueError, IndexError):
                delay = None
            if delay is not None and not -3600 < delay < 6 * 3600:
                delay = None
        if cancelled:
            st[1] += 1
        elif delay is not None:
            st[2] += 1
            if delay >= 180:
                st[3] += 1
                if delay >= 360:
                    st[4] += 1
                    if delay >= 900:
                        st[5] += 1
            if delay > 0:
                st[6] += delay
            st[9 + bisect.bisect_right(HIST_EDGES, delay)] += 1

        if trips is None or cat in CAT_NO_TRIPS:
            continue
        dep_delay = None  # measured departure delay (seconds), needed for connections
        if not cancelled and ab and f[i_abp] and f[i_abs] == "REAL":
            try:
                dep_delay = _secs(f[i_abp]) - _secs(ab)
            except (ValueError, IndexError):
                dep_delay = None
            if dep_delay is not None and not -3600 < dep_delay < 6 * 3600:
                dep_delay = None
        t = trips.get(f[i_trip])
        if t is None:
            t = trips[f[i_trip]] = [day, line_key(f[i_ltxt], cat, f[i_op]), f[i_lid], []]
        try:
            order = _secs(an or ab)
        except (ValueError, IndexError):
            continue
        t[3].append((order, uic, an[11:16], ab[11:16],
                     "x" if cancelled else stop_value(an, ab, delay, dep_delay)))


def stop_value(an, ab, arr_delay, dep_delay):
    """Compact per-stop delay in minutes: one number when arrival and departure
    delays agree (or only one applies), [arr, dep] when they differ."""
    a = None if arr_delay is None else round(arr_delay / 60)
    d = None if dep_delay is None else round(dep_delay / 60)
    if not an:
        return d  # first stop
    if not ab or d is None or d == a:
        return a  # terminus, or no extra information
    return [a, d]


# ---------------------------------------------------------------- checkpoints

def _cache_path(kind, day):
    return os.path.join(CACHE, kind, f"{day}.{'csv' if kind == 'days' else 'json'}")


def save_day(day, stats, trips):
    os.makedirs(os.path.join(CACHE, "days"), exist_ok=True)
    os.makedirs(os.path.join(CACHE, "trips"), exist_ok=True)
    # trips first: the stats file marks the day as done
    by_line = {}
    for t_day, key, num, stops in trips.values():
        if t_day != day or not stops:
            continue
        stops.sort(key=lambda s: s[0])
        by_line.setdefault(key, []).append(
            [num, [[s[1], s[2], s[3]] for s in stops], [s[4] for s in stops]])
    p = _cache_path("trips", day)
    with open(p + ".tmp", "w") as fh:
        json.dump(by_line, fh, separators=(",", ":"))
    os.replace(p + ".tmp", p)
    p = _cache_path("days", day)
    with open(p + ".tmp", "w", newline="") as fh:
        w = csv.writer(fh)
        w.writerow(FIELDS)
        for (d, uic), st in sorted(stats.items()):
            if d == day:
                w.writerow([d, uic, *st])
    os.replace(p + ".tmp", p)


def cached_days(month):
    d = os.path.join(CACHE, "days")
    if not os.path.isdir(d):
        return []
    return sorted(fn[:10] for fn in os.listdir(d) if fn.startswith(month) and fn.endswith(".csv"))


def write_month(month):
    """Rebuild data/daily/MONTH.csv and docs/data/lines/MONTH/ from checkpoints."""
    days = cached_days(month)
    os.makedirs(DAILY, exist_ok=True)
    path = os.path.join(DAILY, f"{month}.csv")
    with open(path + ".tmp", "w", newline="") as out:
        w = csv.writer(out)
        w.writerow(FIELDS)
        for day in days:
            with open(_cache_path("days", day), newline="") as fh:
                r = csv.reader(fh)
                next(r)
                w.writerows(r)
    os.replace(path + ".tmp", path)

    lines = {}  # key -> {"v": [...], "vi": {variant: idx}, "d": {...}}
    for day in days:
        p = _cache_path("trips", day)
        if not os.path.exists(p):
            continue
        with open(p) as fh:
            for key, tl in json.load(fh).items():
                L = lines.setdefault(key, {"v": [], "vi": {}, "d": {}})
                for num, stops, delays in tl:
                    vk = json.dumps([num, stops])
                    vi = L["vi"].get(vk)
                    if vi is None:
                        vi = L["vi"][vk] = len(L["v"])
                        L["v"].append([num, stops])
                    L["d"].setdefault(day, []).append([vi, delays])
    mdir = os.path.join(LINES, month)
    os.makedirs(mdir, exist_ok=True)
    for fn in os.listdir(mdir):
        os.remove(os.path.join(mdir, fn))
    for key, L in lines.items():
        with open(os.path.join(mdir, f"{key}.json"), "w") as fh:
            json.dump({"v": L["v"], "d": L["d"]}, fh, separators=(",", ":"))
    return path


def merge_names(names):
    existing = {}
    if os.path.exists(SEEN):
        with open(SEEN, newline="") as fh:
            existing = {r["bpuic"]: r["name"] for r in csv.DictReader(fh)}
    new = {k: v for k, v in names.items() if k not in existing}
    if new or not os.path.exists(SEEN):
        existing.update(new)
        os.makedirs(os.path.dirname(SEEN), exist_ok=True)
        tmp = f"{SEEN}.{os.getpid()}.tmp"  # per process: months may run in parallel
        with open(tmp, "w", newline="") as fh:
            w = csv.writer(fh)
            w.writerow(["bpuic", "name"])
            for k in sorted(existing):
                w.writerow([k, existing[k]])
        os.replace(tmp, SEEN)


# ---------------------------------------------------------------- archive

def archive_index():
    req = urllib.request.Request(ARCHIVE + "istdaten.php", headers=UA)
    with urlopen_retry(req) as r:
        html = r.read().decode("utf-8", "replace")
    files = re.findall(r'href="(istdaten/\d{4}/ist-daten-(v2-)?(\d{4}-\d{2})\.zip)"', html)
    v1, v2 = {}, {}
    for path, isv2, month in files:
        (v2 if isv2 else v1)[month] = ARCHIVE + path
    # Prefer v1 (complete months back to 2025); early v2 months (2025-07) are partial.
    return {m: v1.get(m) or v2[m] for m in set(v1) | set(v2)}


def process_text(text):
    stats, names, trips = {}, {}, {}
    aggregate_lines(iter(text), stats, names, trips)
    return stats, names, trips


def ingest_month(month, url, force=False, redo_days=False, only_days=None):
    out = os.path.join(DAILY, f"{month}.csv")
    if os.path.exists(out) and not force:
        print(f"{month}: already ingested, skip", flush=True)
        return
    print(f"{month}: {url}", flush=True)
    z = open_remote_zip(url)
    done = set(cached_days(month))
    for info in sorted((i for i in z.infolist() if i.filename.lower().endswith(".csv")),
                       key=lambda i: i.filename):
        name = info.filename
        day = name[:10]  # files are named YYYY-MM-DD_IstDaten.csv
        if only_days is not None and day not in only_days:
            continue
        if day in done and not redo_days:
            continue
        # 8 = deflate, 0 = stored; others (Deflate64 = 9) go through funzip
        raw = z.open(name) if info.compress_type in (0, 8) else open_member_via_funzip(url, info)
        with raw:
            stats, names, trips = process_text(
                io.TextIOWrapper(raw, encoding="utf-8", errors="replace", newline=""))
        save_day(day, stats, trips)
        merge_names(names)
        print(f"  {name}  ({len(stats)} stations, {len(trips)} trips)", flush=True)
    write_month(month)
    print(f"{month}: done", flush=True)


def month_complete(month):
    y, mo = int(month[:4]), int(month[5:])
    with open(os.path.join(DAILY, f"{month}.csv"), newline="") as fh:
        days = {r["date"] for r in csv.DictReader(fh)}
    return len(days) >= calendar.monthrange(y, mo)[1]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("months", nargs="*")
    ap.add_argument("--force", action="store_true", help="re-read days already cached")
    ap.add_argument("--latest", action="store_true")
    ap.add_argument("--since", default="2025-01")
    ap.add_argument("--local")
    ap.add_argument("--jobs", type=int, default=1, help="months processed in parallel")
    ap.add_argument("--days", help="FROM:TO (YYYY-MM-DD), inclusive; ingests only these days")
    a = ap.parse_args()

    if a.days:
        lo, _, hi = a.days.partition(":")
        d0, d1 = dt.date.fromisoformat(lo), dt.date.fromisoformat(hi or lo)
        wanted = {(d0 + dt.timedelta(n)).isoformat() for n in range((d1 - d0).days + 1)}
        idx = archive_index()
        for m in sorted({d[:7] for d in wanted}):
            if m not in idx:
                print(f"{m}: not in archive", file=sys.stderr)
                continue
            ingest_month(m, idx[m], force=True, redo_days=a.force, only_days=wanted)
        return

    if a.local:
        with open(a.local, encoding="utf-8", errors="replace", newline="") as fh:
            stats, names, trips = process_text(fh)
        for day in sorted({d for d, _ in stats}):
            save_day(day, stats, trips)
            write_month(day[:7])  # possibly a partial month
            print(f"{day}: {sum(1 for k in stats if k[0] == day)} stations, "
                  f"{sum(1 for t in trips.values() if t[0] == day)} trips")
        merge_names(names)
        return

    idx = archive_index()
    months = a.months
    force = set(months)  # explicitly named months are always rebuilt
    if a.latest:
        months = []
        for m in sorted(idx):
            if m < a.since:
                continue
            if not os.path.exists(os.path.join(DAILY, f"{m}.csv")):
                months.append(m)
            elif not month_complete(m):  # archive may have been partial last time
                months.append(m)
                force.add(m)
        if not months:
            print("Nothing new to ingest.")
    jobs = [(m, idx[m], m in force, a.force) for m in months if m in idx]
    for m in months:
        if m not in idx:
            print(f"{m}: not in archive", file=sys.stderr)
    if a.jobs > 1 and len(jobs) > 1:
        from concurrent.futures import ProcessPoolExecutor
        with ProcessPoolExecutor(a.jobs) as ex:
            failed = [m for (m, *_), f in zip(jobs, [ex.submit(_ingest_job, j) for j in jobs])
                      if f.result() is not None]
    else:
        failed = [j[0] for j in jobs if _ingest_job(j) is not None]
    if failed:
        # finished days stay cached: a rerun resumes where it stopped
        sys.exit(f"failed months: {' '.join(failed)}")


def _ingest_job(job):
    """Run one month; return None on success, the error text otherwise."""
    m, url, force, redo = job
    try:
        ingest_month(m, url, force, redo_days=redo)
    except Exception as e:  # noqa: BLE001 — keep the other months going
        print(f"{m}: FAILED {e!r}", file=sys.stderr, flush=True)
        return repr(e)


if __name__ == "__main__":
    main()
