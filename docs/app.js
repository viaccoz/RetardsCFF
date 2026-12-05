// Metric arrays: [planned, canc, arr_n, late3, late6, late15, delay_s, stops_ic, stops_ir, h0..h14]
// h0..h14 = histogram of arrival delays, bin edges in seconds (see pipeline/ingest.py)
const NK = 24, H0 = 9;
const HIST_EDGES = [-60, 0, 30, 60, 90, 120, 180, 240, 300, 360, 480, 600, 900, 1800];
// Median arrival delay (minutes), linear interpolation inside the histogram bin.
function medianDelay(m) {
  const n = m[2];
  if (!n) return null;
  let cum = 0;
  for (let b = 0; b <= HIST_EDGES.length; b++) {
    const c = m[H0 + b] || 0;
    if (cum + c >= n / 2 && c > 0) {
      const lo = b === 0 ? -120 : HIST_EDGES[b - 1];
      const hi = b === HIST_EDGES.length ? 3600 : HIST_EDGES[b];
      return (lo + (hi - lo) * (n / 2 - cum) / c) / 60;
    }
    cum += c;
  }
  return null;
}
const zeros = () => new Array(NK).fill(0);
// Station and line names go into innerHTML: escape them.
const esc = v => String(v).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const CANTONS = {
  AG: "Argovie", AI: "Appenzell RI", AR: "Appenzell RE", BE: "Berne", BL: "Bâle-Campagne",
  BS: "Bâle-Ville", FR: "Fribourg", GE: "Genève", GL: "Glaris", GR: "Grisons", JU: "Jura",
  LU: "Lucerne", NE: "Neuchâtel", NW: "Nidwald", OW: "Obwald", SG: "Saint-Gall",
  SH: "Schaffhouse", SO: "Soleure", SZ: "Schwytz", TG: "Thurgovie", TI: "Tessin", UR: "Uri",
  VD: "Vaud", VS: "Valais", ZG: "Zoug", ZH: "Zurich", CH: "Suisse",
};
const METRICS = {
  late3: { label: "≥ 3 min", f: m => m[2] ? m[3] / m[2] : null, fmt: pct },
  late6: { label: "≥ 6 min", f: m => m[2] ? m[4] / m[2] : null, fmt: pct },
  late15: { label: "≥ 15 min", f: m => m[2] ? m[5] / m[2] : null, fmt: pct },
  avg: { label: "retard moyen", f: m => m[2] ? m[6] / m[2] / 60 : null, fmt: fmtMin },
  med: { label: "retard médian", f: medianDelay, fmt: fmtMin },
  canc: { label: "supprimés", f: m => m[0] ? m[1] / m[0] : null, fmt: pct },
};
function fmtMin(v) { return (Math.abs(v) < 0.05 ? 0 : v).toFixed(1) + " min"; }
function pct(v) { return (v * 100).toFixed(v < 0.1 ? 1 : 0) + " %"; }
const MONTHS_FR = ["janv.", "févr.", "mars", "avr.", "mai", "juin", "juil.", "août", "sept.", "oct.", "nov.", "déc."];
const monthLabel = m => MONTHS_FR[+m.slice(5) - 1] + " " + m.slice(0, 4);
const fmtDate = d => `${+d.slice(8)}.${d.slice(5, 7)}.${d.slice(0, 4)}`;

const state = { metric: "late3", size: "all", from: 0, to: 0, canton: null, station: null };
// The map rewrites location.hash on its first render; the trip tracker loads later
// and must read the parameters of the link as it was opened.
const INITIAL_HASH = location.hash;
const START_MONTH = "2025-01"; // default start of the period (data begins 1.1.2025)
let S, R, map, layer, lineLayer, chart;

// Colour ramp: green -> yellow -> red
const RAMP = ["#1a9850", "#91cf60", "#d9ef8b", "#fee08b", "#fc8d59", "#d73027", "#a50026"];
function rampColor(t) {
  t = Math.max(0, Math.min(1, t)) * (RAMP.length - 1);
  const i = Math.min(Math.floor(t), RAMP.length - 2), f = t - i;
  const a = hex(RAMP[i]), b = hex(RAMP[i + 1]);
  return `rgb(${a.map((x, k) => Math.round(x + (b[k] - x) * f)).join(",")})`;
}
function hex(h) { return [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16)); }

function sumRange(series, a, b) {
  const t = zeros();
  for (let i = a; i <= b; i++) {
    const m = series[i];
    if (m) for (let k = 0; k < NK; k++) t[k] += m[k] || 0;
  }
  return t;
}
function quantile(sorted, q) {
  if (!sorted.length) return 0;
  const p = (sorted.length - 1) * q, i = Math.floor(p);
  return sorted[i] + (sorted[Math.min(i + 1, sorted.length - 1)] - sorted[i]) * (p - i);
}

async function init() {
  [S, R] = await Promise.all([
    fetch("data/stations.json").then(r => r.json()),
    fetch("data/regions.json").then(r => r.json()),
  ]);
  document.getElementById("span").textContent =
    `${S.stations.length} gares · données du ${fmtDate(R.days[0])} au ${fmtDate(R.days[R.days.length - 1])}`;

  const from = document.getElementById("from"), to = document.getElementById("to");
  S.months.forEach((m, i) => {
    from.add(new Option(monthLabel(m), i));
    to.add(new Option(monthLabel(m), i));
  });
  state.to = S.months.length - 1;
  state.from = Math.max(0, S.months.indexOf(START_MONTH)); // whole history by default

  readHash();
  from.value = state.from; to.value = state.to;
  document.getElementById("metric").value = state.metric;
  document.getElementById("size").value = state.size;
  document.getElementById("size").onchange = e => { state.size = e.target.value; update(); };

  from.onchange = () => { state.from = +from.value; if (state.from > state.to) to.value = state.to = state.from; update(); };
  to.onchange = () => { state.to = +to.value; if (state.to < state.from) from.value = state.from = state.to; update(); };
  document.getElementById("metric").onchange = e => { state.metric = e.target.value; update(); };
  document.querySelectorAll(".quick button").forEach(b => b.onclick = () => {
    const last = S.months.length - 1;
    state.to = last;
    state.from = b.dataset.q === "all" ? 0 : Math.max(0, last - (+b.dataset.q) + 1);
    from.value = state.from; to.value = state.to; update();
  });
  document.getElementById("reset").onclick = () => { state.canton = null; state.station = null; update(); };

  map = L.map("map", { zoomSnap: 0.25, preferCanvas: true }).fitBounds([[45.8, 5.95], [47.85, 10.5]]);
  // Base map: swisstopo grey map (federal geodata, free, no API key).
  const data = ' · données <a href="https://opentransportdata.swiss">opentransportdata.swiss</a>';
  const swisstopo = L.tileLayer("https://wmts.geo.admin.ch/1.0.0/ch.swisstopo.pixelkarte-grau/default/current/3857/{z}/{x}/{y}.jpeg", {
    attribution: '&copy; <a href="https://www.swisstopo.admin.ch/">swisstopo</a>' + data, maxZoom: 18,
  });
  swisstopo.addTo(map);
  layer = L.layerGroup().addTo(map);
  lineLayer = L.layerGroup().addTo(map);
  update();
  lineInit().catch(e => { document.getElementById("lnMsg").textContent = "Données de lignes indisponibles : " + e.message; });
}

function readHash() {
  const p = new URLSearchParams(location.hash.slice(1));
  if (METRICS[p.get("m")]) state.metric = p.get("m");
  if (["all", "ir", "ic"].includes(p.get("g"))) state.size = p.get("g");
  const fi = S.months.indexOf(p.get("from")), ti = S.months.indexOf(p.get("to"));
  if (fi >= 0) state.from = fi;
  if (ti >= 0) state.to = ti;
  if (p.get("c") && CANTONS[p.get("c")]) state.canton = p.get("c");
  if (p.get("s")) state.station = p.get("s");
}
function writeHash() {
  const p = new URLSearchParams({ m: state.metric, from: S.months[state.from], to: S.months[state.to] });
  if (state.size !== "all") p.set("g", state.size);
  for (const [k, v] of Object.entries(lineHash())) if (v) p.set(k, v);
  if (state.canton) p.set("c", state.canton);
  if (state.station) p.set("s", state.station);
  history.replaceState(null, "", "#" + p);
}

function update(redrawMap = true) {
  writeHash();
  const M = METRICS[state.metric];
  // days with data in the selected period (for the per-day service level)
  const a = S.months[state.from], b = S.months[state.to];
  const nDays = Math.max(1, R.days.filter(d => d.slice(0, 7) >= a && d.slice(0, 7) <= b).length);
  const sizeOk = t => state.size === "all" ? true
    : state.size === "ic" ? t[7] / nDays >= 4 : (t[7] + t[8]) / nDays >= 4;
  const rows = S.stations.map((s, i) => {
    const t = sumRange(S.series[i], state.from, state.to);
    return { uic: s[0], name: s[1], lat: s[2], lon: s[3], canton: s[4], t, v: M.f(t) };
  }).filter(r => sizeOk(r.t));
  const nMonths = state.to - state.from + 1;
  const minArr = 20 * nMonths; // hide noisy tiny stations
  const shown = rows.filter(r => r.v != null && r.t[state.metric === "canc" ? 0 : 2] >= minArr);
  const vals = shown.map(r => r.v).sort((a, b) => a - b);
  const lo = quantile(vals, 0.05), hi = quantile(vals, 0.95) || 1e-9;

  if (redrawMap) drawMap(shown, lo, hi, M);
  drawPanels(rows, shown, M);
  if (redrawMap) lineRefresh();
}

function drawMap(shown, lo, hi, M) {
  layer.clearLayers();
  const maxP = Math.max(...shown.map(r => r.t[0]), 1);
  shown.sort((a, b) => b.t[0] - a.t[0]); // big first, small on top
  for (const r of shown) {
    const sel = state.station === r.uic;
    const dim = state.canton && r.canton !== state.canton;
    L.circleMarker([r.lat, r.lon], {
      radius: 3 + 15 * Math.sqrt(r.t[0] / maxP),
      color: sel ? "#000" : "rgba(0,0,0,.35)", weight: sel ? 2.5 : 0.6,
      fillColor: rampColor((r.v - lo) / (hi - lo || 1)),
      fillOpacity: dim ? 0.15 : 0.85, opacity: dim ? 0.2 : 1,
    }).bindPopup(popup(r), { autoPanPaddingTopLeft: [60, 20] }).on("click", () => { state.station = r.uic; update(false); })
      .addTo(layer);
  }
  legend(lo, hi, M);
}

function drawPanels(rows, shown, M) {
  // Canton ranking
  const byC = {};
  rows.forEach(r => {
    if (!r.canton) return;
    const c = byC[r.canton] ||= zeros();
    for (let k = 0; k < NK; k++) c[k] += r.t[k];
  });
  const cant = Object.entries(byC).map(([c, t]) => ({ c, v: M.f(t) }))
    .filter(x => x.v != null && CANTONS[x.c]).sort((a, b) => b.v - a.v);
  const cmax = cant[0]?.v || 1;
  const ulC = document.getElementById("cantons");
  ulC.innerHTML = "";
  cant.forEach(x => ulC.appendChild(bar(`${CANTONS[x.c]} <small>${x.c}</small>`, M.fmt(x.v), x.v / cmax,
    state.canton === x.c, () => { state.canton = state.canton === x.c ? null : x.c; state.station = null; update(); })));

  // Station ranking
  const top = shown.filter(r => !state.canton || r.canton === state.canton)
    .sort((a, b) => b.v - a.v).slice(0, 25);
  const smax = top[0]?.v || 1;
  const ulS = document.getElementById("stations");
  ulS.innerHTML = "";
  document.getElementById("stHint").textContent = state.canton ? CANTONS[state.canton] : "Suisse";
  top.forEach(r => ulS.appendChild(bar(esc(r.name), M.fmt(r.v), r.v / smax, state.station === r.uic, () => {
    state.station = r.uic; update(false); map.setView([r.lat, r.lon], Math.max(map.getZoom(), 10));
  })));

  drawChart(M);
}

function bar(label, value, frac, sel, onclick) {
  const li = document.createElement("li");
  if (sel) li.className = "sel";
  li.innerHTML = `<div class="fill" style="width:${(frac * 100).toFixed(1)}%"></div><span>${label}</span><span>${value}</span>`;
  li.onclick = onclick;
  return li;
}

function popup(r) {
  const t = r.t, f = (a, b) => b ? pct(a / b) : "—";
  return `<b>${esc(r.name)}</b> ${r.canton ? `(${esc(r.canton)})` : ""}<br>
    ${S.months[state.from] === S.months[state.to] ? monthLabel(S.months[state.from]) : monthLabel(S.months[state.from]) + " – " + monthLabel(S.months[state.to])}<br>
    Arrêts prévus : ${t[0].toLocaleString("fr-CH")}<br>
    Retard ≥ 3 min : ${f(t[3], t[2])} · ≥ 6 min : ${f(t[4], t[2])} · ≥ 15 min : ${f(t[5], t[2])}<br>
    Retard moyen : ${t[2] ? fmtMin(t[6] / t[2] / 60) : "—"} · médian : ${t[2] ? fmtMin(medianDelay(t)) : "—"}<br>
    Supprimés : ${f(t[1], t[0])} (${t[1].toLocaleString("fr-CH")})<br>
    Arrêts IC/EC : ${t[7].toLocaleString("fr-CH")} · IR : ${t[8].toLocaleString("fr-CH")}`;
}

function legend(lo, hi, M) {
  const stops = RAMP.map((c, i) => `${c} ${(i / (RAMP.length - 1) * 100).toFixed(0)}%`).join(",");
  document.getElementById("legend").innerHTML = `${METRICS[state.metric].label}
    <div class="ramp" style="background:linear-gradient(90deg,${stops})"></div>
    <div class="ticks"><span>≤ ${M.fmt(lo)}</span><span>${M.fmt((lo + hi) / 2)}</span><span>≥ ${M.fmt(hi)}</span></div>`;
}

function drawChart(M) {
  let labels, data, title, compare = null;
  const a = S.months[state.from], b = S.months[state.to];
  if (state.station) {
    const i = S.stations.findIndex(s => s[0] === state.station);
    const s = S.stations[i];
    title = `Évolution mensuelle — ${s ? s[1] : state.station}`;
    labels = S.months.map(monthLabel);
    data = S.months.map((_, k) => S.series[i]?.[k] ? M.f(S.series[i][k]) : null);
    const ch = monthlyRegion("CH");
    compare = ch.map(m => M.f(m));
  } else {
    const key = state.canton || "CH";
    title = `Évolution hebdomadaire — ${CANTONS[key] || key}`;
    const w = weekly(key);
    labels = w.labels; data = w.vals.map(m => M.f(m));
    if (state.canton) compare = weekly("CH").vals.map(m => M.f(m));
  }
  document.getElementById("chartTitle").textContent = title;
  document.getElementById("reset").hidden = !state.canton && !state.station;
  const isPct = !["avg", "med"].includes(state.metric);
  const scale = v => v == null ? null : isPct ? v * 100 : v;
  const css = getComputedStyle(document.documentElement);
  const ink = css.getPropertyValue("--muted").trim(), grid = css.getPropertyValue("--line").trim();
  const accent = css.getPropertyValue("--accent").trim();
  const ds = [{ label: state.station ? "Gare" : (CANTONS[state.canton] || "Suisse"), data: data.map(scale),
    borderColor: accent, backgroundColor: accent, borderWidth: 1.8, pointRadius: state.station || labels.length < 30 ? 3 : 0, tension: 0.2, spanGaps: true }];
  if (compare) ds.push({ label: "Suisse", data: compare.map(scale), borderColor: ink, borderDash: [4, 3],
    borderWidth: 1.2, pointRadius: labels.length < 30 ? 2 : 0, tension: 0.2 });
  if (chart) chart.destroy();
  if (typeof Chart === "undefined") return; // chart lib missing: keep map + rankings usable
  chart = new Chart(document.getElementById("chart"), {
    type: "line", data: { labels, datasets: ds },
    options: {
      maintainAspectRatio: false, animation: false, interaction: { mode: "index", intersect: false },
      plugins: {
        legend: { display: !!compare, labels: { color: ink, boxWidth: 12 } },
        tooltip: { callbacks: { label: c => `${c.dataset.label} : ${c.parsed.y == null ? "—" : c.parsed.y.toFixed(1) + (isPct ? " %" : " min")}` } },
      },
      scales: {
        x: { ticks: { color: ink, maxTicksLimit: 12, autoSkip: true }, grid: { display: false } },
        y: { beginAtZero: isPct, ticks: { color: ink, callback: v => v + (isPct ? " %" : " min") }, grid: { color: grid } },
      },
    },
  });
}

function monthlyRegion(key) {
  const reg = R.regions[key] || [];
  return S.months.map(mo => {
    const t = zeros();
    R.days.forEach((d, i) => { if (d.startsWith(mo) && reg[i]) for (let k = 0; k < NK; k++) t[k] += reg[i][k] || 0; });
    return t;
  });
}
function weekly(key) {
  const reg = R.regions[key] || [];
  const labels = [], vals = [];
  for (let i = 0; i < R.days.length; i += 7) {
    const t = zeros();
    for (let j = i; j < Math.min(i + 7, R.days.length); j++) if (reg[j]) for (let k = 0; k < NK; k++) t[k] += reg[j][k] || 0;
    labels.push(fmtDate(R.days[i]));
    vals.push(t);
  }
  return { labels, vals };
}

// ------------------------------------------------------------------ line tracker
const LN = { index: null, cache: new Map(), key: null, from: null, to: null, time: "all", days: "all", chart: null, pending: null };
const $ = id => document.getElementById(id);
const ALL = "*";
const lineLabel = k => k === ALL ? "toutes lignes" : k.includes("_") ? k.replace("_", " (") + ")" : k;
const stName = u => LN.index?.names[u] || u;
const WD = ["dim.", "lun.", "mar.", "mer.", "jeu.", "ven.", "sam."];
const DEFAULT_TRIP = ["8503000", "8507000"]; // Zürich HB -> Bern, the busiest intercity link
function lineHash() {
  if (!LN.key) return {};
  return { lf: LN.from, lt: LN.to, lh: LN.time !== "all" ? LN.time : "", ld: LN.days !== "all" ? LN.days : "" };
}

async function lineInit() {
  LN.index = await fetch("data/lines/index.json").then(r => r.json());
  // Always "all lines": every direct train between the two chosen stations.
  const p = new URLSearchParams(INITIAL_HASH.slice(1));
  LN.key = ALL;
  LN.from = p.get("lf") || DEFAULT_TRIP[0]; LN.to = p.get("lt") || DEFAULT_TRIP[1];
  LN.time = p.get("lh") || "all"; LN.days = p.get("ld") || "all";
  $("lnDays").value = LN.days;
  fillStops();
  $("lnFrom").onchange = e => { LN.from = e.target.value; LN.time = "all"; lineRefresh(); };
  $("lnTo").onchange = e => { LN.to = e.target.value; LN.time = "all"; lineRefresh(); };
  $("lnTime").onchange = e => { LN.time = e.target.value; lineRefresh(); };
  $("lnDays").onchange = e => { LN.days = e.target.value; lineRefresh(); };
  lineRefresh();
}

function fillStops() {
  const stops = LN.key === ALL
    ? Object.keys(LN.index.names).sort((x, y) => stName(x).localeCompare(stName(y), "fr"))
    : LN.index.lines[LN.key].stops;
  for (const id of ["lnFrom", "lnTo"]) {
    const s = $(id); s.innerHTML = "";
    stops.forEach(u => s.add(new Option(stName(u), u)));
  }
  if (!stops.includes(LN.from)) LN.from = stops[0];
  if (!stops.includes(LN.to)) LN.to = stops[stops.length - 1];
  if (LN.key === ALL && LN.from === LN.to) LN.to = stops[1];
  $("lnFrom").value = LN.from; $("lnTo").value = LN.to;
}

async function loadLineMonth(key, month) {
  const id = `${month}/${key}`;
  if (!LN.cache.has(id)) LN.cache.set(id, fetch(`data/lines/${id}.json`).then(r => r.ok ? r.json() : null).catch(() => null));
  return LN.cache.get(id);
}

async function lineRefresh() {
  if (!LN.index || !LN.key) return;
  writeHash();
  const token = LN.pending = {};
  const a = S.months[state.from], b = S.months[state.to];
  const keys = LN.key === ALL
    ? Object.keys(LN.index.lines).filter(k => { const st = LN.index.lines[k].stops; return st.includes(LN.from) && st.includes(LN.to); })
    : [LN.key];
  const jobs = keys.flatMap(k => LN.index.lines[k].months.filter(m => m >= a && m <= b).map(m => [k, m]));
  const months = [...new Set(jobs.map(j => j[1]))];
  $("lnMsg").textContent = "Chargement…";
  const files = await Promise.all(jobs.map(([k, m]) => loadLineMonth(k, m).then(f => f && { ...f, key: k })));
  if (token !== LN.pending) return; // a newer request superseded this one
  LN.keys = keys;

  // one record per train run from LN.from to LN.to
  const recs = [];
  LN.segments = new Map(); // routes actually travelled: "uic,uic,..." -> { seg, n }
  for (const f of files) {
    if (!f) continue;
    const pos = f.v.map(([, stops]) => {
      const i = stops.findIndex(s => s[0] === LN.from), j = stops.findIndex(s => s[0] === LN.to);
      return i >= 0 && j > i ? [i, j, stops[i][2] || stops[i][1], stops[j][1] || stops[j][2]] : null;
    });
    for (const [day, runs] of Object.entries(f.d)) {
      const wd = new Date(day + "T12:00:00").getDay();
      if (LN.days === "wk" && (wd === 0 || wd === 6)) continue;
      if (LN.days === "we" && wd > 0 && wd < 6) continue;
      for (const [vi, dl] of runs) {
        const p = pos[vi];
        if (!p) continue;
        const [i, j, dep, arr] = p;
        const seg = f.v[vi][1].slice(i, j + 1).map(s => s[0]);
        const sk = seg.join(","), e = LN.segments.get(sk);
        if (e) e.n++; else LN.segments.set(sk, { seg, n: 1 });
        recs.push({ day, wd, num: f.v[vi][0], line: f.key, dep, tk: LN.key === ALL ? `${dep} · ${lineLabel(f.key)}` : dep,
          depMin: sortTime(dep), arrMin: sortTime(arr),
          dFrom: depDelay(dl[i]), dTo: arrDelay(dl[j]), canc: dl[i] === "x" || dl[j] === "x" });
      }
    }
  }

  applyReplacements(recs);

  // departure-time menu
  const byTime = new Map();
  recs.forEach(r => byTime.set(r.tk, (byTime.get(r.tk) || 0) + 1));
  const times = [...byTime.keys()].sort((x, y) => sortTime(x) - sortTime(y));
  const ts = $("lnTime"); ts.innerHTML = "";
  ts.add(new Option(`Tous les trains (${recs.length})`, "all"));
  times.forEach(t => ts.add(new Option(`${t} (${byTime.get(t)} j.)`, t)));
  if (LN.time !== "all" && !byTime.has(LN.time)) LN.time = "all";
  ts.value = LN.time;
  writeHash();

  const sel = LN.time === "all" ? recs : recs.filter(r => r.tk === LN.time);
  if (!months.length || !recs.length) {
    LN.segments = new Map();
    drawLineMap();
    $("lnMsg").textContent = !keys.length ? `Aucune ligne directe entre ${stName(LN.from)} et ${stName(LN.to)} dans les données (changement nécessaire).`
      : !months.length ? "Aucune donnée pour cette ligne sur la période choisie."
      : `Aucun train direct de ${stName(LN.from)} vers ${stName(LN.to)} sur la période (changement nécessaire, ou essayez le sens inverse).`;
    $("lnKpis").innerHTML = ""; $("lnWorst").innerHTML = "";
    if (LN.chart) { LN.chart.destroy(); LN.chart = null; }
    return;
  }
  drawLineMap();
  $("lnMsg").textContent = `${stName(LN.from)} → ${stName(LN.to)} · ` +
    (LN.time === "all" ? "tous les départs" : `départ ${LN.time}`) + ` · ${monthLabel(a)}${a !== b ? " – " + monthLabel(b) : ""}`;
  lineKpis(sel);
  lineChart(sel, LN.time === "all");
  lineWorst(sel);
}

// Effective delay at destination (r.dEff). For a cancelled train it is the delay of
// the passenger who takes the first train actually leaving at or after the planned
// departure (any line, not cancelled): its real arrival − the cancelled train's
// planned arrival. Unmeasured delays of that next train count as on time.
// No train within MAX_WAIT minutes = line interrupted (works, replacement buses
// are not in the data): counted as cancelled, left out of the delay statistics.
const MAX_WAIT = 120;
function applyReplacements(recs) {
  const byDay = new Map();
  recs.forEach(r => (byDay.get(r.day) || byDay.set(r.day, []).get(r.day)).push(r));
  for (const day of byDay.values()) {
    for (const r of day) {
      r.dEff = r.canc ? null : (typeof r.dTo === "number" ? r.dTo : null);
      r.next = null;
      if (!r.canc) continue;
      let best = null;
      for (const c of day) {
        const realDep = c.depMin + (typeof c.dFrom === "number" ? c.dFrom : 0);
        if (c.canc || realDep < r.depMin || realDep > r.depMin + MAX_WAIT) continue;
        const realArr = c.arrMin + (typeof c.dTo === "number" ? c.dTo : 0);
        if (!best || realArr < best.realArr) best = { c, realArr };
      }
      if (best) { r.dEff = best.realArr - r.arrMin; r.next = best.c; }
    }
  }
}

// Per-stop value: number, [arr, dep] when they differ, null, or "x" (cancelled)
const arrDelay = x => Array.isArray(x) ? x[0] : x;
const depDelay = x => Array.isArray(x) ? x[1] : x;

// "00:22" after midnight belongs to the end of the operating day
function sortTime(t) { const h = +t.slice(0, 2), m = +t.slice(3, 5); return (h < 4 ? h + 24 : h) * 60 + m; } // accepts "HH:MM · IC5"

function lineKpis(recs) {
  const meas = recs.filter(r => typeof r.dEff === "number"); // includes cancelled trains (next train)
  const canc = recs.filter(r => r.canc).length, orphan = recs.filter(r => r.canc && !r.next).length;
  const late3 = meas.filter(r => r.dEff >= 3).length, late6 = meas.filter(r => r.dEff >= 6).length;
  const avg = meas.length ? meas.reduce((s, r) => s + Math.max(0, r.dEff), 0) / meas.length : null;
  const sorted = meas.map(r => r.dEff).sort((x, y) => x - y);
  const med = sorted.length ? (sorted.length % 2 ? sorted[(sorted.length - 1) / 2]
    : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2) : null;
  const worst = meas.reduce((w, r) => (!w || r.dEff > w.dEff ? r : w), null);
  const k = (v, l) => `<div class="kpi"><b>${v}</b><span>${l}</span></div>`; // v, l: our own text
  const p = (n, d) => d ? pct(n / d) : "—";
  $("lnKpis").innerHTML =
    k(recs.length.toLocaleString("fr-CH"), "trains prévus") +
    k(p(late3, meas.length), "≥ 3 min à l'arrivée") +
    k(p(late6, meas.length), "≥ 6 min à l'arrivée") +
    k(avg == null ? "—" : avg.toFixed(1) + " min", "retard moyen à l'arrivée") +
    k(med == null ? "—" : (med > 0 ? "+" : "") + med + " min", "retard médian à l'arrivée") +
    k(`${canc} <small>(${p(canc, recs.length)})</small>`, orphan ? `supprimés, dont ${orphan} sans train dans les 2 h (interruption)` : "supprimés → train suivant") +
    k(worst ? `+${worst.dEff} min` : "—", worst ? `pire retard, ${fmtDate(worst.day)}${worst.canc ? " (supprimé)" : ""}` : "pire retard");
}

function lineChart(recs, perTime) {
  if (LN.chart) { LN.chart.destroy(); LN.chart = null; }
  if (typeof Chart === "undefined") return;
  const css = getComputedStyle(document.documentElement);
  const ink = css.getPropertyValue("--muted").trim(), grid = css.getPropertyValue("--line").trim();
  const col = d => d >= 6 ? "#d73027" : d >= 3 ? "#fc8d59" : "#1a9850";
  let labels, datasets, yTitle;
  if (perTime) { // one bar per departure time: share of arrivals >= 3 min
    const g = new Map();
    recs.forEach(r => { const x = g.get(r.tk) || g.set(r.tk, { n: 0, m: 0, l: 0, c: 0, s: 0 }).get(r.tk);
      x.n++; if (r.canc) x.c++; if (typeof r.dEff === "number") { x.m++; x.s += Math.max(0, r.dEff); if (r.dEff >= 3) x.l++; } });
    labels = [...g.keys()].sort((x, y) => sortTime(x) - sortTime(y));
    const st = labels.map(t => g.get(t));
    datasets = [{ label: "≥ 3 min", data: st.map(x => x.m ? 100 * x.l / x.m : null),
      backgroundColor: st.map(x => x.m ? rampColor(x.l / x.m / 0.5) : "#999"), stats: st, minBarLength: 3, maxBarThickness: 28 }];
    yTitle = "% arrivées ≥ 3 min";
  } else { // one bar per day for this departure
    const rs = [...recs].sort((x, y) => x.day.localeCompare(y.day));
    labels = rs.map(r => `${WD[r.wd]} ${fmtDate(r.day)}`);
    datasets = [
      { label: "Retard à l'arrivée", data: rs.map(r => r.dEff),
        backgroundColor: rs.map(r => r.canc ? "#7b3294" : col(r.dEff)), recs: rs, minBarLength: 3, maxBarThickness: 28 }, // 0 min stays visible
      { type: "line", label: "Supprimé", data: rs.map(r => r.canc ? (r.dEff ?? 0) : null), showLine: false, recs: rs,
        pointStyle: "crossRot", pointRadius: 7, pointBorderWidth: 2, borderColor: "#7b3294" },
    ];
    yTitle = "minutes";
  }
  LN.chart = new Chart($("lnChart"), {
    type: "bar", data: { labels, datasets },
    options: {
      maintainAspectRatio: false, animation: false,
      plugins: {
        legend: { display: false },
        tooltip: { callbacks: { label: c => {
          if (perTime) { const x = c.dataset.stats[c.dataIndex];
            return [`${x.n} trains · ${x.m ? (100 * x.l / x.m).toFixed(0) : "—"} % ≥ 3 min`, `retard moyen ${x.m ? (x.s / x.m).toFixed(1) : "—"} min · ${x.c} supprimés`]; }
          const r = c.dataset.recs[c.dataIndex];
          if (r.canc) return c.dataset.label === "Supprimé" ? null : [`${lineLabel(r.line)} ${r.num} supprimé`,
            r.next ? `train suivant ${r.next.dep} ${lineLabel(r.next.line)} ${r.next.num}` : "aucun train dans les 2 h (interruption de ligne)",
            r.next ? `arrivée ${(r.dEff >= 0 ? "+" : "") + r.dEff} min par rapport à l'horaire prévu` : ""].filter(Boolean);
          return [`${lineLabel(r.line)} · train ${r.num}`, `départ ${typeof r.dFrom === "number" ? (r.dFrom >= 0 ? "+" : "") + r.dFrom + " min" : "—"}`, `arrivée ${(r.dTo >= 0 ? "+" : "") + r.dTo} min`];
        } } },
      },
      scales: {
        x: { ticks: { color: ink, maxTicksLimit: perTime ? 40 : 16, autoSkip: true }, grid: { display: false } },
        y: { beginAtZero: true, suggestedMax: perTime ? 20 : 5, ticks: { color: ink, precision: 0 }, grid: { color: grid }, title: { display: true, text: yTitle, color: ink } },
      },
    },
  });
}

function lineWorst(recs) {
  // interruptions (no train within MAX_WAIT) are counted in the KPIs, not listed here
  const rows = recs.filter(r => typeof r.dEff === "number" && r.dEff >= 3)
    .sort((x, y) => y.dEff - x.dEff).slice(0, 10);
  if (!rows.length) { $("lnWorst").innerHTML = ""; return; }
  const f = d => typeof d === "number" ? (d >= 0 ? "+" : "") + d + " min" : d === "x" ? "supprimé" : "—";
  $("lnWorst").innerHTML = `<caption>Pires jours</caption>
    <tr><th>Date</th><th>Départ</th><th>Train</th><th class="num">à ${esc(stName(LN.from))}</th><th class="num">à ${esc(stName(LN.to))}</th></tr>` +
    rows.map(r => `<tr><td>${WD[r.wd]} ${fmtDate(r.day)}</td><td>${esc(r.dep)}</td><td>${esc(lineLabel(r.line))} ${esc(r.num)}</td>
      <td class="num">${f(r.dFrom)}</td><td class="num">${r.canc ? `<b>supprimé</b> → ${r.next ? `${f(r.dEff)} <small>(${esc(r.next.dep)} ${esc(lineLabel(r.next.line))})</small>` : "interruption (aucun train dans les 2 h)"}` : f(r.dTo)}</td></tr>`).join("");
}

function drawLineMap() {
  lineLayer.clearLayers();
  const xy = new Map(S.stations.map(s => [s[0], [s[2], s[3]]]));
  // only the routes really travelled between the two stations, ignoring rare ones
  // (night or special trains taking a detour) that would clutter the map
  const segs = [...(LN.segments || new Map()).values()];
  const total = segs.reduce((t, e) => t + e.n, 0);
  for (const { seg } of segs.filter(e => e.n >= 0.05 * total)) {
    const pts = seg.map(u => xy.get(u)).filter(Boolean);
    if (pts.length > 1) L.polyline(pts, { color: "#c8102e", weight: 4, opacity: 0.7 }).addTo(lineLayer);
  }
  for (const u of [LN.from, LN.to]) {
    const p = xy.get(u);
    if (p) L.circleMarker(p, { radius: 7, color: "#c8102e", weight: 3, fillColor: "#fff", fillOpacity: 1 })
      .bindTooltip(stName(u)).addTo(lineLayer);
  }
}

init().catch(e => {
  document.getElementById("span").textContent = "Erreur de chargement des données : " + e.message;
  console.error(e);
});
