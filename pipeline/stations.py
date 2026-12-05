"""Build data/stations.csv (bpuic,name,lat,lon,canton) for every station seen
in data/daily/*.csv.

Coordinates come from the official GTFS feed (archive.opentransportdata.swiss);
cantons from the SBB "Dienststellen" (service points) dataset on data.sbb.ch.
Either source may fail; the script keeps what it already has.
"""
import csv
import glob
import io
import json
import os
import re
import sys
import urllib.request

sys.path.insert(0, os.path.dirname(__file__))
from remotezip import UA, open_remote_zip, urlopen_retry  # noqa: E402

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "data", "stations.csv")
SEEN = os.path.join(ROOT, "data", "stations_seen.csv")
ARCHIVE = "https://archive.opentransportdata.swiss/"
SBB_EXPORT = ("https://data.sbb.ch/api/explore/v2.1/catalog/datasets/"
              "dienststellen-gemass-opentransportdataswiss/exports/json"
              "?select=number,designationofficial,cantonabbreviation,geopos"
              "&where=uiccountrycode%3D85")


def used_bpuics():
    s = set()
    for p in glob.glob(os.path.join(ROOT, "data", "daily", "*.csv")):
        with open(p, newline="") as fh:
            for r in csv.DictReader(fh):
                s.add(r["bpuic"])
    return s


def load_existing():
    if not os.path.exists(OUT):
        return {}
    with open(OUT, newline="") as fh:
        return {r["bpuic"]: r for r in csv.DictReader(fh)}


def gtfs_coords():
    with urlopen_retry(urllib.request.Request(ARCHIVE + "timetable_gtfs.php", headers=UA)) as r:
        html = r.read().decode("utf-8", "replace")
    zips = sorted(set(re.findall(
        r'href="(timetable_gtfs/timetable-\d{4}-gtfs2020/GTFS_FP\d{4}_\d{8}\.zip)"', html)),
        key=lambda p: p[-12:-4])
    coords = {}
    # oldest relevant first, newest last so the newest coordinates win;
    # older feeds keep stations that have since closed.
    picks = [z for z in zips if z[-12:-8] >= "2025"]
    picks = picks[:1] + picks[-1:] if len(picks) > 1 else picks
    for path in picks:
        print("GTFS", path, flush=True)
        z = open_remote_zip(ARCHIVE + path, 1 << 20)
        text = io.TextIOWrapper(io.BytesIO(z.read("stops.txt")), encoding="utf-8-sig")
        # Station id can appear as "8501500", "Parent8501500" or only as
        # platforms "8501500:0:1". Rank: plain (0) > parent (1) > platform (2).
        best = {}
        for r in csv.DictReader(text):
            sid = r["stop_id"]
            if sid.startswith("Parent"):
                sid, rank = sid[6:], 1
            elif ":" in sid:
                sid, rank = sid.split(":", 1)[0], 2
            else:
                rank = 0
            if not sid.startswith("85") or not sid.isdigit():
                continue
            if sid not in best or rank < best[sid]:
                try:
                    lat, lon = float(r["stop_lat"]), float(r["stop_lon"])
                except (TypeError, ValueError):
                    continue  # one bad row must not lose every coordinate
                best[sid] = rank
                coords[sid] = (r["stop_name"], round(lat, 5), round(lon, 5))
    return coords


def sbb_cantons():
    req = urllib.request.Request(SBB_EXPORT, headers=UA)
    with urlopen_retry(req, timeout=300) as r:
        rows = json.load(r)
    out = {}
    for r in rows:
        num = r.get("number")
        if num is None:
            continue
        uic = str(int(num))
        geo = r.get("geopos") or {}
        out[uic] = (r.get("designationofficial"), r.get("cantonabbreviation") or "",
                    geo.get("lat"), geo.get("lon"))
    return out


def main():
    stations = load_existing()
    need = used_bpuics() | set(stations)
    names = {}
    if os.path.exists(SEEN):
        with open(SEEN, newline="") as fh:
            names = {r["bpuic"]: r["name"] for r in csv.DictReader(fh)}

    try:
        coords = gtfs_coords()
    except Exception as e:  # noqa: BLE001
        print("GTFS failed:", e, file=sys.stderr)
        coords = {}
    try:
        cantons = sbb_cantons()
    except Exception as e:  # noqa: BLE001
        print("data.sbb.ch failed (cantons unchanged):", e, file=sys.stderr)
        cantons = {}

    for uic in need:
        s = stations.get(uic) or {"bpuic": uic, "name": "", "lat": "", "lon": "", "canton": ""}
        if uic in coords:
            s["name"], s["lat"], s["lon"] = coords[uic]
        if uic in cantons:
            n, c, la, lo = cantons[uic]
            s["canton"] = c or s["canton"]
            s["name"] = s["name"] or n or ""
            if not s["lat"] and la is not None:
                s["lat"], s["lon"] = round(la, 5), round(lo, 5)
        s["name"] = s["name"] or names.get(uic, "")
        stations[uic] = s

    with open(OUT, "w", newline="") as fh:
        w = csv.DictWriter(fh, fieldnames=["bpuic", "name", "lat", "lon", "canton"])
        w.writeheader()
        for uic in sorted(stations):
            w.writerow(stations[uic])
    miss_xy = sum(1 for s in stations.values() if not s["lat"])
    miss_c = sum(1 for s in stations.values() if not s["canton"])
    print(f"{len(stations)} stations, {miss_xy} without coords, {miss_c} without canton")
    # Both sources failing would publish an empty map: fail the build instead.
    if not stations or miss_xy > 0.2 * len(stations):
        sys.exit(f"too many stations without coordinates ({miss_xy}/{len(stations)})")


if __name__ == "__main__":
    main()
