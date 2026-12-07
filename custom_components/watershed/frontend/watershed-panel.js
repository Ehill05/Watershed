/*
 * Watershed sidebar panel - dependency-free web component (vendored Leaflet).
 *
 * Views: Dashboard, Schedule (live, read-only), Map & editor (Leaflet), Profiles.
 *
 * The Map view is a real geo map centered on your Home Assistant home location.
 * Base layer is OpenStreetMap; satellite (Esri, or your own keyed provider) is an
 * opt-in layer. You place sprinkler heads, draw the yard boundary, edit each zone's
 * polygon, and auto-generate coverage zones. Head/boundary/zone coordinates are
 * stored as lat/lng (your own design data) and projected to feet for the throw and
 * auto-layout math. Nothing here talks to the controller.
 */

// Irrigreen spec: programmable throw 5-30 ft per head.
const MAX_POINTS = 50, MAX_THROW_FT = 30, MAX_ZONES = 16;
// Auto-fit scoring, per square of ground: +1 for lawn only this zone waters; these
// penalties for spray landing off the yard, on an obstacle, or on a neighbour's lawn.
const AF_OUT = 2, AF_OBS = 3, AF_OVL = 0.5;
/* Irrigreen's pressure chart: max water distance 25 ft at 40 PSI, rising 2.5 ft per
   10 PSI to 35 ft at 80 PSI (assumes 8+ GPM at the head). Heads are rated for 40-80 PSI. */
const throwFromPsi = (psi) => 25 + (Math.min(80, Math.max(40, psi)) - 40) * 0.25;
const DEMO_DWELL = 4.5;      // seconds of demo time each zone waters
const FT_PER_M = 3.28084, M_PER_DEG = 111320;
const OBSTACLE_TYPES = { house: "#8892a0", bed: "#7a9a5a", patio: "#b6a06a", other: "#9a7db0" };
const DEFAULT_SETTINGS = { hideSchedules: false, shapeCCW: false, throwMode: "psi", psi: 60, throwFt: 30, layers: { heads: true, zones: true, areas: true, obstacles: true } };
const DEFAULT_SCHED = { period: "week", windows: [{ start: "04:00", end: "07:00" }], allowed: { rule: "all", weekdays: [], interval: 1, anchor: null }, zones: {} };
const RULE_LABELS = [["all", "Every allowed day"], ["odd", "Odd calendar days"], ["even", "Even calendar days"], ["weekdays", "Specific weekdays"], ["interval", "Every N days"]];
const PRETTY = { grass_cool_weather: "Cool-season grass", grass_warm_weather: "Warm-season grass", sun_all: "Full sun", sun_partial: "Partial sun", sun_shade: "Shade" };
const OSM_URL = "https://tile.openstreetmap.org/{z}/{x}/{y}.png";
const ESRI_URL = "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}";

const ICON_FIT = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M2 6V2h4M10 2h4v4M14 10v4h-4M6 14H2v-4"/></svg>';
const ICON_RULER = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"><path d="M1.5 10.5 10.5 1.5l4 4-9 9z"/><path d="M4.5 7.5l1.5 1.5M6.5 5.5l1 1M8.5 3.5l1.5 1.5" stroke-linecap="round"/></svg>';

/* ---- auto-layout geometry (works in planar feet) ---- */
const AL = {
  rayToSeg(ox, oy, dx, dy, ax, ay, bx, by) {
    const ex = bx - ax, ey = by - ay, den = dx * ey - dy * ex;
    if (Math.abs(den) < 1e-12) return Infinity;
    const t = ((ax - ox) * ey - (ay - oy) * ex) / den, s = ((ax - ox) * dy - (ay - oy) * dx) / den;
    return (t > 1e-9 && s >= -1e-9 && s <= 1 + 1e-9) ? t : Infinity;
  },
  rayHits(ox, oy, dx, dy, poly) {      // every crossing along the ray, nearest first
    const out = [];
    for (let i = 0; i < poly.length; i++) { const a = poly[i], b = poly[(i + 1) % poly.length], t = AL.rayToSeg(ox, oy, dx, dy, a.x, a.y, b.x, b.y); if (isFinite(t)) out.push(t); }
    return out.sort((x, y) => x - y);
  },
  /* How far a ray from (ox, oy) runs over the lawn of poly. Heads sit on the lawn's
     edge, so one exactly on the line, or up to tol ft outside it, counts as starting
     on the lawn: its reach runs from where it enters to where it leaves. */
  reachIn(poly, ox, oy, dx, dy, tol) {
    const e = 0.05, t = AL.rayHits(ox, oy, dx, dy, poly).filter((v) => v > e);
    if (AL.inPolyXY(ox + dx * e, oy + dy * e, poly)) return t.length ? t[0] : 0;
    return t.length >= 2 && t[0] <= tol ? t[1] : 0;
  },
  rayToPoly(ox, oy, dx, dy, poly) {
    let m = Infinity;
    for (let i = 0; i < poly.length; i++) { const a = poly[i], b = poly[(i + 1) % poly.length]; m = Math.min(m, AL.rayToSeg(ox, oy, dx, dy, a.x, a.y, b.x, b.y)); }
    return m;
  },
  perp(p, a, b) { const dx = b.x - a.x, dy = b.y - a.y, L = Math.hypot(dx, dy) || 1e-9; return Math.abs((p.x - a.x) * dy - (p.y - a.y) * dx) / L; },
  closestOnSeg(x, y, a, b) {
    const ex = b.x - a.x, ey = b.y - a.y, L2 = ex * ex + ey * ey;
    const t = L2 ? Math.max(0, Math.min(1, ((x - a.x) * ex + (y - a.y) * ey) / L2)) : 0;
    return { x: a.x + t * ex, y: a.y + t * ey };
  },
  segDist(x, y, a, b) { const c = AL.closestOnSeg(x, y, a, b); return Math.hypot(c.x - x, c.y - y); },
  /* (x, y) itself when it's inside P. Otherwise - a head on, or just off, the lawn's
     edge - the nearest point of P's outline nudged just inside it, when that's within
     tol ft. null when it's farther than that. */
  snapIn(x, y, P, tol) {
    if (AL.inPolyXY(x, y, P)) return { x, y };
    let best = null, bd = tol;
    for (let i = 0; i < P.length; i++) { const c = AL.closestOnSeg(x, y, P[i], P[(i + 1) % P.length]), d = Math.hypot(c.x - x, c.y - y); if (d <= bd) { bd = d; best = c; } }
    if (!best) return null;
    if (bd > 1e-6) { const k = 0.1 / bd, px = best.x + (best.x - x) * k, py = best.y + (best.y - y) * k; if (AL.inPolyXY(px, py, P)) return { x: px, y: py }; }
    for (const k of [0.1, 0.3, 0.6]) for (let a = 0; a < 360; a += 15) {
      const px = best.x + k * Math.cos(a * Math.PI / 180), py = best.y + k * Math.sin(a * Math.PI / 180);
      if (AL.inPolyXY(px, py, P)) return { x: px, y: py };
    }
    return null;
  },
  inPolyXY(x, y, pts) {
    let c = false;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      const a = pts[i], b = pts[j];
      if ((a.y > y) !== (b.y > y) && x < (b.x - a.x) * (y - a.y) / (b.y - a.y) + a.x) c = !c;
    }
    return c;
  },
  /* A controller shape as reach per whole degree: t[a] = throw in ft at the head's
     own angle a (0-359). Points are polar around the head and joined linearly. One
     angular gap that is far wider than the rest (a part-circle head's back side) is
     treated as "no spray". */
  polarTable(points) {
    const t = new Float32Array(360);
    const p = (points || []).filter((q) => q.dist_ft >= 0)
      .map((q) => ({ a: ((q.angle_deg % 360) + 360) % 360, d: q.dist_ft })).sort((x, y) => x.a - y.a);
    if (p.length < 2) return t;
    const gaps = p.map((A, i) => { const B = p[(i + 1) % p.length]; let g = B.a - A.a; if (g <= 0) g += 360; return g; });
    const med = gaps.slice().sort((x, y) => x - y)[gaps.length >> 1];
    let skip = gaps.indexOf(Math.max(...gaps));
    if (!(gaps[skip] > 40 && gaps[skip] > 2.5 * med)) skip = -1;
    for (let i = 0; i < p.length; i++) {
      if (i === skip) continue;
      const A = p[i], B = p[(i + 1) % p.length], g = gaps[i];
      for (let s = 0; s <= g; s += 0.5) {
        const a = Math.floor((A.a + s) % 360);
        t[a] = Math.max(t[a], A.d + (B.d - A.d) * (s / g));
      }
    }
    return t;
  },
  rdp(pts, tol) {
    if (pts.length < 3) return pts.slice();
    let dm = 0, idx = 0;
    for (let i = 1; i < pts.length - 1; i++) { const d = AL.perp(pts[i], pts[0], pts[pts.length - 1]); if (d > dm) { dm = d; idx = i; } }
    if (dm > tol) { const l = AL.rdp(pts.slice(0, idx + 1), tol), r = AL.rdp(pts.slice(idx), tol); return l.slice(0, -1).concat(r); }
    return [pts[0], pts[pts.length - 1]];
  },
  /* Add points along long edges (straight runs hold throw more consistently with
     more points), always splitting the currently longest edge, and never exceeding
     the controller's point cap. */
  reinforce(ring, maxEdge, cap) {
    const out = ring.slice();
    while (out.length < cap) {
      let best = -1, bl = maxEdge;
      for (let i = 0; i < out.length; i++) {
        const a = out[i], b = out[(i + 1) % out.length], L = Math.hypot(b.x - a.x, b.y - a.y);
        if (L > bl) { bl = L; best = i; }
      }
      if (best < 0) break;
      const a = out[best], b = out[(best + 1) % out.length];
      out.splice(best + 1, 0, { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
    }
    return out;
  },
  zoneFor(h, heads, boundary, obstacles) {
    const samples = [];
    for (let deg = 0; deg < 360; deg += 2) {
      const th = deg * Math.PI / 180, dx = Math.cos(th), dy = Math.sin(th);
      // what the head could reach: the system's full throw, in every direction. (The
      // controller's stored shapes are for Auto-fit; Auto-layout plans from scratch.)
      let r = h.maxR || MAX_THROW_FT;
      if (boundary && boundary.length >= 3) r = Math.min(r, AL.reachIn(boundary, h.x, h.y, dx, dy, 3));
      if (obstacles) for (const ob of obstacles) { if (ob.length >= 3) r = Math.min(r, AL.rayToPoly(h.x, h.y, dx, dy, ob)); }
      for (const j of heads) {
        if (j.id === h.id) continue;
        const proj = dx * (j.x - h.x) + dy * (j.y - h.y);
        if (proj > 1e-6) { const d2 = (j.x - h.x) ** 2 + (j.y - h.y) ** 2; r = Math.min(r, d2 / (2 * proj)); }
      }
      if (r > 0.2 && isFinite(r)) samples.push({ x: h.x + dx * r, y: h.y + dy * r });
    }
    if (samples.length < 3) return [];
    let tol = 0.5, ring = AL.rdp(samples, tol);
    while (ring.length > MAX_POINTS - 2) { tol *= 1.5; ring = AL.rdp(samples, tol); }
    // the samples run 0..358 deg, so the last point sits right beside the first:
    // drop it when it adds nothing, so no two vertices overlap where the ring closes
    while (ring.length > 3) {
      const a = ring[ring.length - 1], b = ring[0], c = ring[ring.length - 2];
      if (Math.hypot(a.x - b.x, a.y - b.y) < 2 || AL.perp(a, c, b) < tol) ring.pop(); else break;
    }
    return AL.reinforce(ring, 8, MAX_POINTS);
  },
};

class WatershedPanel extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this._tab = "yard"; this._data = null; this._error = null; this._built = false;
    this._map = null;            // saved layout {heads,boundaries,obstacles,zones,profiles,satellite,settings,center}
    this._edit = false; this._sub = "areas"; this._headTool = "place"; this._zoneTool = "fit";
    this._mode = "view"; this._selZone = null; this._zonePage = null; this._showIds = false;
    this._lmap = null; this._anchor = null; this._saveMsg = ""; this._dirty = false;
    this._ctlMsg = null; this._ctlBusy = false;   // watering-control feedback + in-flight guard
  }
  set hass(h) {
    this._hass = h;
    if (!this._built) { this._built = true; this._keyFn = (e) => this._onKey(e); window.addEventListener("keydown", this._keyFn); this._build(); this._refresh(); this._loadMap(); this._timer = setInterval(() => this._refresh(), 10000); }
  }
  disconnectedCallback() { if (this._keyFn) { window.removeEventListener("keydown", this._keyFn); this._keyFn = null; this._built = false; } this._tickLive(false); if (this._timer) clearInterval(this._timer); if (this._lmap) { this._lmap.remove(); this._lmap = null; } }

  async _refresh() {
    if (!this._hass) return;
    try { this._data = await this._hass.connection.sendMessagePromise({ type: "watershed/get_data" }); this._error = null; }
    catch (e) { this._error = (e && e.message) || "Couldn't reach the controller."; }
    this._updateHeader();
    if (this._tab === "zones" || this._tab === "schedule") this._renderBody();
    else if (this._tab === "yard") { this._renderStatus(); if (!this._anim) { this._redraw(); this._renderZoneInfo(); } }
  }
  _settings() { return this._map && this._map.settings ? this._map.settings : DEFAULT_SETTINGS; }
  async _loadMap() {
    const def = { heads: [], boundaries: [], obstacles: [], zones: {}, profiles: [], activeProfile: null, satellite: { provider: "none", url: "", layer: "osm" }, settings: null, center: null };
    try { this._map = await this._hass.connection.sendMessagePromise({ type: "watershed/get_map" }); } catch (e) { this._map = def; }
    const m = this._map = (this._map && typeof this._map === "object") ? this._map : def;
    if (!Array.isArray(m.boundaries)) m.boundaries = (Array.isArray(m.boundary) && m.boundary.length) ? [{ points: m.boundary }] : [];
    delete m.boundary;
    for (const k of ["heads", "boundaries", "obstacles"]) if (!Array.isArray(m[k])) m[k] = [];
    if (!m.zones || typeof m.zones !== "object") m.zones = {};
    if (!m.satellite) m.satellite = def.satellite;
    m.settings = Object.assign({}, DEFAULT_SETTINGS, m.settings || {});
    m.settings.layers = Object.assign({}, DEFAULT_SETTINGS.layers, (m.settings && m.settings.layers) || {});
    if (!Array.isArray(m.profiles)) m.profiles = [];
    if (!("activeProfile" in m)) m.activeProfile = null;
    // migrate away from any old feet-based schema (heads without lat)
    m.heads = m.heads.filter((h) => typeof h.lat === "number" && typeof h.lng === "number");
    m.heads.forEach((h, i) => { if (!h.id) h.id = "h" + Date.now().toString(36) + i; if (h.zone === undefined) h.zone = null; });
    this._renderNav(); this._renderBody();
  }
  async _saveMap() {
    this._map.updated = new Date().toISOString();
    try { await this._hass.connection.sendMessagePromise({ type: "watershed/save_map", map: this._map }); this._dirty = false; this._saveMsg = "Saved"; }
    catch (e) { this._saveMsg = "Save failed (kept locally)"; }
    this._afterSave(); setTimeout(() => { this._saveMsg = ""; this._afterSave(); }, 2500);
  }
  _afterSave() {
    if (this._tab === "yard") this._renderMapToolbar();
    else if (this._tab === "settings") { const b = this.shadowRoot.getElementById("setsave"); if (b) b.textContent = this._saveMsg || "Save settings"; }
  }

  _ensureLeaflet() {
    if (window.L) return Promise.resolve();
    if (this._lfP) return this._lfP;
    this._lfP = new Promise((res, rej) => {
      const s = document.createElement("script"); s.src = "/watershed_panel/leaflet/leaflet.js";
      s.onload = () => res(); s.onerror = () => rej(new Error("leaflet load failed")); document.head.appendChild(s);
    });
    return this._lfP;
  }

  _build() {
    this.shadowRoot.innerHTML = `
      <link rel="stylesheet" href="/watershed_panel/leaflet/leaflet.css">
      <style>
        :host{--bg:#0E1318;--panel:#172029;--line:#263240;--ink:#E8EEF2;--sub:#8CA0AD;--teal:#35D0A5;--green:#5fbf2f;--blue:#4FA8E8;--amber:#E0A33C;
              display:block;height:100%;background:var(--bg);color:var(--ink);font-family:Inter,Roboto,system-ui,sans-serif;}
        /* Header and tabs stay put at a fixed width on every tab; only the page body
           widens on the map-heavy tabs, so the nav never shifts between tabs. */
        .wrap{padding:16px 20px 60px;}
        .wrap > header, .wrap > nav, #body{max-width:1180px;margin-left:auto;margin-right:auto;}
        .wrap.wide #body{max-width:none;}
        header{display:flex;align-items:center;gap:14px;padding:6px 0 14px;}
        header h1{font-size:18px;font-weight:700;margin:0;}
        .pill{margin-left:auto;font-size:12px;padding:4px 10px;border-radius:999px;background:#13241c;color:var(--teal);border:1px solid #1d3a2c;}
        .pill.run{background:#132a16;color:var(--green);} .pill.err{background:#2a1416;color:#f6a;border-color:#512;}
        nav{display:flex;gap:4px;border-bottom:1px solid var(--line);margin-bottom:16px;}
        nav button{background:none;border:0;color:var(--sub);padding:10px 14px;font-size:14px;cursor:pointer;border-bottom:2px solid transparent;}
        nav button.on{color:var(--ink);border-bottom-color:var(--teal);}
        .grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(230px,1fr));gap:12px;}
        .card{background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:14px;}
        .card h3{margin:0 0 4px;font-size:14px;} .card .sub{color:var(--sub);font-size:12px;}
        .card.click{cursor:pointer;} .card.click:hover{border-color:#35506a;}
        .zrow{display:flex;align-items:center;gap:10px;} .dot{width:9px;height:9px;border-radius:50%;background:#394a57;flex:none;} .dot.on{background:var(--green);}
        .kv{display:flex;justify-content:space-between;font-size:13px;padding:3px 0;gap:10px;} .kv span:last-child{color:var(--sub);text-align:right;}
        .tag{display:inline-block;font-size:11px;padding:1px 7px;border-radius:999px;border:1px solid var(--line);color:var(--sub);margin:4px 4px 0 0;}
        .tag.on{color:var(--amber);border-color:#5a4520;}
        .revs{display:flex;gap:3px;margin-top:6px;} .revs b{font-size:10px;color:var(--sub);width:16px;text-align:center;}
        .revbar{height:18px;border-radius:3px;background:#1d2a33;display:flex;align-items:flex-end;} .revbar i{display:block;width:100%;background:var(--teal);border-radius:3px;}
        table{width:100%;border-collapse:collapse;font-size:13px;} th,td{text-align:left;padding:8px 10px;border-bottom:1px solid var(--line);} th{color:var(--sub);font-weight:600;}
        .muted{color:var(--sub);} .note{color:var(--sub);font-size:12px;margin-top:10px;} .err{background:#2a1416;border:1px solid #512;color:#f6a;padding:10px 12px;border-radius:10px;font-size:13px;}
        .warn{background:#2a2214;border:1px solid #5a4520;color:#f2c879;padding:8px 12px;border-radius:10px;font-size:13px;margin-bottom:10px;}
        .tools{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-bottom:8px;}
        .tools.sub{padding:8px 10px;background:#121a21;border:1px solid var(--line);border-radius:10px;}
        button.b,.tools button{background:#1b242d;border:1px solid var(--line);color:var(--ink);padding:6px 11px;border-radius:8px;font-size:13px;cursor:pointer;}
        .tools button.on{background:#123;border-color:var(--teal);color:var(--teal);}
        .tools button:disabled{opacity:.45;cursor:default;}
        .seg{display:inline-flex;border:1px solid var(--line);border-radius:9px;overflow:hidden;}
        .seg button{border:0 !important;border-radius:0 !important;border-right:1px solid var(--line) !important;}
        .seg button:last-child{border-right:0 !important;}
        .tools .spacer{flex:1;} select,input{background:#1b242d;border:1px solid var(--line);color:var(--ink);padding:6px 8px;border-radius:8px;font-size:13px;}
        .lbl{color:var(--sub);font-size:12px;}
        .save{background:#123a2b !important;border-color:#1d5c43 !important;color:var(--teal) !important;}
        .layers{display:flex;flex-wrap:wrap;gap:8px 18px;align-items:center;margin:0 0 8px;font-size:12px;color:var(--sub);}
        .layers .grp{display:inline-flex;flex-wrap:nowrap;gap:6px;align-items:center;}
        .ws-ctl a{display:flex !important;align-items:center;justify-content:center;color:#2b3640;}
        .ws-ctl a.on{background:#d6f5ec;color:#0b6b52;}
        .ws-mnote{position:absolute;top:10px;left:50%;transform:translateX(-50%);z-index:800;background:#0E1318e6;color:var(--ink);border:1px solid var(--line);border-radius:999px;padding:5px 12px;font-size:12px;pointer-events:none;white-space:nowrap;}
        .ws-mtip{background:#0E1318;color:#fff;border:1px solid #fff5;font:600 12px Inter,Roboto,sans-serif;box-shadow:none;}
        .ws-mtip span{font-weight:400;color:var(--sub);} .ws-mtip::before{display:none;}
        .afrep{background:#121a21;border:1px solid var(--line);border-radius:10px;padding:10px 12px;margin:0 0 8px;font-size:13px;display:flex;gap:12px;align-items:center;}
        .afrep .st{display:flex;flex-wrap:wrap;gap:6px 16px;align-items:center;flex:1;min-width:0;} .afrep .act{display:flex;gap:6px;flex:none;}
        .tgrid{display:grid;grid-template-columns:max-content 84px max-content;gap:8px 10px;align-items:center;margin:10px 0;font-size:13px;} .tout{font-size:13px;} .tgrid .chk{margin:0;} .tgrid input[type=number]{width:100%;box-sizing:border-box;}
        .afrep b{color:var(--ink);} .afrep .sw{display:inline-block;width:10px;height:10px;border-radius:3px;margin-right:6px;vertical-align:-1px;} .afrep .m{color:var(--sub);} .afrep .bad{color:#f2c879;}
        .chip{font-size:12px;padding:4px 10px;border-radius:999px;border:1px solid var(--line);background:#121a21;color:var(--sub);cursor:pointer;}
        .chip.on{color:var(--ink);border-color:#35506a;background:#1a2733;}
        .hint{color:var(--sub);font-size:12px;margin:6px 0;}
        .status{display:flex;flex-wrap:wrap;gap:18px;font-size:13px;margin:0 0 10px;color:var(--sub);} .status b{color:var(--ink);font-weight:600;}
        #lmap{width:100%;height:clamp(460px, calc(100vh - 300px), 1600px);border:1px solid var(--line);border-radius:12px;background:#0b1013;box-sizing:border-box;}
        .hd{width:22px;height:22px;border-radius:50%;background:var(--amber);color:#1b222a;font:700 12px Inter,sans-serif;display:flex;align-items:center;justify-content:center;border:2px solid #1b222a;box-shadow:0 0 0 1px #0007;}
        .hd.sel{border-color:var(--teal);box-shadow:0 0 0 2px var(--teal);}
        .hd.un{background:#5b6670;color:#e8eef2;} .hd.run{background:var(--green);}
        .vtx{width:12px;height:12px;border-radius:50%;background:#0b1013;border:2px solid var(--teal);}
        .rhandle{width:20px;height:20px;border-radius:50%;background:#35D0A5;color:#0b1013;font:700 13px Inter,sans-serif;display:flex;align-items:center;justify-content:center;border:2px solid #0b1013;cursor:grab;box-shadow:0 0 0 1px #0007;}
        .ohandle{width:14px;height:14px;border-radius:50%;background:var(--amber);border:2px solid #1b222a;}
        .ovtx{width:11px;height:11px;border-radius:2px;background:#0b1013;border:2px solid #888;}
        .bvtx{width:11px;height:11px;border-radius:50%;background:#0b1013;border:2px solid var(--blue);}
        .leaflet-container{background:#0b1013;font-family:inherit;}
        .zinfo{margin-top:10px;}
        .yard{display:grid;grid-template-columns:minmax(0,1fr) 300px;gap:14px;align-items:start;}
        .yard #lmap, .yard .ystat{height:clamp(420px, calc(100vh - 250px), 1600px);}
        .ystat{box-sizing:border-box;overflow:auto;padding:14px;}
        @media (max-width:860px){.yard{grid-template-columns:1fr;} .yard .ystat{height:auto;}}
        .ys-head{display:flex;align-items:center;gap:8px;margin-bottom:10px;} .ys-head h3{margin:0;font-size:16px;}
        .actz{background:#121a21;border:1px solid var(--line);border-radius:10px;padding:10px;margin-bottom:12px;}
        .actz .nm{font-size:14px;font-weight:600;margin-bottom:6px;}
        .actz svg{display:block;width:100%;height:auto;}
        .actz .pct{display:flex;align-items:baseline;gap:8px;margin-top:6px;} .actz .pct b{font-size:24px;}
        .actz .bar{height:5px;border-radius:3px;background:#1d2a33;margin:6px 0 4px;overflow:hidden;} .actz .bar i{display:block;height:100%;width:0;background:var(--green);}
        .zline.cur{background:#16251a;}
        .demobar{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin:8px 0 0;}
        .demobar input[type=range]{accent-color:var(--teal);}
        .zline{display:flex;align-items:center;gap:8px;font-size:13px;padding:4px 2px;cursor:pointer;border-radius:6px;} .zline:hover{background:#1d2a33;} .zline span:last-child{margin-left:auto;}
        .zpage{display:grid;grid-template-columns:minmax(260px,360px) 1fr;gap:14px;} @media (max-width:760px){.zpage{grid-template-columns:1fr;}}
        .back{background:none;border:0;color:var(--teal);cursor:pointer;font-size:13px;padding:0;margin-bottom:10px;}
        .field{display:flex;flex-direction:column;gap:4px;margin:10px 0;} .field input[type=text],.field input:not([type]){width:100%;max-width:520px;}
        .chk{display:flex;align-items:center;gap:8px;font-size:13px;margin:10px 0;}
      </style>
      <div class="wrap">
        <header><h1>Watershed</h1><span class="pill" id="state">...</span></header>
        <nav id="nav"></nav>
        <div id="body"></div>
      </div>`;
    this._renderNav();
    this.shadowRoot.getElementById("nav").addEventListener("click", (e) => {
      const b = e.target.closest("button[data-t]"); if (!b) return;
      this._goTab(b.dataset.t);
    });
  }
  _goTab(t) {
    if (t === this._tab) return;
    if (this._tab === "editor" && this._dirty && !confirm("You have unsaved map changes. Leave the editor anyway? (They stay until you reload; Save keeps them.)")) return;
    if ((this._tab === "yard" || this._tab === "editor") && this._lmap) { this._stopAnim(); this._finishShape(true); this._lmap.remove(); this._lmap = null; }
    this._tab = t; if (t !== "zones") this._zonePage = null;
    this._renderNav(); this._renderBody();
  }
  _renderNav() {
    const nav = this.shadowRoot.getElementById("nav"); if (!nav) return;
    const tabs = [["yard", "Yard"], ["zones", "Zones"], ["plan", "Watering plan"], ["editor", "Map editor"]];
    if (!this._settings().hideSchedules) tabs.push(["schedule", "Irrigreen schedules"]);
    tabs.push(["profiles", "Profiles"], ["settings", "Settings"]);
    if (this._tab === "schedule" && this._settings().hideSchedules) this._tab = "yard";
    nav.innerHTML = tabs.map(([k, l]) => `<button data-t="${k}" class="${this._tab === k ? "on" : ""}">${l}</button>`).join("");
  }

  _updateHeader() {
    const st = this.shadowRoot.getElementById("state"); if (!st) return;
    const d = this._data;
    if (this._error) { st.textContent = "Offline"; st.className = "pill err"; return; }
    if (!d) return;
    st.textContent = d.running ? "Watering" : (d.idle ? "Idle" : "Busy"); st.className = "pill" + (d.running ? " run" : "");
  }

  _renderBody() {
    const body = this.shadowRoot.getElementById("body"); if (!body) return;
    const wrap = this.shadowRoot.querySelector(".wrap"); if (wrap) wrap.classList.toggle("wide", this._tab === "yard" || this._tab === "editor");
    if (this._tab !== "yard") this._tickLive(false);
    this._updateHeader();
    if (this._tab === "yard") { this._edit = false; return this._renderMap(body); }
    if (this._tab === "editor") { this._edit = true; return this._renderMap(body); }
    if (this._error && (this._tab === "zones" || this._tab === "schedule")) { body.innerHTML = `<div class="err">${this._esc(this._error)}</div>`; return; }
    if (this._tab === "zones") { body.innerHTML = this._zonePage != null ? this._zoneDetail(this._zonePage) : this._zonesList(); this._wireZones(); }
    else if (this._tab === "plan") { body.innerHTML = this._planPage(); this._wirePlan(); }
    else if (this._tab === "schedule") body.innerHTML = this._schedule();
    else if (this._tab === "profiles") { if (!this._map) { body.innerHTML = `<div class="muted">Loading...</div>`; return; } body.innerHTML = this._profiles(); this._wireProfiles(); }
    else if (this._tab === "settings") { body.innerHTML = this._settingsPage(); this._wireSettings(); }
  }

  /* ---------- zones ---------- */
  /* What this controller actually uses. Editors only offer what's in use; the rest
     is listed in Settings so it can be switched on later (future work). */
  _features() {
    const d = this._data; if (!d) return null;
    const lim = (d.system_info && d.system_info.limits) || {}, ctl = (d.system_info && d.system_info.controller) || {};
    const setups = Math.max(1, ctl.setups || 1);
    const inputs = (d.system_pref && d.system_pref.sensors) || [];
    const typed = (t) => inputs.filter((x) => x && x.type && String(x.type).toLowerCase().includes(t)).length;
    const dash = d.dashboard || {};
    return {
      zones: dash.enabled_zones || [], zoneSlots: (lim.max_digital_zones || 8) * setups,
      valves: (dash.enabled_valves || []).length, valveSlots: (lim.max_valve_zones || 0) * setups,
      masterValve: ((d.system_pref && d.system_pref.master_valve_setup) || []).some((x) => x), masterSlots: lim.max_master_valves || 0,
      rain: inputs.map((x, i) => (x && x.type === "rain" ? i : -1)).filter((i) => i >= 0), rainSlots: lim.max_rain_sensors || 0,
      flow: typed("flow"), flowSlots: lim.max_flow_meters || 0,
      inputsUnused: inputs.filter((x) => !x || !x.type).length, inputs: inputs.length,
      schedules: (d.schedules || []).length, scheduleSlots: lim.max_schedules || 0,
    };
  }
  _rainState() {
    const f = this._features(); if (!f || !f.rain.length) return null;
    const live = (this._data.device_status && this._data.device_status.sensors) || [];
    return f.rain.map((i) => !!(live[i] && live[i].active));
  }
  _zoneMeta(n) {
    const d = this._data || {};
    const z = (d.zones || []).find((x) => x.zone === n) || { zone: n, name: "", status: "off", schedule_revs: [] };
    const p = (d.zone_prefs || {})[String(n)] || null;
    const s = (d.zone_shapes || {})[String(n)] || null;
    return { z, p, s, name: (p && p.name) || z.name || "Zone " + n, running: !!z.is_running };
  }
  _pretty(v, strip) { if (v && PRETTY[v]) return PRETTY[v]; if (!v) return "—"; let t = String(v); if (strip) t = t.replace(new RegExp("^" + strip + "_"), ""); t = t.replace(/_/g, " "); return t.charAt(0).toUpperCase() + t.slice(1); }
  _seedText(p) {
    if (!p || !p.seed_until) return "Off";
    const v = p.seed_until; return v > 1e9 ? "Until " + new Date(v * 1000).toLocaleDateString() : "On (" + v + ")";
  }
  // Longest stored throw for a zone. Irrigreen heads throw 5-30 ft, so anything
  // past 30 ft means the controller's distance units are being read wrong.
  _throwNote(s) {
    if (!s || !s.points || s.points.length < 3) return "";
    const far = Math.max(...s.points.map((q) => q.dist_ft));
    const max = this._maxThrow();
    if (far > 35.5) return `<div class="warn" style="margin:8px 0 0">The longest throw here is ${far.toFixed(1)} ft \u2014 more than any Irrigreen head can reach (35 ft at 80 PSI), so Watershed may be reading the controller's distance units wrong.</div>`;
    if (far > max + 0.5) return `<div class="warn" style="margin:8px 0 0">The longest throw here is ${far.toFixed(1)} ft, past this system's ${max.toFixed(1)} ft maximum. If that's right, raise the maximum throw in Settings.</div>`;
    return "";
  }
  _shapeSvg(s, size) {
    // the controller's outline in head-relative feet; head at centre, max-throw ring.
    // The view grows if a stored point lies past the ring, so an out-of-spec throw shows.
    const far = s && s.points && s.points.length ? Math.max(...s.points.map((q) => q.dist_ft)) : 0;
    const max = this._maxThrow(), R = Math.max(max, far) + 1, k = (size / 2 - 4) / R, c = size / 2;
    const ring = `<circle cx="${c}" cy="${c}" r="${max * k}" fill="none" stroke="#5a4520" stroke-dasharray="3 4"/>`;
    if (!s || !s.points || s.points.length < 3) return `<svg viewBox="0 0 ${size} ${size}" width="${size}" height="${size}">${ring}<circle cx="${c}" cy="${c}" r="4" fill="#E0A33C"/>${size >= 150 ? `<text x="${c}" y="${c + 22}" fill="#8CA0AD" font-size="11" text-anchor="middle">no shape from controller yet</text>` : ""}</svg>`;
    const sd = this._sysDir(), pts = s.points.map((q) => { const a = q.angle_deg * Math.PI / 180; return `${(c + sd * Math.sin(a) * q.dist_ft * k).toFixed(1)},${(c - Math.cos(a) * q.dist_ft * k).toFixed(1)}`; }).join(" ");
    return `<svg viewBox="0 0 ${size} ${size}" width="${size}" height="${size}">${ring}<polygon points="${pts}" fill="#35D0A522" stroke="#35D0A5" stroke-width="1.5"/><line x1="${c}" y1="${c}" x2="${c}" y2="${c - max * k}" stroke="#E0A33C" stroke-width="1" stroke-dasharray="2 3"/><circle cx="${c}" cy="${c}" r="4" fill="#E0A33C"/></svg>`;
  }
  _zonesList() {
    const d = this._data; if (!d) return `<div class="muted">Loading...</div>`;
    const cards = d.zones.map((zz) => {
      const { z, p, s, name, running } = this._zoneMeta(zz.zone);
      const tags = p ? `${p.double_coverage ? '<span class="tag on">Double coverage</span>' : ""}${p.seed_until ? '<span class="tag on">Seeding</span>' : ""}<span class="tag">${this._esc(this._pretty(p.plant))}</span>` : "";
      return `<div class="card click" data-zone="${z.zone}"><div class="zrow"><span class="dot ${running ? "on" : ""}"></span><h3>${z.zone}. ${this._esc(name)}</h3></div>
        <div style="display:flex;gap:12px;align-items:center;margin-top:8px">${this._shapeSvg(s, 84)}
        <div style="flex:1"><div class="kv"><span>Status</span><span>${this._esc(z.status)}</span></div><div class="kv"><span>Water adj</span><span>${p && p.water_adjust != null ? p.water_adjust : z.water_adjust}</span></div>${tags}</div></div></div>`;
    }).join("");
    return `<div class="grid">${cards}</div><div class="note">Click a zone for its page. Live from the controller over your LAN; read-only in this release.</div>`;
  }
  _zoneDetail(n) {
    if (!this._data) return `<div class="muted">Loading...</div>`;
    const { z, p, s, name, running } = this._zoneMeta(n);
    const row = (k, v) => `<div class="kv"><span>${k}</span><span>${v}</span></div>`;
    const hide = this._settings().hideSchedules;
    const mx = Math.max(1, ...(z.schedule_revs || [0]));
    const live = (this._data.schedules || []).map((x) => x.name);
    const bars = (z.schedule_revs || []).map((r, i) => ({ r, nm: "ABCDEFGH"[i] })).filter((b) => live.includes(b.nm))
      .map((b) => `<div style="flex:1;max-width:60px"><div class="revbar"><i style="height:${Math.round((b.r / mx) * 100)}%"></i></div><b>${b.nm}</b></div>`).join("");
    const pts = s && s.points ? s.points.length : 0;
    const maxR = pts ? Math.max(...s.points.map((q) => q.dist_ft)).toFixed(1) + " ft" : "—";
    const zones = Object.keys((this._data.zone_prefs || {})).length ? this._data.zones.map((x) => x.zone) : [];
    const i = zones.indexOf(n), prev = i > 0 ? zones[i - 1] : null, next = i >= 0 && i < zones.length - 1 ? zones[i + 1] : null;
    return `<div style="display:flex;align-items:center;gap:12px"><button class="back" data-zback="1">← All zones</button><span class="spacer" style="flex:1"></span>
        ${prev != null ? `<button class="back" data-zone="${prev}">‹ Zone ${prev}</button>` : ""}${next != null ? `<button class="back" data-zone="${next}">Zone ${next} ›</button>` : ""}</div>
      <div class="zrow" style="margin-bottom:12px"><span class="dot ${running ? "on" : ""}"></span><h2 style="margin:0;font-size:18px">${n}. ${this._esc(name)}</h2><span class="muted" style="font-size:13px">${this._esc(z.status)}</span></div>
      <div class="zpage">
        <div class="card"><h3>Shape</h3><div class="sub">Stored on the controller; head at centre, dashed ring = ${this._maxThrow().toFixed(1)} ft (this system's maximum throw), dotted line = the head's zero direction. If this outline is a mirror image of the same zone in the Irrigreen app, switch <b>Zone shapes</b> in Settings.</div>
          <div style="display:flex;justify-content:center;margin:10px 0">${this._shapeSvg(s, 300)}</div>
          ${row("Points", pts ? pts + " / " + MAX_POINTS : "—")}${row("Longest throw", maxR)}${row("Start angle", p && p.start_angle_deg != null ? p.start_angle_deg + "°" : "—")}${this._throwNote(s)}</div>
        <div>
          <div class="card" style="margin-bottom:12px"><h3>Settings</h3><div class="sub">From the controller (change them in the Irrigreen app for now).</div>
            ${p ? row("Double coverage", p.double_coverage ? "On" : "Off") + row("Seeding", this._esc(this._seedText(p))) + row("Water adjust", p.water_adjust != null ? p.water_adjust : "—")
              + row("Plant", this._esc(this._pretty(p.plant))) + row("Soil", this._esc(this._pretty(p.soil, "soil"))) + row("Sun", this._esc(this._pretty(p.sun, "sun")))
              + row("Flow restrictor", p.has_flow_restrictor ? "Yes" : "No") : `<div class="muted" style="margin-top:8px">Zone settings not read yet (they refresh every 15 minutes).</div>`}</div>
          ${this._controlCard(n)}
          ${hide || !bars ? "" : `<div class="card" style="margin-bottom:12px"><h3>Irrigreen schedules</h3><div class="sub">Passes per controller schedule.</div><div class="revs" style="max-width:240px">${bars}</div></div>`}
          ${this._runHistoryCard(n)}
          <div class="card"><h3>Water usage</h3><div class="sub">Not measured yet — needs a flow figure per pass; arrives with the usage/cost work.</div></div>
        </div>
      </div>`;
  }
  _wireZones() {
    const body = this.shadowRoot.getElementById("body"); if (!body) return;
    body.querySelectorAll("[data-zone]").forEach((el) => el.addEventListener("click", () => { this._zonePage = parseInt(el.dataset.zone, 10); this._renderBody(); }));
    const b = body.querySelector("[data-zback]"); if (b) b.addEventListener("click", () => { this._zonePage = null; this._renderBody(); });
    body.querySelectorAll("[data-run]").forEach((el) => el.addEventListener("click", (ev) => { ev.stopPropagation(); this._runZone(parseInt(el.dataset.run, 10)); }));
    const sb = body.querySelector("[data-stop]"); if (sb) sb.addEventListener("click", (ev) => { ev.stopPropagation(); this._stopAll(); });
  }

  /* ---------- watering control (gated; see control.py) ---------- */
  _control() { return (this._data && this._data.control) || { status: "disabled", enabled: false, dry_run: true }; }
  _controlBadge() {
    const c = this._control();
    const map = { disabled: ["Control off", "#8CA0AD", "#13241c", "#1d3a2c"],
                  "dry-run": ["Dry run", "#f2c879", "#2a2214", "#5a4520"],
                  live: ["Live", "#52d07a", "#132a16", "#1d5c43"] };
    const [label, col, bg, bd] = map[c.status] || map.disabled;
    return `<span class="pill" style="margin-left:8px;color:${col};background:${bg};border-color:${bd}">${label}</span>`;
  }
  _controlCard(n) {
    const c = this._control();
    const msg = this._ctlMsg ? `<div class="${this._ctlMsg.ok ? "note" : "warn"}" style="margin-top:8px">${this._esc(this._ctlMsg.text)}</div>` : "";
    let inner;
    if (!c.enabled) {
      inner = `<div class="muted" style="margin-top:8px">Watering control is off. Turn it on in the integration's options (Settings → Devices &amp; Services → Watershed → Configure), then reload.</div>`;
    } else {
      const dry = c.dry_run ? `<div class="warn" style="margin:8px 0">Dry run: commands are logged in Home Assistant, not sent to the controller. Clear <b>Dry run</b> in options to go live.</div>` : "";
      const dis = this._ctlBusy ? "disabled" : "";
      inner = `${dry}<div style="display:flex;gap:8px;margin-top:8px">
        <button class="b save" data-run="${n}" ${dis}>Run now</button>
        <button class="b" data-stop="1" style="border-color:#512;color:#f6a" ${dis}>Stop</button></div>`;
    }
    return `<div class="card" style="margin-bottom:12px"><h3>Control${this._controlBadge()}</h3>
      <div class="sub">Run or stop this zone on the controller over your LAN.</div>${inner}${msg}</div>`;
  }
  async _runZone(n) {
    this._ctlBusy = true; this._ctlMsg = null; this._renderBody();
    try {
      const r = await this._hass.connection.sendMessagePromise({ type: "watershed/run_zone", zone: n });
      const how = r.accepted ? "sent to the controller" : (r.detail === "dry-run" ? "logged (dry run)" : "not accepted" + (r.detail ? " — " + r.detail : ""));
      this._ctlMsg = { ok: !!(r.accepted || r.detail === "dry-run"), text: `Zone ${n}: run ${how}.` };
    } catch (e) { this._ctlMsg = { ok: false, text: this._wsErr(e) }; }
    this._ctlBusy = false; this._renderBody();
  }
  async _stopAll() {
    this._ctlBusy = true; this._ctlMsg = null; this._renderBody();
    try {
      const r = await this._hass.connection.sendMessagePromise({ type: "watershed/stop" });
      this._ctlMsg = { ok: !!(r.accepted || r.detail === "dry-run"),
        text: r.detail === "dry-run" ? "Stop logged (dry run)." : (r.accepted ? "Stop sent to the controller." : "Stop not accepted" + (r.detail ? " — " + r.detail : "")) };
    } catch (e) { this._ctlMsg = { ok: false, text: this._wsErr(e) }; }
    this._ctlBusy = false; this._renderBody();
  }
  _wsErr(e) {
    if (e && e.code === "control_disabled") return e.message || "Watering control is off — enable it in the integration's options.";
    return (e && e.message) ? e.message : "Command failed.";
  }

  /* ---------- watering plan (scheduling config; see plan.py) ---------- */
  async _loadSchedule() {
    try { const r = await this._hass.connection.sendMessagePromise({ type: "watershed/get_schedule" }); this._sched = r.schedule; }
    catch (e) { this._sched = JSON.parse(JSON.stringify(DEFAULT_SCHED)); }
    await this._loadPreview();
    if (this._tab === "plan") this._renderBody();
  }
  async _loadPreview() {
    try { this._preview = await this._hass.connection.sendMessagePromise({ type: "watershed/schedule_preview" }); }
    catch (e) { this._preview = null; }
  }
  _sec(s) { s = Math.max(0, Math.round(s)); const m = Math.floor(s / 60); return m + ":" + String(s % 60).padStart(2, "0"); }
  _hm(iso) { return iso && iso.length >= 16 ? iso.slice(11, 16) : (iso || ""); }
  _planPage() {
    if (!this._data) return `<div class="muted">Loading...</div>`;
    if (!this._sched) { this._loadSchedule(); return `<div class="muted">Loading plan...</div>`; }
    const s = this._sched, a = s.allowed || {};
    const per = (p, l) => `<label style="margin-right:14px"><input type="radio" name="period" value="${p}" ${s.period === p ? "checked" : ""}> ${l}</label>`;
    const ruleOpts = RULE_LABELS.map(([v, l]) => `<option value="${v}" ${a.rule === v ? "selected" : ""}>${l}</option>`).join("");
    const wd = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((n, i) => `<label style="margin-right:10px"><input type="checkbox" data-wd="${i}" ${(a.weekdays || []).includes(i) ? "checked" : ""}> ${n}</label>`).join("");
    const wdBlock = a.rule === "weekdays" ? `<div style="margin-top:8px">${wd}</div>` : "";
    const ivBlock = a.rule === "interval" ? `<div style="margin-top:8px">Every <input type="number" id="interval" min="1" value="${a.interval || 1}" style="width:60px"> days, starting <input type="date" id="anchor" value="${a.anchor || ""}"></div>` : "";
    const wins = (s.windows || []).map((w, i) => `<div class="winrow" data-wi="${i}" style="display:flex;gap:8px;align-items:center;margin-top:6px"><input type="time" data-wstart value="${w.start}"><span class="muted">to</span><input type="time" data-wend value="${w.end}"><button class="b" data-wdel="${i}" style="border-color:#512;color:#f6a">Remove</button></div>`).join("");
    const zrows = this._data.zones.map((z) => { const zc = (s.zones || {})[String(z.zone)] || {}; const nm = zc.name || this._zoneMeta(z.zone).name;
      return `<tr data-zrow="${z.zone}"><td style="padding:4px 8px 4px 0">${z.zone}. ${this._esc(nm)}</td>
        <td style="padding:4px 8px"><input type="number" min="0" data-zf="passes" value="${zc.passes || 0}" style="width:60px"></td>
        <td style="padding:4px 8px"><input type="number" min="0" step="5" data-zf="pass_seconds" value="${zc.pass_seconds || 0}" style="width:80px"></td>
        <td style="padding:4px 8px"><input type="number" data-zf="priority" value="${zc.priority || 0}" style="width:60px"></td></tr>`; }).join("");
    const ctl = this._control();
    const gate = ctl.enabled ? "" : `<div class="warn" style="margin-bottom:12px">This plan is saved, but scheduled watering only runs once you enable watering control in the integration's options. Until then it's planning only.</div>`;
    return `<h2 style="font-size:18px;margin:0 0 4px">Watering plan</h2>
      <div class="note" style="margin:0 0 12px">Watershed waters in passes (one sweep of a head). Set how many passes each zone needs per period and how long one pass takes, the days watering is allowed, and the time windows. The plan finishes each window as close to its end as possible and carries anything unfinished to the next allowed day.</div>
      ${gate}
      <div class="zpage">
        <div>
          <div class="card" style="margin-bottom:12px"><h3>Period</h3><div class="sub">The cycle each zone's pass goal is counted over.</div>
            <div style="margin-top:8px">${per("day", "Day")}${per("week", "Week")}${per("month", "Month")}</div></div>
          <div class="card" style="margin-bottom:12px"><h3>Allowed days</h3><div class="sub">Watering restrictions.</div>
            <div style="margin-top:8px"><select id="rule">${ruleOpts}</select></div>${wdBlock}${ivBlock}</div>
          <div class="card"><h3>Time windows</h3><div class="sub">When watering may run on an allowed day.</div>${wins}
            <button class="b" id="winadd" style="margin-top:8px">Add window</button></div>
        </div>
        <div>
          <div class="card" style="margin-bottom:12px"><h3>Per-zone goals</h3><div class="sub">Passes per period, seconds per pass, and priority (lower runs first).</div>
            <table style="margin-top:8px;border-collapse:collapse"><tr class="muted" style="font-size:12px"><td>Zone</td><td style="padding:0 8px">Passes</td><td style="padding:0 8px">Sec/pass</td><td style="padding:0 8px">Priority</td></tr>${zrows}</table></div>
          <div style="display:flex;gap:8px;align-items:center;margin-bottom:12px"><button class="b save" id="plansave">${this._planMsg || "Save plan"}</button></div>
          ${this._previewPanel()}
        </div>
      </div>`;
  }
  _previewPanel() {
    const p = this._preview; if (!p) return `<div class="card"><h3>Preview</h3><div class="muted" style="margin-top:8px">Save the plan to see today's schedule.</div></div>`;
    const f = p.forecast;
    const status = f.on_track ? `<span class="pill run" style="margin-left:8px">On track</span>` : `<span class="pill err" style="margin-left:8px">Short ${this._sec(f.short_seconds)}</span>`;
    const wins = p.windows_today.length ? p.windows_today.map((w) => `${this._hm(w.start)}–${this._hm(w.end)}`).join(", ") : (p.allowed_today ? "none left today" : "not an allowed day");
    const rows = p.assignments.length ? p.assignments.map((a) => `<div class="kv"><span>${this._hm(a.start)} · Zone ${a.zone} ${this._esc(a.name)}</span><span>${this._sec(a.seconds)}</span></div>`).join("")
      : `<div class="muted" style="margin-top:8px">Nothing scheduled in the remaining windows today.</div>`;
    const carry = p.carry_passes ? `<div class="sub" style="margin-top:8px">${p.carry_passes} pass${p.carry_passes === 1 ? "" : "es"} carry to the next allowed day.</div>` : "";
    return `<div class="card"><h3>Today${status}</h3><div class="sub">Windows today: ${this._esc(wins)}.</div><div style="margin-top:8px">${rows}</div>${carry}</div>`;
  }
  _collectPlan() {
    const r = this.shadowRoot.getElementById("body"); const q = (s) => r.querySelector(s), qa = (s) => Array.from(r.querySelectorAll(s));
    const period = (q('input[name="period"]:checked') || {}).value || "week";
    const rule = (q("#rule") || {}).value || "all";
    const weekdays = qa("[data-wd]").filter((c) => c.checked).map((c) => parseInt(c.dataset.wd, 10));
    const interval = parseInt(((q("#interval") || {}).value) || "1", 10);
    const anchor = ((q("#anchor") || {}).value) || null;
    const windows = qa(".winrow").map((row) => ({ start: row.querySelector("[data-wstart]").value, end: row.querySelector("[data-wend]").value }));
    const zones = {};
    qa("[data-zrow]").forEach((tr) => { const z = tr.dataset.zrow; const g = (f) => (tr.querySelector(`[data-zf="${f}"]`) || {}).value;
      const prev = (this._sched.zones || {})[z] || {};
      zones[z] = { name: prev.name || this._zoneMeta(parseInt(z, 10)).name, passes: parseInt(g("passes") || "0", 10), pass_seconds: parseFloat(g("pass_seconds") || "0"), priority: parseInt(g("priority") || "0", 10) };
    });
    return { period, allowed: { rule, weekdays, interval, anchor }, windows, zones };
  }
  _wirePlan() {
    const body = this.shadowRoot.getElementById("body"); if (!body || !this._sched) return;
    const rule = body.querySelector("#rule");
    if (rule) rule.addEventListener("change", () => { this._sched = this._collectPlan(); this._renderBody(); });
    const add = body.querySelector("#winadd");
    if (add) add.addEventListener("click", () => { this._sched = this._collectPlan(); (this._sched.windows = this._sched.windows || []).push({ start: "20:00", end: "22:00" }); this._renderBody(); });
    body.querySelectorAll("[data-wdel]").forEach((b) => b.addEventListener("click", () => { this._sched = this._collectPlan(); this._sched.windows.splice(parseInt(b.dataset.wdel, 10), 1); this._renderBody(); }));
    const save = body.querySelector("#plansave");
    if (save) save.addEventListener("click", () => this._savePlan());
  }
  async _savePlan() {
    this._sched = this._collectPlan();
    this._planMsg = "Saving..."; const b = this.shadowRoot.getElementById("plansave"); if (b) b.textContent = this._planMsg;
    try {
      const r = await this._hass.connection.sendMessagePromise({ type: "watershed/save_schedule", schedule: this._sched });
      this._sched = r.schedule; this._planMsg = "Saved";
      await this._loadPreview();
    } catch (e) { this._planMsg = (e && e.code === "unauthorized") ? "Need admin to save" : "Save failed"; }
    this._renderBody();
    setTimeout(() => { this._planMsg = ""; if (this._tab === "plan") { const bb = this.shadowRoot.getElementById("plansave"); if (bb) bb.textContent = "Save plan"; } }, 2500);
  }

  _schedule() {
    const d = this._data; if (!d) return `<div class="muted">Loading...</div>`;
    const rows = d.schedules.map((s) => `<tr><td>${this._esc(s.name)}</td><td>${this._esc(s.type)}</td><td>${this._esc(s.start_time)}</td><td>${this._esc(s.duration)}</td><td>${s.enabled ? "on" : "<span class='muted'>off</span>"}</td></tr>`).join("");
    return `<table><thead><tr><th>Name</th><th>Type</th><th>Start</th><th>Duration</th><th>Enabled</th></tr></thead><tbody>${rows || '<tr><td colspan="5" class="muted">No schedules on the controller.</td></tr>'}</tbody></table>
      <div class="note">These are the routines stored on the controller (up to ${d.system_info.limits.max_schedules}). If Watershed will run your watering, turn them off in the Irrigreen app and hide this tab in Settings.</div>`;
  }

  /* ---------- settings ---------- */
  _settingsPage() {
    if (!this._map) return `<div class="muted">Loading...</div>`;
    const st = this._settings(), sat = this._map.satellite || {}, d = this._data;
    const ids = d ? (this._showIds
      ? `<div class="kv"><span>Controller ID</span><span>${this._esc(d.controller_id)}</span></div><div class="kv"><span>Firmware</span><span>${this._esc((d.system_info.controller || {}).version || "?")}</span></div><div class="kv"><span>Address</span><span>${this._esc(d.host)}</span></div><button class="b" id="hideids" style="margin-top:8px">Hide</button>`
      : `<div class="sub">Hidden so it stays out of screenshots.</div><button class="b" id="showids" style="margin-top:8px">Show controller details</button>`) : `<div class="muted">Not connected.</div>`;
    return `<div class="card" style="margin-bottom:12px"><h3>Map</h3>
        <div class="field"><span class="lbl">Default base map</span><select id="s_base"><option value="osm">Streets (OpenStreetMap)</option><option value="esri">Satellite (Esri)</option><option value="custom">Satellite (custom URL)</option></select></div>
        <div class="field"><span class="lbl">Custom satellite tile URL &mdash; use {z} {x} {y}, and {key} where your key goes</span><input id="s_url" placeholder="https://.../{z}/{x}/{y}?key={key}" value="${this._esc(sat.url || "")}"></div>
        <div class="field"><span class="lbl">Key for the custom URL (stored in Home Assistant only)</span><input id="s_key" type="password" style="max-width:280px" value="${this._esc(sat.key || "")}"></div>
      </div>
      <div class="card" style="margin-bottom:12px"><h3>Irrigreen schedules</h3>
        <label class="chk"><input type="checkbox" id="s_hide" ${st.hideSchedules ? "checked" : ""}> Hide the controller's own schedules in Watershed</label>
        <div class="sub">For when Watershed runs your watering. Nothing on the controller changes; if a schedule there is switched on, Watershed still warns you so you don't water twice.</div>
      </div>
      <div class="card" style="margin-bottom:12px"><h3>Maximum throw</h3>
        <div class="sub">How far your heads can reach. Auto-layout plans to it, the map editor rings it, and zone pages check stored shapes against it.</div>
        <div class="tgrid">
          <label class="chk" for="s_tm_psi"><input type="radio" id="s_tm_psi" name="s_tm" value="psi" ${st.throwMode === "ft" ? "" : "checked"}> From water pressure</label>
          <input type="number" id="s_psi" min="40" max="80" step="1" value="${this._esc(String(st.psi))}" aria-label="Water pressure in PSI"><span>PSI</span>
          <label class="chk" for="s_tm_ft"><input type="radio" id="s_tm_ft" name="s_tm" value="ft" ${st.throwMode === "ft" ? "checked" : ""}> Measured in my yard</label>
          <input type="number" id="s_ft" min="5" max="40" step="0.5" value="${this._esc(String(st.throwFt))}" aria-label="Measured maximum throw in feet"><span>ft</span>
        </div>
        <div class="tout">Maximum throw: <b id="s_maxout"></b></div>
        <div class="sub" style="margin-top:6px">Irrigreen's chart: 25 ft at 40 PSI, 30 ft at 60, 35 ft at 80 (heads are rated for 40\u201380 PSI). It assumes at least 8 gallons a minute at the head; with less flow, throws top out around 15\u201320 ft, so a measured figure is better. Each head reports its pressure while watering (the controller's diagnostics).</div>
      </div>
      <div class="card" style="margin-bottom:12px"><h3>Zone shapes</h3>
        <div class="sub">Which way the controller's stored shapes turn. To check, compare a lopsided zone's outline on its zone page with the same zone in the Irrigreen app: if Watershed's is a mirror image, choose the other setting. Heads you've already lined up keep their current look.</div>
        <label class="chk"><input type="radio" name="s_dir" value="cw" ${st.shapeCCW ? "" : "checked"}> Clockwise</label>
        <label class="chk"><input type="radio" name="s_dir" value="ccw" ${st.shapeCCW ? "checked" : ""}> Counter-clockwise</label>
      </div>
      <div class="card" style="margin-bottom:12px" id="backupcard"><h3>Master backup</h3><div class="muted">Checking\u2026</div></div>
      ${this._featuresCard()}
      <div class="card" style="margin-bottom:12px"><h3>Controller</h3>${ids}</div>
      <button class="b save" id="setsave">${this._saveMsg || "Save settings"}</button>`;
  }
  async _loadBackupCard() {
    const el = this.shadowRoot.getElementById("backupcard"); if (!el) return;
    let b = null;
    try { b = await this._hass.connection.sendMessagePromise({ type: "watershed/backup_summary" }); } catch (e) { b = null; }
    if (!this.shadowRoot.getElementById("backupcard")) return;
    if (!b || !b.exists) {
      el.innerHTML = `<h3>Master backup</h3><div class="sub">Not taken yet. Watershed saves one automatically from the controller's original settings the first time it connects; if the controller was busy it retries every 15 minutes.</div>`;
      return;
    }
    const when = b.captured_at ? new Date(b.captured_at).toLocaleString() : "\u2014";
    const row = (k, v) => `<div class="kv"><span>${k}</span><span>${v}</span></div>`;
    el.innerHTML = `<h3>Master backup</h3>
      <div class="sub">A copy of the controller's original zones and settings, taken automatically the first time Watershed connected. It is kept permanently: Watershed never changes or deletes it, even if you remove the integration.</div>
      <div style="margin-top:8px">${row("Taken", this._esc(when))}${row("Firmware at the time", this._esc(b.firmware || "?"))}${row("Contents", `${b.zones} zones, ${b.zone_settings} zone settings, ${b.zone_shapes} zone shapes, ${b.schedules} schedules, system settings`)}${row("Checksum", `<code>${this._esc(b.sha256)}</code>`)}</div>
      <div class="sub" style="margin-top:8px">Restore to controller: arrives with the control features. Until then Watershed never writes to the controller, so there is nothing on it to revert.</div>
      <button class="b" id="dlbackup" style="margin-top:10px">Download a copy</button> <span class="muted" id="dlmsg" style="font-size:12px"></span>`;
    el.querySelector("#dlbackup").addEventListener("click", async () => {
      const msg = el.querySelector("#dlmsg");
      try {
        const full = await this._hass.connection.sendMessagePromise({ type: "watershed/backup_download" });
        const url = URL.createObjectURL(new Blob([JSON.stringify(full, null, 2)], { type: "application/json" }));
        const a = document.createElement("a"); a.href = url; a.download = `watershed-master-backup-${(full.captured_at || "").slice(0, 10)}.json`;
        this.shadowRoot.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 5000);
        msg.textContent = "Downloaded. Keep it somewhere safe; it contains your controller's settings.";
      } catch (e) { msg.textContent = (e && e.code === "unauthorized") ? "Only Home Assistant admins can download it." : "Download failed."; }
    });
  }
  _featuresCard() {
    const f = this._features(); if (!f) return "";
    const used = [], unused = [];
    const add = (inUse, a, b) => (inUse ? used : unused).push(inUse ? a : b);
    used.push(`Irrigreen heads: ${f.zones.length} of ${f.zoneSlots} zone slots`);
    if (f.zoneSlots > f.zones.length) unused.push(`${f.zoneSlots - f.zones.length} more Irrigreen zone slots`);
    if (f.valveSlots) add(f.valves > 0, `Valve zones: ${f.valves} of ${f.valveSlots}`, `Valve zones (drip or standard valves): up to ${f.valveSlots}`);
    if (f.masterSlots) add(f.masterValve, "Master valve", "Master valve");
    if (f.rainSlots) add(f.rain.length > 0, `Rain/freeze sensor on input ${f.rain.map((i) => i + 1).join(", ")}`, `Rain sensor: up to ${f.rainSlots}`);
    if (f.flowSlots) add(f.flow > 0, `Flow meter: ${f.flow}`, `Flow meter (measures real water use): up to ${f.flowSlots}`);
    if (f.inputsUnused) unused.push(`${f.inputsUnused} of ${f.inputs} sensor inputs not set up`);
    const li = (a) => a.map((x) => `<li>${this._esc(x)}</li>`).join("");
    return `<div class="card" style="margin-bottom:12px"><h3>Controller features</h3>
      <div class="sub">Watershed only shows what your controller is set up to use. The rest is listed here; support for using it is planned.</div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-top:8px;font-size:13px">
        <div><b>In use</b><ul style="margin:6px 0 0 18px;padding:0">${li(used)}</ul></div>
        <div><b>Available, not used</b><ul style="margin:6px 0 0 18px;padding:0;color:var(--sub)">${unused.length ? li(unused) : "<li>Nothing \u2014 everything is in use</li>"}</ul></div>
      </div></div>`;
  }
  _wireSettings() {
    const r = this.shadowRoot;
    const base = r.getElementById("s_base"); if (!base) { const s = r.getElementById("showids"); if (s) s.addEventListener("click", () => { this._showIds = true; this._renderBody(); }); return; }
    base.value = (this._map.satellite || {}).layer || "osm";
    this._loadBackupCard();
    const si = r.getElementById("showids"); if (si) si.addEventListener("click", () => { this._showIds = true; this._renderBody(); });
    const hi = r.getElementById("hideids"); if (hi) hi.addEventListener("click", () => { this._showIds = false; this._renderBody(); });
    const showMax = () => {           // live: what the chosen setting works out to
      const out = r.getElementById("s_maxout"); if (!out) return;
      const ft = (r.querySelector('input[name="s_tm"]:checked') || {}).value === "ft";
      const v = parseFloat(r.getElementById(ft ? "s_ft" : "s_psi").value);
      out.textContent = ft ? (v >= 5 && v <= 40 ? v.toFixed(1) + " ft" : "5\u201340 ft")
                           : (v >= 40 && v <= 80 ? throwFromPsi(v).toFixed(1) + " ft at " + v + " PSI" : "enter 40\u201380 PSI");
    };
    ["s_psi", "s_ft"].forEach((id) => r.getElementById(id).addEventListener("input", showMax));
    r.querySelectorAll('input[name="s_tm"]').forEach((x) => x.addEventListener("change", showMax));
    showMax();
    r.getElementById("setsave").addEventListener("click", () => {
      this._map.satellite.layer = base.value;
      this._map.satellite.url = r.getElementById("s_url").value.trim();
      this._map.satellite.key = r.getElementById("s_key").value.trim();
      this._map.settings.hideSchedules = r.getElementById("s_hide").checked;
      const tm = (r.querySelector('input[name="s_tm"]:checked') || {}).value === "ft" ? "ft" : "psi";
      const psi = parseFloat(r.getElementById("s_psi").value), ftv = parseFloat(r.getElementById("s_ft").value);
      if (tm === "psi" && !(psi >= 40 && psi <= 80)) { alert("Water pressure must be between 40 and 80 PSI \u2014 the range Irrigreen heads are rated for."); return; }
      if (tm === "ft" && !(ftv >= 5 && ftv <= 40)) { alert("Maximum throw must be between 5 and 40 ft."); return; }
      this._map.settings.throwMode = tm;
      if (psi >= 40 && psi <= 80) this._map.settings.psi = psi;
      if (ftv >= 5 && ftv <= 40) this._map.settings.throwFt = ftv;
      const ccw = (r.querySelector('input[name="s_dir"]:checked') || {}).value === "ccw";
      if (ccw !== !!this._map.settings.shapeCCW) {
        // heads already lined up (by Fit shape / Auto-fit, or flipped by hand) keep their
        // look; the rest take the new convention
        for (const h of this._map.heads) if (h.calibrated || h.reverse === true) h.reverse = !h.reverse;
        this._map.settings.shapeCCW = ccw;
      }
      this._renderNav(); this._saveMap();
    });
  }
  _activeName() {
    const p = (this._map.profiles || []).find((x) => x.id === this._map.activeProfile);
    return p ? p.name : "(working set \u2014 unsaved)";
  }
  _profiles() {
    const profs = this._map.profiles || [];
    const zcount = Object.values(this._map.zones || {}).filter((z) => z && z.length >= 3).length;
    const rows = profs.length ? profs.map((p) => {
      const n = Object.values(p.zones || {}).filter((z) => z && z.length >= 3).length;
      const active = p.id === this._map.activeProfile;
      return `<tr>
        <td>${this._esc(p.name)} ${active ? '<span class="muted">(active)</span>' : ""}</td>
        <td>${n} zones</td>
        <td style="text-align:right">
          <button data-act="load" data-id="${p.id}">Load</button>
          <button data-act="update" data-id="${p.id}">Update</button>
          <button data-act="rename" data-id="${p.id}">Rename</button>
          <button data-act="delete" data-id="${p.id}">Delete</button>
        </td></tr>`;
    }).join("") : `<tr><td colspan="3" class="muted">No profiles yet. Shape your zones on the map, then save them as a profile.</td></tr>`;
    return `<div class="card" style="margin-bottom:14px">
        <h3>Zone-shape profiles</h3>
        <div class="sub">Swappable sets of zone shapes \u2014 "summer", "new sod", "beds only". The map shows the <b>working set</b>; save it as a profile, and load a profile back into the map any time. Heads, boundary and obstacles stay fixed.</div>
        <div style="margin-top:10px"><b>Working set:</b> ${zcount} zones &nbsp; <span class="muted">active profile: ${this._esc(this._activeName())}</span></div>
        <div style="margin-top:10px"><button id="saveas" class="save">Save working set as new profile</button></div>
      </div>
      <table><thead><tr><th>Profile</th><th>Zones</th><th></th></tr></thead><tbody>${rows}</tbody></table>`;
  }
  _wireProfiles() {
    const body = this.shadowRoot.getElementById("body"); if (!body) return;
    const sa = body.querySelector("#saveas");
    if (sa) sa.addEventListener("click", () => this._saveAsProfile());
    body.querySelectorAll("button[data-act]").forEach((b) => b.addEventListener("click", () => {
      const id = b.dataset.id;
      if (b.dataset.act === "load") this._loadProfile(id);
      else if (b.dataset.act === "update") this._updateProfile(id);
      else if (b.dataset.act === "rename") this._renameProfile(id);
      else if (b.dataset.act === "delete") this._deleteProfile(id);
    }));
  }
  _copyZones(z) { return JSON.parse(JSON.stringify(z || {})); }
  _saveAsProfile() {
    const name = (prompt("Name this profile (e.g. Summer, New sod, Beds only):") || "").trim();
    if (!name) return;
    const id = "p" + Date.now().toString(36);
    this._map.profiles.push({ id, name, zones: this._copyZones(this._map.zones) });
    this._map.activeProfile = id; this._saveMap(); this._renderBody();
  }
  _updateProfile(id) {
    const p = this._map.profiles.find((x) => x.id === id); if (!p) return;
    if (!confirm(`Overwrite "${p.name}" with the current working set?`)) return;
    p.zones = this._copyZones(this._map.zones); this._map.activeProfile = id; this._saveMap(); this._renderBody();
  }
  _loadProfile(id) {
    const p = this._map.profiles.find((x) => x.id === id); if (!p) return;
    this._map.zones = this._copyZones(p.zones); this._map.activeProfile = id; this._selZone = null;
    this._saveMap(); this._sub = "zones"; this._goTab("editor");
  }
  _renameProfile(id) {
    const p = this._map.profiles.find((x) => x.id === id); if (!p) return;
    const name = (prompt("Rename profile:", p.name) || "").trim(); if (!name) return;
    p.name = name; this._saveMap(); this._renderBody();
  }
  _deleteProfile(id) {
    const p = this._map.profiles.find((x) => x.id === id); if (!p) return;
    if (!confirm(`Delete profile "${p.name}"? (The working set on the map is unchanged.)`)) return;
    this._map.profiles = this._map.profiles.filter((x) => x.id !== id);
    if (this._map.activeProfile === id) this._map.activeProfile = null;
    this._saveMap(); this._renderBody();
  }

  /* ---------------- MAP (Leaflet) ---------------- */
  _homeLatLng() {
    const c = this._map && this._map.center;
    if (c && typeof c.lat === "number") return [c.lat, c.lng];
    const h = this._map && this._map.heads[0];
    if (h) return [h.lat, h.lng];
    const cfg = this._hass && this._hass.config;
    if (cfg && typeof cfg.latitude === "number") return [cfg.latitude, cfg.longitude];
    return [42.36, -71.06];
  }
  _toFeet(lat, lng) {
    const a = this._anchor; const dy = (lat - a[0]) * M_PER_DEG * FT_PER_M;
    const dx = (lng - a[1]) * M_PER_DEG * Math.cos(a[0] * Math.PI / 180) * FT_PER_M;
    return { x: dx, y: dy };
  }
  _toLatLng(x, y) {
    const a = this._anchor; const lat = a[0] + (y / FT_PER_M) / M_PER_DEG;
    const lng = a[1] + (x / FT_PER_M) / (M_PER_DEG * Math.cos(a[0] * Math.PI / 180));
    return { lat: +lat.toFixed(7), lng: +lng.toFixed(7) };
  }

  _dest(lat, lng, bearingDeg, distFt) {
    const br = bearingDeg * Math.PI / 180;
    const dN = Math.cos(br) * distFt / FT_PER_M, dE = Math.sin(br) * distFt / FT_PER_M;
    return { lat: lat + dN / M_PER_DEG, lng: lng + dE / (M_PER_DEG * Math.cos(lat * Math.PI / 180)) };
  }
  _bearing(fromLat, fromLng, toLat, toLng) {
    const dN = (toLat - fromLat) * M_PER_DEG;
    const dE = (toLng - fromLng) * M_PER_DEG * Math.cos(fromLat * Math.PI / 180);
    let b = Math.atan2(dE, dN) * 180 / Math.PI; if (b < 0) b += 360;
    return +b.toFixed(1);
  }

  async _renderMap(body) {
    if (!this._map) { body.innerHTML = `<div class="muted">Loading map...</div>`; return; }
    if (!this._edit) {
      body.innerHTML = `<div class="layers" id="layers"></div>
        <div class="yard"><div><div id="lmap"></div><div class="demobar" id="demobar"></div><div class="zinfo" id="zinfo"></div></div>
        <div class="card ystat" id="status"></div></div>`;
    } else {
      body.innerHTML = `<div id="tb"></div><div class="layers" id="layers"></div><div class="hint" id="hint"></div><div id="afreport"></div><div id="lmap"></div>
        <div class="note">Your layout is saved in Home Assistant, not on the controller.</div>`;
    }
    this._applyMode(); this._renderStatus(); this._renderMapToolbar(); this._renderLayers(); this._renderDemoBar(); this._renderAfReport();
    try { await this._ensureLeaflet(); } catch (e) { this.shadowRoot.getElementById("lmap").innerHTML = `<div class="err">Map library failed to load.</div>`; return; }
    this._initMap();
  }
  _renderStatus() {
    const el = this.shadowRoot.getElementById("status"); if (!el) return;
    const d = this._data;
    if (this._error) { el.innerHTML = `<h3>Status</h3><div class="err">${this._esc(this._error)}</div>`; return; }
    if (!d) { el.innerHTML = `<h3>Status</h3><div class="muted">Connecting\u2026</div>`; return; }
    const st = this._settings();
    const running = d.zones.filter((z) => z.is_running);
    const demo = this._anim && this._anim.demo ? this._anim : null;
    const act = demo ? demo.zones[demo.idx] : (running.length ? running[0].zone : null);
    this._seen = this._seen || {};                         // when this panel first saw each running zone
    for (const z of running) if (!this._seen[z.zone]) this._seen[z.zone] = Date.now();
    for (const k of Object.keys(this._seen)) if (!running.some((z) => z.zone === +k)) delete this._seen[k];
    const onScheds = (d.schedules || []).filter((s) => s.enabled);
    const warn = st.hideSchedules && onScheds.length ? `<div class="warn" style="margin:10px 0 0">${onScheds.length} Irrigreen schedule${onScheds.length > 1 ? "s are" : " is"} still switched on in the controller (${onScheds.map((s) => this._esc(s.name)).join(", ")}). Turn ${onScheds.length > 1 ? "them" : "it"} off in the Irrigreen app if Watershed is handling your watering.</div>` : "";
    const row = (k, v) => v ? `<div class="kv"><span>${k}</span><span>${v}</span></div>` : "";
    const zones = d.zones.map((z) => { const m = this._zoneMeta(z.zone);
      return `<div class="zline ${z.zone === act ? "cur" : ""}" data-zone="${z.zone}"><span class="dot ${m.running || z.zone === act ? "on" : ""}"></span><span>${z.zone}. ${this._esc(m.name)}</span><span class="muted">${demo && z.zone === act ? "demo" : this._esc(z.status)}</span></div>`; }).join("");
    const rain = this._rainState();
    el.innerHTML = `<div class="ys-head"><span class="dot ${act != null ? "on" : ""}"></span><h3>${demo ? "Demo run" : running.length ? "Watering" : "Idle"}</h3>
        ${running.length > 1 && !demo ? `<span class="muted">${running.length} zones</span>` : ""}</div>
      ${act != null ? `<div class="actz" id="actblock"></div>` : ""}
      ${row("Last run", this._lastRunText(d))}
      ${row("Rain/freeze sensor", rain ? `<b>${rain.some((x) => x) ? "tripped" : "clear"}</b>` : "")}
      ${row("Errors", d.dashboard.error_count ? `<b style="color:#f6a">${d.dashboard.error_count}</b>` : "none")}
      ${row("Weather adjust", (d.system_info.controller || {}).weather_adjust + "\u00d7")}
      ${warn}
      <div class="sub" style="margin:12px 0 4px">Zones</div><div class="zlist">${zones}</div>
      <button class="b" id="toeditor" style="margin-top:12px">Open map editor \u2192</button>`;
    el.querySelectorAll("[data-zone]").forEach((z) => z.addEventListener("click", () => { this._zonePage = parseInt(z.dataset.zone, 10); this._goTab("zones"); }));
    el.querySelector("#toeditor").addEventListener("click", () => this._goTab("editor"));
    this._act = null;
    if (act != null) this._renderActive(act, !!demo);
    this._tickLive(!demo && running.length > 0);
  }
  /* The active zone: its shape as on the map (north up), filling in as it waters, with
     percent done and time left. Demo: exact. A real run: estimated from Watershed's own
     record of this zone's past runs, or roughly from the controller's last full run. */
  _renderActive(n, demo) {
    const box = this.shadowRoot.getElementById("actblock"); if (!box) return;
    const c = this._map ? this._demoCur(n) : null;
    let svg = `<div class="muted" style="font-size:12px">No shape on the map for this zone yet.</div>`;
    if (c) {
      const fin = this._map.zones[n].map((p) => ({ x: (p.lng - c.o.lng) * c.kx, y: (p.lat - c.o.lat) * c.ky }));
      const xs = fin.map((p) => p.x).concat(0), ys = fin.map((p) => p.y).concat(0);
      const minx = Math.min(...xs), maxx = Math.max(...xs), miny = Math.min(...ys), maxy = Math.max(...ys);
      const W = 268, pad = 8, sc = Math.min((W - 2 * pad) / Math.max(1, maxx - minx), 170 / Math.max(1, maxy - miny));
      const H = Math.round((maxy - miny) * sc + 2 * pad), X = (x) => (pad + (x - minx) * sc + (W - 2 * pad - (maxx - minx) * sc) / 2).toFixed(1), Y = (y) => (pad + (maxy - y) * sc).toFixed(1);
      svg = `<svg viewBox="0 0 ${W} ${H}" aria-label="Zone ${n} shape"><polygon id="actfill" points="${fin.map((p) => X(p.x) + "," + Y(p.y)).join(" ")}" fill="#5fbf2f" fill-opacity="0.1" stroke="#5fbf2f" stroke-width="2" stroke-linejoin="round"/><circle cx="${X(0)}" cy="${Y(0)}" r="4.5" fill="#E0A33C" stroke="#1b222a" stroke-width="2"/></svg>`;
    }
    box.innerHTML = `<div class="nm">${n}. ${this._esc(this._zoneMeta(n).name)}</div>${svg}
      <div class="pct"><b id="actpct">\u2014</b><span class="muted" id="actleft"></span></div>
      <div class="bar"><i id="actbar"></i></div><div class="sub" id="actbasis"></div>`;
    this._act = { n, demo };
    this._updateActive();
  }
  _runHistoryCard(n) {
    const z = (((this._data || {}).run_log || {}).zones || {})[String(n)];
    if (!z || !z.count) return `<div class="card" style="margin-bottom:12px"><h3>Run history</h3><div class="sub">None yet. Watershed records when this zone runs (from the controller's own schedules too) and uses it to estimate progress while it waters.</div></div>`;
    const rows = z.recent.map((r) => { const t = new Date(r.start);
      return `<div class="kv"><span>${isNaN(t) ? "\u2014" : t.toLocaleDateString(undefined, { month: "short", day: "numeric" }) + " " + t.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}</span><span>${this._fmtDur(r.secs)}${r.sched ? " \u00b7 schedule " + this._esc(r.sched) : ""}</span></div>`; }).join("");
    return `<div class="card" style="margin-bottom:12px"><h3>Run history</h3>
      <div class="sub">${z.count} run${z.count > 1 ? "s" : ""} recorded \u00b7 typically <b>${this._fmtDur(z.typical_secs)}</b>. Times are to within about 30 seconds.</div>
      <div style="margin-top:6px">${rows}</div></div>`;
  }
  _fmtDur(sec) { sec = Math.max(0, Math.round(sec)); return sec < 90 ? sec + " s" : Math.round(sec / 60) + " min"; }
  _runEstimate(n) {
    const d = this._data || {}, log = d.run_log || {}, act = (log.active || {})[String(n)];
    const start = act ? Date.parse(act.start) : ((this._seen || {})[n] || Date.now());
    const el = Math.max(0, (Date.now() - start) / 1000), z = (log.zones || {})[String(n)];
    let tot = null, basis = "";
    if (z && z.typical_secs) {
      const same = act && act.sched && z.by_sched && z.by_sched[act.sched];
      tot = same || z.typical_secs; const k = Math.min(z.count, 5);
      basis = `Estimate: typical of ${k} past run${k > 1 ? "s" : ""}${same ? " of this schedule" : ""} for this zone.`;
    } else {
      // no history yet: share the controller's last full run out by each zone's passes
      const lr = (d.dashboard && d.dashboard.last_run) || {}, du = lr.duration || {};
      const secs = (du.hours || 0) * 3600 + (du.minutes || 0) * 60;
      const revs = (zz) => Math.max(0, ...((zz && zz.schedule_revs) || [0]));
      const total = (d.zones || []).reduce((a, zz) => a + revs(zz), 0), mine = revs((d.zones || []).find((zz) => zz.zone === n));
      if (secs > 0 && total > 0 && mine > 0) { tot = secs * mine / total; basis = "Rough estimate from the controller's last full run \u2014 gets better as Watershed records this zone's runs."; }
      else basis = "No estimate yet \u2014 Watershed learns each zone's run time as it watches them.";
    }
    return { el, tot, pct: tot ? Math.min(0.99, el / tot) : null, basis };
  }
  _updateActive() {
    const a = this._act, r = this.shadowRoot; if (!a || !r.getElementById("actblock")) return;
    let p = null, left = "", basis = "";
    if (a.demo) {
      const an = this._anim; if (!an || !an.demo) return;
      p = Math.min(1, an.zoneTime / DEMO_DWELL); left = "demo"; basis = "Preview only \u2014 nothing is running.";
    } else {
      const e = this._runEstimate(a.n); p = e.pct; basis = e.basis;
      left = e.tot ? `about ${this._fmtDur(e.tot - e.el)} left` : `${this._fmtDur(e.el)} so far`;
    }
    const set = (id, v) => { const x = r.getElementById(id); if (x) x.textContent = v; };
    set("actpct", p == null ? "\u2014" : Math.round(p * 100) + "%"); set("actleft", left); set("actbasis", basis);
    const bar = r.getElementById("actbar"); if (bar) bar.style.width = ((p || 0) * 100).toFixed(1) + "%";
    const f = r.getElementById("actfill"); if (f) f.setAttribute("fill-opacity", (0.1 + 0.45 * (p || 0)).toFixed(3));
    // ramp the live zone's fill on the map too, between polls (demo handles its own frames)
    if (!a.demo && this._zonePolys) { const poly = this._zonePolys[a.n]; if (poly) poly.setStyle(this._progFill(p)); }
  }
  _tickLive(on) {                    // a real run: tick the overview once a second
    if (on && !this._liveTimer) this._liveTimer = setInterval(() => this._updateActive(), 1000);
    if (!on && this._liveTimer) { clearInterval(this._liveTimer); this._liveTimer = null; }
  }
  _lastRunText(d) {
    const lr = (d.dashboard && d.dashboard.last_run) || {}; if (!lr.time_stamp) return "";
    const t = new Date(lr.time_stamp), g = lr.actual && typeof lr.actual.gallons === "number" ? lr.actual.gallons : null;
    const dur = lr.duration ? `${lr.duration.hours || 0}h ${lr.duration.minutes || 0}m` : "";
    return `<span><b>${isNaN(t) ? "\u2014" : t.toLocaleDateString(undefined, { month: "short", day: "numeric" }) + " " + t.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}</b>${dur ? " \u00b7 " + dur : ""}${g != null && g > 0 ? " \u00b7 " + g + " gal" : ""}</span>`;
  }
  _rainText() {
    const r = this._rainState(); if (!r) return "";
    return `<span>Rain/freeze sensor <b>${r.some((x) => x) ? "tripped" : "clear"}</b></span>`;
  }
  _renderLayers() {
    const el = this.shadowRoot.getElementById("layers"); if (!el) return;
    const ly = this._settings().layers, base = (this._map.satellite || {}).layer || "osm", hasCustom = !!(this._map.satellite || {}).url;
    const chip = (k, l) => `<button class="chip ${ly[k] ? "on" : ""}" data-ly="${k}">${ly[k] ? "✓ " : ""}${l}</button>`;
    // two groups that wrap as whole units, never mid-group
    el.innerHTML = `<span class="grp"><span>Show</span>${chip("zones", "Zones")}${chip("heads", "Heads")}${chip("areas", "Yard areas")}${chip("obstacles", "Obstacles")}</span>
      <span class="grp"><span>Map</span>
      <button class="chip ${base === "osm" ? "on" : ""}" data-base="osm">Streets</button>
      <button class="chip ${base === "esri" ? "on" : ""}" data-base="esri">Satellite</button>
      ${hasCustom ? `<button class="chip ${base === "custom" ? "on" : ""}" data-base="custom">Custom</button>` : ""}</span>`;
    el.querySelectorAll("[data-ly]").forEach((b) => b.addEventListener("click", () => { ly[b.dataset.ly] = !ly[b.dataset.ly]; this._dirty = true; this._applyLayers(); this._renderLayers(); this._renderMapToolbar(); }));
    el.querySelectorAll("[data-base]").forEach((b) => b.addEventListener("click", () => { this._map.satellite.layer = b.dataset.base; this._dirty = true; this._applyBase(); this._renderLayers(); this._renderMapToolbar(); }));
  }
  _applyLayers() {
    const m = this._lmap; if (!m) return; const ly = this._settings().layers;
    for (const [k, g] of [["heads", this._lHeads], ["zones", this._lZones], ["areas", this._lBound], ["obstacles", this._lObstacles]]) {
      if (ly[k] && !m.hasLayer(g)) g.addTo(m); else if (!ly[k] && m.hasLayer(g)) m.removeLayer(g);
    }
  }
  _applyBase() {
    const m = this._lmap; if (!m || !this._bases) return;
    const want = this._bases[(this._map.satellite || {}).layer] || this._bases.osm;
    for (const t of Object.values(this._bases)) if (t !== want && m.hasLayer(t)) m.removeLayer(t);
    if (!m.hasLayer(want)) want.addTo(m);
  }

  _initMap() {
    const L = window.L, el = this.shadowRoot.getElementById("lmap"); if (!L || !el) return;
    if (this._lmap) { this._lmap.remove(); this._lmap = null; }
    const center = this._homeLatLng();
    this._anchor = center;
    const map = this._lmap = L.map(el, { center, zoom: 19, zoomControl: true, maxZoom: 22 });
    const sat = this._map.satellite || {};
    this._bases = {
      osm: L.tileLayer(OSM_URL, { maxZoom: 22, maxNativeZoom: 19, attribution: "&copy; OpenStreetMap contributors" }),
      esri: L.tileLayer(ESRI_URL, { maxZoom: 22, maxNativeZoom: 19, attribution: "Tiles &copy; Esri" }),
    };
    if (sat.url) this._bases.custom = L.tileLayer(sat.url.replace("{key}", encodeURIComponent(sat.key || "")), { maxZoom: 22, attribution: "Custom imagery" });
    this._applyBase();
    this._lBound = L.layerGroup(); this._lObstacles = L.layerGroup(); this._lZones = L.layerGroup(); this._lHeads = L.layerGroup();
    this._lRing = L.layerGroup().addTo(map);
    this._lAnim = L.layerGroup().addTo(map);
    L.control.scale({ imperial: true, metric: false, maxWidth: 160, position: "bottomleft" }).addTo(map);
    this._lMeasure = L.layerGroup().addTo(map);
    this._lAF = L.layerGroup().addTo(map);
    this._measuring = false; this._mPts = [];
    const self = this;
    const Ctl = L.Control.extend({ options: { position: "topleft" }, onAdd() {
      const c = L.DomUtil.create("div", "leaflet-bar ws-ctl");
      c.innerHTML = `<a href="#" role="button" data-c="fit" title="Fit the map to your yard" aria-label="Fit the map to your yard">${ICON_FIT}</a>` +
        `<a href="#" role="button" data-c="measure" title="Measure a distance" aria-label="Measure a distance">${ICON_RULER}</a>`;
      L.DomEvent.disableClickPropagation(c); L.DomEvent.disableScrollPropagation(c);
      c.querySelector('[data-c="fit"]').addEventListener("click", (e) => { e.preventDefault(); self._fit(); });
      c.querySelector('[data-c="measure"]').addEventListener("click", (e) => { e.preventDefault(); self._measureToggle(); });
      return c;
    } });
    this._ctlEl = new Ctl().addTo(map).getContainer();
    this._applyLayers();
    map.on("click", (e) => this._mapClick(e));
    setTimeout(() => { map.invalidateSize(); this._fit(); this._redraw(); }, 60);
    this._redraw();
  }

  _fit() {
    const L = window.L, pts = this._map.heads.map((p) => [p.lat, p.lng]);
    for (const b of this._map.boundaries) for (const p of b.points) pts.push([p.lat, p.lng]);
    for (const z of Object.values(this._map.zones)) for (const p of z) pts.push([p.lat, p.lng]);
    if (pts.length >= 2 && this._lmap) this._lmap.fitBounds(L.latLngBounds(pts).pad(0.25));
  }
  _newId() { return "h" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6); }
  _selHeadObj() { return this._map.heads.find((h) => h.id === this._selHead) || null; }
  _selectHead(h) { this._selHead = h ? h.id : null; this._selZone = h && h.zone != null ? h.zone : null; }

  /* Edit state -> the one active tool. View mode draws no handles at all. */
  _applyMode() {
    if (!this._edit) { this._mode = "view"; return; }
    this._mode = { areas: "boundary", obstacles: "obstacle", zones: "zone",
                   heads: { place: "head", move: "headsel", orient: "orient" }[this._headTool] || "headsel" }[this._sub] || "view";
  }


  /* ---------- ruler: click points, read feet (Leaflet's own great-circle distance,
     independent of Watershed's projection - so it doubles as a scale check) ---------- */
  _measureToggle() {
    this._measuring = !this._measuring; this._mPts = [];
    if (this._lMeasure) this._lMeasure.clearLayers();
    const b = this._ctlEl && this._ctlEl.querySelector('[data-c="measure"]'); if (b) b.classList.toggle("on", this._measuring);
    const box = this._lmap && this._lmap.getContainer();
    if (box) {
      box.style.cursor = this._measuring ? "crosshair" : "";
      const old = box.querySelector(".ws-mnote"); if (old) old.remove();
      if (this._measuring) { const n = document.createElement("div"); n.className = "ws-mnote"; n.textContent = "Click points to measure · click the ruler again to stop"; box.appendChild(n); }
    }
    this._redraw();
  }
  _ftTxt(ft) { return (ft < 100 ? ft.toFixed(1) : Math.round(ft).toLocaleString()) + " ft"; }
  _measureAdd(ll) {
    const L = window.L, g = this._lMeasure, p = this._mPts; if (!g) return;
    p.push([ll.lat, ll.lng]); g.clearLayers();
    let tot = 0, last = 0;
    for (let i = 1; i < p.length; i++) { last = this._lmap.distance(p[i - 1], p[i]) * FT_PER_M; tot += last; }
    if (p.length > 1) L.polyline(p, { color: "#ffffff", weight: 2.5, dashArray: "6 5", interactive: false }).addTo(g);
    p.forEach((q) => L.circleMarker(q, { radius: 4, color: "#0b1013", weight: 2, fillColor: "#ffffff", fillOpacity: 1, interactive: false }).addTo(g));
    if (p.length > 1) L.tooltip({ permanent: true, direction: "right", offset: [8, 0], className: "ws-mtip" })
      .setLatLng(p[p.length - 1]).setContent(this._ftTxt(tot) + (p.length > 2 ? ` <span>(last ${this._ftTxt(last)})</span>` : "")).addTo(g);
  }

  _mapClick(e) {
    if (this._anim && this._anim.autofit) return;
    if (this._measuring) { this._measureAdd(e.latlng); return; }
    const ll = { lat: +e.latlng.lat.toFixed(7), lng: +e.latlng.lng.toFixed(7) };
    if (this._mode === "view") { this._selectHead(null); this._redraw(); this._renderZoneInfo(); return; }
    if (this._mode === "head") {
      const h = { id: this._newId(), zone: null, ...ll };
      this._map.heads.push(h); this._selectHead(h); this._dirty = true; this._redraw(); this._renderMapToolbar();
    } else if (this._mode === "boundary") {
      if (this._curBound == null || !this._map.boundaries[this._curBound]) return;   // press "+ New yard area" first
      this._map.boundaries[this._curBound].points.push(ll);
      this._dirty = true; this._redraw(); this._renderMapToolbar();
    } else if (this._mode === "zone" && this._selZone != null) {
      const poly = this._map.zones[this._selZone] || (this._map.zones[this._selZone] = []);
      if (poly.length < MAX_POINTS) { poly.push(ll); this._dirty = true; this._redraw(); this._setHint(); }
    } else if (this._mode === "obstacle") {
      if (this._curObs == null || !this._map.obstacles[this._curObs]) return;       // press "+ New obstacle" first
      this._map.obstacles[this._curObs].points.push(ll);
      this._dirty = true; this._redraw(); this._renderMapToolbar();
    }
  }
  _finishShape(silent) {
    if (this._curBound != null && this._map.boundaries[this._curBound] && this._map.boundaries[this._curBound].points.length < 3) this._map.boundaries.splice(this._curBound, 1);
    if (this._curObs != null && this._map.obstacles[this._curObs] && this._map.obstacles[this._curObs].points.length < 3) this._map.obstacles.splice(this._curObs, 1);
    this._curBound = null; this._curObs = null;
    if (!silent) { this._redraw(); this._renderMapToolbar(); }
  }

  /* Info card under the map for the head/zone clicked in view mode. */
  _renderZoneInfo() {
    const el = this.shadowRoot.getElementById("zinfo"); if (!el) return;
    const h = this._selHeadObj();
    if (this._edit || !h || h.zone == null) { el.innerHTML = ""; return; }
    const { z, p, name, running } = this._zoneMeta(h.zone);
    el.innerHTML = `<div class="card" style="display:flex;align-items:center;gap:16px;flex-wrap:wrap"><div class="zrow"><span class="dot ${running ? "on" : ""}"></span><h3 style="margin:0">${h.zone}. ${this._esc(name)}</h3></div>
      <span class="muted" style="font-size:13px">${this._esc(z.status)}${p ? " · water adj " + p.water_adjust + (p.double_coverage ? " · double coverage" : "") + (p.seed_until ? " · seeding" : "") : ""}</span>
      <span style="flex:1"></span><button class="b" id="openzone">Open zone page →</button></div>`;
    el.querySelector("#openzone").addEventListener("click", () => { this._zonePage = h.zone; this._goTab("zones"); });
  }

  /* A draggable vertex. During drag only the parent shape's outline is updated
     (setLatLngs); the full redraw waits for the drop, so the marker being dragged
     is never destroyed mid-drag. */
  _vtx(group, p, html, size, onMove, onDel, shape, shapePts) {
    const L = window.L;
    const mk = L.marker([p.lat, p.lng], { draggable: true, icon: L.divIcon({ className: "", html, iconSize: [size, size], iconAnchor: [size / 2, size / 2] }) }).addTo(group);
    mk.on("drag", (ev) => {
      const l = ev.target.getLatLng(); onMove({ lat: +l.lat.toFixed(7), lng: +l.lng.toFixed(7) }); this._dirty = true;
      if (shape) shape.setLatLngs(shapePts().map((q) => [q.lat, q.lng]));
    });
    mk.on("dragend", () => this._redraw());
    mk.on("dblclick", (ev) => { L.DomEvent.stop(ev); onDel(); this._dirty = true; this._redraw(); });
    return mk;
  }

  /* ---------- build + demo-run animations (visual only) ---------- */
  _zoneHead(n) { return this._map.heads.find((h) => h.zone === n) || null; }
  _animZones() {
    return this._map.heads.filter((h) => h.zone != null && (this._map.zones[h.zone] || []).length > 2)
      .map((h) => h.zone).sort((a, b) => a - b);
  }
  _stopAnim() {
    const a = this._anim;
    if (a && a.raf) cancelAnimationFrame(a.raf);
    this._anim = null;
    if (this._lAnim) this._lAnim.clearLayers();
    if (a && a.cancel) a.cancel();          // Auto-fit: drop its preview, change nothing
    if (a && a.demo) this._renderStatus();
  }
  _renderDemoBar() {
    const el = this.shadowRoot.getElementById("demobar"); if (!el || !this._map) return;
    if (!this._animZones().length) { el.innerHTML = `<span class="lbl">Assign zones and shapes to preview a run.</span>`; return; }
    const playing = !!(this._anim && this._anim.demo && this._anim.playing);
    const sp = (this._anim && this._anim.speed) || this._demoSpeedSaved || 1;
    el.innerHTML = `<button class="chip ${playing ? "on" : ""}" id="demoPlay">${playing ? "⏸ Pause demo" : "▶ Demo run"}</button>
      <button class="chip" id="demoBuild">↻ Build animation</button>
      <span class="lbl">Speed</span>
      <input type="range" id="demoSpeed" min="0.25" max="4" step="0.25" value="${sp}" style="width:120px">
      <span class="lbl" id="demoSpeedVal">${sp}×</span>
      <span class="lbl" id="demozone" style="margin-left:auto"></span>`;
    el.querySelector("#demoPlay").addEventListener("click", () => this._toggleDemo());
    el.querySelector("#demoBuild").addEventListener("click", () => this._animateBuild());
    const s = el.querySelector("#demoSpeed");
    s.addEventListener("input", () => {
      this._demoSpeedSaved = parseFloat(s.value);
      if (this._anim) this._anim.speed = this._demoSpeedSaved;
      const v = this.shadowRoot.getElementById("demoSpeedVal"); if (v) v.textContent = this._demoSpeedSaved + "×";
    });
  }
  _animateBuild() {
    if (!this._lmap) return;
    this._stopAnim();
    const A = this._anim = { build: true, raf: null };      // set first so _redraw leaves edit handles off
    this._redraw(); this._renderDemoBar();
    /* Watershed flood: every zone spreads from its head at the same speed, in all
       directions at once, and each direction stops at that zone's own edge - so
       neighbours grow until they meet along the lines that divide them. */
    const DIRS = 144, cosd = [], sind = [];
    for (let k = 0; k < DIRS; k++) { const t = 2 * Math.PI * k / DIRS; cosd.push(Math.sin(t)); sind.push(Math.cos(t)); } // east, north
    const items = [];
    for (const [zn, fin] of Object.entries(this._map.zones)) {
      const n = parseInt(zn, 10), poly = this._zonePolys[n];
      if (!poly || !fin || fin.length < 3) continue;
      const g = this._zoneGeom(n, DIRS); if (!g) continue;
      const base = poly.options.fillOpacity != null ? poly.options.fillOpacity : 0.12;
      items.push({ poly, o: g.o, kx: g.kx, ky: g.ky, reach: g.reach, base, far: Math.max(...g.reach) });
    }
    if (!items.length) { this._anim = null; this._redraw(); return; }
    const Rmax = Math.max(...items.map((it) => it.far));
    // runs at the demo Speed setting (read every frame, so the slider works mid-animation)
    const dur = 1500 + 25 * Math.min(Rmax, 40), ease = (k) => 1 - Math.pow(1 - k, 2.2);
    A.speed = this._demoSpeedSaved || 1; let k = 0, last = performance.now();
    const draw = (R, k) => items.forEach((it) => {
      const ll = [];
      for (let d = 0; d < DIRS; d++) {
        const r = Math.min(R, it.reach[d]);
        ll.push([it.o.lat + (sind[d] * r) / it.ky, it.o.lng + (cosd[d] * r) / it.kx]);
      }
      it.poly.setLatLngs(ll);
      it.poly.setStyle({ fillOpacity: it.base * Math.min(1, k * 4), opacity: Math.min(1, 0.3 + k * 3), weight: 2 });
    });
    draw(0, 0);
    const step = (now) => {
      if (this._anim !== A) return;
      k = Math.min(1, k + (Math.min(100, now - last) * (A.speed || 1)) / dur); last = now;
      draw(Rmax * ease(k), k);
      if (k >= 1) { this._anim = null; this._redraw(); this._renderDemoBar(); }
      else A.raf = requestAnimationFrame(step);
    };
    A.raf = requestAnimationFrame(step);
  }
  _toggleDemo() {
    if (this._anim && this._anim.demo) { this._stopAnim(); this._redraw(); this._renderDemoBar(); return; }
    this._startDemo();
  }
  _startDemo() {
    if (!this._lmap) return;
    this._stopAnim(); this._redraw();
    const zones = this._animZones();
    if (!zones.length) return;
    this._anim = { demo: true, playing: true, zones, idx: 0, zoneTime: 0, speed: this._demoSpeedSaved || 1,
                   last: performance.now(), curIdx: -1, cur: null, raf: null };
    this._renderDemoBar();
    this._demoFrame();
  }
  /* A zone as seen from its head: the point to grow or spray from (the head, snapped
     into the zone when it sits on or just off the edge; else the zone's middle) and how
     far each of DIRS evenly spaced compass bearings runs before leaving the zone. */
  _zoneGeom(n, DIRS) {
    const fin = this._map.zones[n]; if (!fin || fin.length < 3) return null;
    const h = this._zoneHead(n);
    const cen = { lat: fin.reduce((s, p) => s + p.lat, 0) / fin.length, lng: fin.reduce((s, p) => s + p.lng, 0) / fin.length };
    const ref = h ? { lat: h.lat, lng: h.lng } : cen;
    const kx = M_PER_DEG * Math.cos(ref.lat * Math.PI / 180) * FT_PER_M, ky = M_PER_DEG * FT_PER_M;
    const pts = fin.map((p) => ({ x: (p.lng - ref.lng) * kx, y: (p.lat - ref.lat) * ky }));
    let s = h ? AL.snapIn(0, 0, pts, 3) : null;
    if (!s) s = AL.snapIn((cen.lng - ref.lng) * kx, (cen.lat - ref.lat) * ky, pts, Infinity);
    if (!s) return null;
    const rel = pts.map((p) => ({ x: p.x - s.x, y: p.y - s.y })), reach = new Float32Array(DIRS);
    for (let d = 0; d < DIRS; d++) { const b = 2 * Math.PI * d / DIRS, r = AL.rayToPoly(0, 0, Math.sin(b), Math.cos(b), rel); reach[d] = isFinite(r) ? r : 0; }
    return { o: { lat: ref.lat + s.y / ky, lng: ref.lng + s.x / kx }, kx, ky, reach, DIRS };
  }
  /* The demo's spray sweeps back and forth across the zone as drawn: over the arc of
     bearings that reach into it (everything but the widest dry gap), each stream
     running out to the zone's edge. Matches the map whether or not the head is oriented. */
  _demoCur(n) {
    const g = this._zoneGeom(n, 144); if (!g) return null;
    const D = g.DIRS, wet = (d) => g.reach[((d % D) + D) % D] > 0.5;
    let gapLen = 0, gapEnd = -1;
    for (let d = 0; d < D; d++) {                        // widest run of dry bearings
      if (wet(d)) continue;
      let k = 0; while (k < D && !wet(d + k)) k++;
      if (k > gapLen) { gapLen = k; gapEnd = d + k; }
    }
    if (gapLen >= D) return null;
    return { ...g, start: gapLen ? gapEnd : 0, len: D - gapLen };
  }
  // A watering zone's fill ramps with progress (0->1): fuller green as it nears 100%,
  // instead of pulsing. Used by the demo, the live ticker, and the map redraw.
  _progFill(p) {
    const q = Math.max(0, Math.min(1, p == null ? 0 : p));
    return { color: "#5fbf2f", fillColor: "#5fbf2f", fillOpacity: 0.12 + 0.5 * q, weight: 3 };
  }
  _demoFrame() {
    const a = this._anim; if (!a || !a.demo || !a.playing) return;
    const L = window.L, now = performance.now(), dt = Math.min(0.05, (now - a.last) / 1000); a.last = now;
    const sp = a.speed || 1, dwell = DEMO_DWELL;
    a.zoneTime += dt * sp;
    if (a.zoneTime > dwell) { a.zoneTime = 0; a.idx = (a.idx + 1) % a.zones.length; }
    const n = a.zones[a.idx];
    if (a.curIdx !== a.idx) { a.cur = this._demoCur(n); a.curIdx = a.idx; this._renderStatus(); }
    else if (now - (a.ui || 0) > 100) { a.ui = now; this._updateActive(); }
    const c = a.cur;
    for (const [zn, poly] of Object.entries(this._zonePolys)) {
      const active = +zn === n;
      poly.setStyle(active
        ? this._progFill(Math.min(1, a.zoneTime / dwell))
        : { color: "#35D0A5", fillColor: "#35D0A5", fillOpacity: 0.05, weight: 1.5 });
    }
    this._lAnim.clearLayers();
    if (c) {
      const t = a.zoneTime / 2.2, pingpong = 1 - Math.abs((t % 2) - 1), D = c.DIRS;
      const mid = c.start + pingpong * Math.max(0, c.len - 1);
      for (let k = -3; k <= 3; k++) {
        const fi = mid + k * 1.6;                          // ~4 degrees apart
        if (fi < c.start || fi > c.start + c.len - 1) continue;   // stay inside the zone's arc
        const i = ((Math.round(fi) % D) + D) % D, r = c.reach[i] * (0.97 - 0.05 * Math.abs(k)), b = 2 * Math.PI * fi / D;
        if (r < 0.5) continue;
        L.polyline([[c.o.lat, c.o.lng], [c.o.lat + Math.cos(b) * r / c.ky, c.o.lng + Math.sin(b) * r / c.kx]],
          { color: "#cfe9ff", weight: k === 0 ? 2.5 : 1.3, opacity: 0.22 + (k === 0 ? 0.4 : 0.16), interactive: false }).addTo(this._lAnim);
      }
      L.circleMarker([c.o.lat, c.o.lng], { radius: 4, color: "#eaf6ff", fillColor: "#cfe9ff", fillOpacity: 1, weight: 1, interactive: false }).addTo(this._lAnim);
    }
    const lbl = this.shadowRoot.getElementById("demozone");
    if (lbl) lbl.textContent = "💧 " + n + ". " + this._zoneMeta(n).name;
    a.raf = requestAnimationFrame(() => this._demoFrame());
  }

  _redraw() {
    const L = window.L, map = this._lmap; if (!L || !map) return;
    if (this._covLayer && this._covSig !== JSON.stringify(this._map.zones)) {      // shading no longer matches the zones
      this._clearCoverage(); if (this._afReport && this._afReport.kind === "coverage") { this._afReport.stale = true; this._renderAfReport(); }
    }
    this._lHeads.clearLayers(); this._lBound.clearLayers(); this._lZones.clearLayers(); this._lObstacles.clearLayers(); this._lRing.clearLayers();
    this._zonePolys = {}; this._headMk = {}; if (this._lAnim && !(this._anim && this._anim.demo)) this._lAnim.clearLayers();
    // while an animation or Auto-fit runs, or the ruler is out, draw no edit handles
    const busy = !!(this._anim && (this._anim.build || this._anim.autofit)), meas = !!this._measuring;
    const editing = (m) => this._edit && this._mode === m && !busy && !meas;
    this._fitPoly = null; this._fitHandle = null;
    // obstacles (no-spray)
    this._map.obstacles.forEach((ob, oi) => {
      if (!ob.points || !ob.points.length) return;
      const col = OBSTACLE_TYPES[ob.type] || OBSTACLE_TYPES.other;
      const shape = ob.points.length >= 2 ? L[ob.points.length >= 3 ? "polygon" : "polyline"](ob.points.map((p) => [p.lat, p.lng]), { color: col, weight: 2, fillColor: col, fillOpacity: 0.35, interactive: false }).addTo(this._lObstacles) : null;
      if (editing("obstacle")) ob.points.forEach((p, i) => this._vtx(this._lObstacles, p, `<div class="ovtx" style="border-color:${col}"></div>`, 11,
        (q) => { ob.points[i] = q; }, () => { ob.points.splice(i, 1); if (ob.points.length < 2) { this._map.obstacles.splice(oi, 1); this._curObs = null; } }, shape, () => ob.points));
    });
    // yard areas (one or more, for non-contiguous yards)
    this._map.boundaries.forEach((b, bi) => {
      if (!b.points || !b.points.length) return;
      const cur = bi === this._curBound;
      const shape = b.points.length >= 2 ? L[b.points.length >= 3 ? "polygon" : "polyline"](b.points.map((p) => [p.lat, p.lng]), { color: "#4FA8E8", weight: cur ? 3 : 2, dashArray: "6 4", fillOpacity: 0.07, interactive: false }).addTo(this._lBound) : null;
      if (editing("boundary")) b.points.forEach((p, i) => this._vtx(this._lBound, p, '<div class="bvtx"></div>', 11,
        (q) => { b.points[i] = q; }, () => { b.points.splice(i, 1); if (b.points.length < 2) { this._map.boundaries.splice(bi, 1); this._curBound = null; } }, shape, () => b.points));
    });
    // zones: coloured by live status in view mode
    const running = {}; for (const z of ((this._data && this._data.zones) || [])) running[z.zone] = !!z.is_running;
    const fitS = this._anim && this._anim.autofit ? this._anim.S : null;   // Auto-fit draws those zones itself
    for (const [zn, poly] of Object.entries(this._map.zones)) {
      if (!poly || poly.length < 2) continue;
      const n = parseInt(zn, 10), sel = n === this._selZone, on = running[n];
      if (fitS && fitS.zones.has(n)) continue;
      const fitting = sel && this._isFitting() && !busy && !meas;
      const drawn = fitting ? this._ctrlShapeLL(this._selHeadObj()) : poly;
      const runStyle = on ? this._progFill(this._runEstimate(n).pct) : { color: "#35D0A5", weight: sel ? 3 : 2, fillOpacity: sel ? 0.2 : 0.08 };
      const shape = L.polygon(drawn.map((p) => [p.lat, p.lng]), { ...runStyle, interactive: !meas }).addTo(this._lZones);
      this._zonePolys[n] = shape;
      if (!meas) shape.bindTooltip(`${n}. ${this._esc(this._zoneMeta(n).name)}${on ? " — watering" : ""}`, { sticky: true });
      if (!meas && !busy && (!this._edit || this._mode === "zone")) shape.on("click", (ev) => {
        L.DomEvent.stop(ev); const h = this._map.heads.find((x) => x.zone === n);
        this._selectHead(h || null); this._selZone = n; this._redraw(); this._renderMapToolbar(); this._renderZoneInfo();
      });
      if (fitting) this._fitPoly = shape;
      if (sel && editing("zone") && !fitting) poly.forEach((p, i) => this._vtx(this._lZones, p, '<div class="vtx"></div>', 12,
        (q) => { poly[i] = q; }, () => { poly.splice(i, 1); }, shape, () => poly));
    }
    const sh = this._selHeadObj(), live = !busy && !meas;
    if (live && this._isFitting() && !this._fitPoly) {   // zone has no polygon yet: show the controller outline
      this._fitPoly = L.polygon(this._ctrlShapeLL(sh).map((p) => [p.lat, p.lng]), { color: "#35D0A5", weight: 3, fillOpacity: 0.2 }).addTo(this._lZones);
    }
    if (live && this._isFitting()) this._drawFitHandle(sh);
    if (live && sh && this._edit && (this._mode === "zone" || this._mode === "orient")) L.circle([sh.lat, sh.lng], { radius: this._maxThrow() / FT_PER_M, color: "#E0A33C", weight: 1.5, dashArray: "4 4", fill: false, opacity: 0.6, interactive: false }).addTo(this._lRing);
    this._ctrlOverlay = null;
    if (live && sh && this._edit && (this._mode === "orient" || (this._mode === "zone" && !this._isFitting()))) {
      const cl = this._ctrlShapeLL(sh);
      if (cl) this._ctrlOverlay = L.polygon(cl.map((q) => [q.lat, q.lng]), { color: "#c9d4dc", weight: 2, dashArray: "2 5", fill: false, interactive: false }).addTo(this._lRing);
    }
    if (live && sh && this._edit && (this._mode === "orient" || (this._sub === "heads" && typeof sh.heading === "number"))) this._redrawHeading(sh, this._mode === "orient");
    // heads: draggable only while editing heads
    const moveable = live && this._edit && (this._mode === "headsel" || this._mode === "head");
    for (const h of this._map.heads) {
      if (fitS && fitS.ids.has(h.id)) continue;
      const sel = h.id === this._selHead, un = h.zone == null, on = !un && running[h.zone];
      const fitHead = live && sel && this._isFitting();
      const mk = L.marker([h.lat, h.lng], { draggable: moveable || fitHead, interactive: !meas, icon: L.divIcon({ className: "", html: `<div class="hd ${sel ? "sel" : ""} ${un ? "un" : ""} ${on ? "run" : ""}">${un ? "?" : h.zone}</div>`, iconSize: [22, 22], iconAnchor: [11, 11] }) }).addTo(this._lHeads);
      this._headMk[h.id] = mk;
      if (meas || busy) continue;
      if (moveable) {
        mk.on("drag", (ev) => { const ll = ev.target.getLatLng(); h.lat = +ll.lat.toFixed(7); h.lng = +ll.lng.toFixed(7); this._dirty = true; });
        mk.on("dragend", () => this._redraw());
        mk.on("dblclick", (ev) => { L.DomEvent.stop(ev); this._deleteHead(h); });
      }
      if (fitHead) {
        mk.on("drag", (ev) => { const ll = ev.target.getLatLng(); h.lat = +ll.lat.toFixed(7); h.lng = +ll.lng.toFixed(7); this._dirty = true; this._fitLive(h); });
        mk.on("dragend", () => this._fitCommit(h));
      }
      mk.on("click", (ev) => { L.DomEvent.stop(ev); this._selectHead(h); this._redraw(); this._renderMapToolbar(); this._renderZoneInfo(); });
    }
    this._setHint();
  }
  _redrawHeading(oh, withHandle) {
    const L = window.L; const hd = typeof oh.heading === "number" ? oh.heading : 0;
    const end = this._dest(oh.lat, oh.lng, hd, this._maxThrow() * 0.6);
    const line = L.polyline([[oh.lat, oh.lng], [end.lat, end.lng]], { color: "#E0A33C", weight: 2 }).addTo(this._lRing);
    if (!withHandle) return;
    const hm = L.marker([end.lat, end.lng], { draggable: true, icon: L.divIcon({ className: "", html: '<div class="ohandle"></div>', iconSize: [14, 14], iconAnchor: [7, 7] }) }).addTo(this._lRing);
    hm.on("drag", (ev) => {
      const ll = ev.target.getLatLng(); oh.heading = this._bearing(oh.lat, oh.lng, ll.lat, ll.lng); this._dirty = true;
      line.setLatLngs([[oh.lat, oh.lng], [ll.lat, ll.lng]]);
      if (this._ctrlOverlay) { const cl = this._ctrlShapeLL(oh); if (cl) this._ctrlOverlay.setLatLngs(cl.map((q) => [q.lat, q.lng])); }
      const h = this.shadowRoot.getElementById("hint"); if (h) h.textContent = `Orienting ${oh.zone != null ? "Zone " + oh.zone : "head"}: heading ${oh.heading.toFixed(0)}° (drag the handle to where the head points at startup).`;
    });
    hm.on("dragend", () => this._redraw());
  }

  /* The controller's stored outline for this head's zone, placed on the map.
     Shape angles are measured from the head's mechanical zero; h.heading is the
     compass bearing of that zero (set with Orient head) and h.reverse flips the
     sweep direction if the head turns the other way. */
  /* Which way the controller's shape angles turn. Settings holds the system-wide
     convention (clockwise until shown otherwise); each head's "Sweep: reversed" flips
     it for that head only. */
  /* The system's maximum throw in feet: measured in the yard, or worked out from water
     pressure. Everything that plans or checks reach uses this. */
  _maxThrow() {
    const st = this._settings();
    if (st.throwMode === "ft" && Number.isFinite(+st.throwFt)) return Math.min(40, Math.max(5, +st.throwFt));
    return throwFromPsi(Number.isFinite(+st.psi) ? +st.psi : 60);
  }
  _sysDir() { return this._settings().shapeCCW ? -1 : 1; }
  _dirOf(h) { return (h && h.reverse ? -1 : 1) * this._sysDir(); }
  _ctrlShape(h) {
    const shapes = (this._data && this._data.zone_shapes) || {};
    const sh = h && h.zone != null ? shapes[String(h.zone)] : null;
    return sh && Array.isArray(sh.points) && sh.points.length >= 3 ? sh : null;
  }
  _ctrlShapeLL(h) {
    const sh = this._ctrlShape(h); if (!sh) return null;
    const hd = typeof h.heading === "number" ? h.heading : 0, dir = this._dirOf(h);
    return sh.points.map((q) => {
      const d = this._dest(h.lat, h.lng, (hd + dir * q.angle_deg + 360) % 360, q.dist_ft);
      return { lat: +d.lat.toFixed(7), lng: +d.lng.toFixed(7) };
    });
  }
  /* Fit shape: move/turn the controller's stored outline to match the lawn. Moving
     sets the head's position, turning sets its heading - calibrating the head to
     the map. The zone polygon is rewritten from the outline when you let go. */
  _isFitting() {
    if (!this._edit || this._mode !== "zone" || this._zoneTool !== "fit") return false;
    const h = this._selHeadObj(); return !!(h && h.zone != null && this._ctrlShape(h));
  }
  _fitPoint(h) {      // the outline's farthest point carries the rotate handle
    const sh = this._ctrlShape(h); let best = sh.points[0];
    for (const q of sh.points) if (q.dist_ft > best.dist_ft) best = q;
    const hd = typeof h.heading === "number" ? h.heading : 0, dir = this._dirOf(h);
    return { q: best, ll: this._dest(h.lat, h.lng, (hd + dir * best.angle_deg + 360) % 360, best.dist_ft) };
  }
  _drawFitHandle(h) {
    const L = window.L, f = this._fitPoint(h);
    this._fitHandle = L.marker([f.ll.lat, f.ll.lng], { draggable: true, icon: L.divIcon({ className: "", html: '<div class="rhandle" title="drag to turn">\u21bb</div>', iconSize: [20, 20], iconAnchor: [10, 10] }) }).addTo(this._lRing);
    this._fitHandle.on("drag", (ev) => {
      const ll = ev.target.getLatLng(), dir = this._dirOf(h);
      h.heading = +((this._bearing(h.lat, h.lng, ll.lat, ll.lng) - dir * f.q.angle_deg + 720) % 360).toFixed(1);
      this._dirty = true; this._fitLive(h, true);
    });
    this._fitHandle.on("dragend", () => this._fitCommit(h));
  }
  _fitLive(h, fromHandle) {
    const cl = this._ctrlShapeLL(h); if (!cl) return;
    if (this._fitPoly) this._fitPoly.setLatLngs(cl.map((p) => [p.lat, p.lng]));
    if (!fromHandle && this._fitHandle) { const f = this._fitPoint(h); this._fitHandle.setLatLng([f.ll.lat, f.ll.lng]); }
    const hint = this.shadowRoot.getElementById("hint");
    if (hint) hint.textContent = `Zone ${h.zone}: heading ${(typeof h.heading === "number" ? h.heading : 0).toFixed(0)}\u00b0. Let go to apply.`;
  }
  _fitCommit(h) { this._map.zones[h.zone] = this._ctrlShapeLL(h); h.calibrated = true; this._dirty = true; this._redraw(); this._renderMapToolbar(); }

  _loadAllCtrlShapes() {
    const heads = this._map.heads.filter((h) => h.zone != null && this._ctrlShape(h));
    if (!heads.length) return;
    const have = heads.filter((h) => (this._map.zones[h.zone] || []).length > 2).length;
    if (have && !confirm(`Replace ${have} drawn zone shape${have > 1 ? "s" : ""} with the controller's stored shapes?`)) return;
    const unoriented = heads.filter((h) => typeof h.heading !== "number").map((h) => h.zone);
    for (const h of heads) this._map.zones[h.zone] = this._ctrlShapeLL(h);
    this._dirty = true; this._redraw(); this._renderMapToolbar();
    const hint = this.shadowRoot.getElementById("hint");
    if (hint) hint.textContent = `Loaded ${heads.length} controller shape${heads.length > 1 ? "s" : ""}.` + (unoriented.length
      ? ` Zone${unoriented.length > 1 ? "s" : ""} ${unoriented.join(", ")} ${unoriented.length > 1 ? "have" : "has"} no orientation yet, so ${unoriented.length > 1 ? "they point" : "it points"} north - set it under Heads \u2192 Orient, then load again.` : "");
  }
  _useCtrlShape() {
    const h = this._selHeadObj(); const cl = this._ctrlShapeLL(h);
    if (!cl) return;
    if (this._map.zones[h.zone] && this._map.zones[h.zone].length > 2 && !confirm(`Replace Zone ${h.zone}'s drawn shape with the controller's stored shape?`)) return;
    this._map.zones[h.zone] = cl; this._dirty = true; this._sub = "zones"; this._applyMode(); this._renderMapToolbar(); this._redraw();
  }

  /* Remove a head. An unnumbered head (often a stray click) goes straight away; a
     numbered one asks first, since its zone shape goes with it. */
  _deleteHead(h) {
    if (!h) return;
    if (h.zone != null && !confirm(`Delete the head for zone ${h.zone}? Its zone shape on the map is removed too.`)) return;
    this._map.heads = this._map.heads.filter((x) => x.id !== h.id);
    if (h.zone != null) delete this._map.zones[h.zone];
    if (this._selHead === h.id) this._selectHead(null);
    this._dirty = true; this._redraw(); this._renderMapToolbar();
    const e = this.shadowRoot.getElementById("hint"); if (e) e.textContent = h.zone != null ? `Deleted the head for zone ${h.zone}.` : "Deleted the unnumbered head.";
  }
  _onKey(ev) {           // Delete / Backspace removes the selected head while editing heads
    if (ev.key !== "Delete" && ev.key !== "Backspace") return;
    const t = (ev.composedPath && ev.composedPath()[0]) || ev.target;
    if (t && /^(INPUT|SELECT|TEXTAREA)$/.test(t.tagName || "")) return;
    if (this._tab !== "editor" || this._sub !== "heads" || this._anim || !this._selHeadObj()) return;
    ev.preventDefault(); this._deleteHead(this._selHeadObj());
  }

  /* Assign (or swap) a zone number for the selected head. Zone shapes follow their heads. */
  _assignZone(n) {
    const H = this._selHeadObj(); if (!H) return;
    const zones = this._map.zones, old = H.zone;
    if (n === old) return;
    if (n == null) { if (old != null) delete zones[old]; H.zone = null; this._selZone = null; }
    else {
      const other = this._map.heads.find((x) => x.zone === n && x.id !== H.id);
      const polyH = old != null ? zones[old] : undefined, polyO = zones[n];
      delete zones[n]; if (old != null) delete zones[old];
      if (polyH) zones[n] = polyH;
      if (other) { other.zone = old; if (old != null && polyO) zones[old] = polyO; }
      H.zone = n; this._selZone = n;
    }
    this._dirty = true; this._redraw(); this._renderMapToolbar();
  }

  /* ---------- Auto-fit: turn (and, if allowed, nudge) each head's real controller
     shape until the zones fill the drawn yard and fit against each other like
     puzzle pieces. Shapes keep their true size; only heading, sweep direction and
     (optionally) head position change. Scored on a ~1 ft grid. ---------- */
  /* The yard on a fine grid (about 0.5 ft squares), in feet from the home anchor:
     yard[c] is 0 off the yard, 1 lawn, 2 obstacle. Includes a margin so spray landing
     outside the yard is counted. rast(P, fn) calls fn(cell) for each square in polygon P. */
  _yardGrid(heads) {
    this._anchor = this._homeLatLng();
    const ft = (pts) => pts.map((p) => this._toFeet(p.lat, p.lng));
    const yardP = (this._map.boundaries || []).filter((b) => b.points && b.points.length >= 3).map((b) => ft(b.points));
    const obsP = (this._map.obstacles || []).filter((o) => o.points && o.points.length >= 3).map((o) => ft(o.points));
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    const grow = (p) => { minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x); minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y); };
    for (const P of yardP) P.forEach(grow);
    for (const h of heads || []) grow(this._toFeet(h.lat, h.lng));
    const pad = Math.max(36, this._maxThrow()) + 12; minX -= pad; minY -= pad; maxX += pad; maxY += pad;
    let g = 0.5; while (((maxX - minX) / g) * ((maxY - minY) / g) > 600000) g += 0.25;   // coarser only for very big yards
    const W = Math.ceil((maxX - minX) / g), H = Math.ceil((maxY - minY) / g);
    const yard = new Uint8Array(W * H);
    const rast = (P, fn) => {
      let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
      for (const p of P) { x0 = Math.min(x0, p.x); x1 = Math.max(x1, p.x); y0 = Math.min(y0, p.y); y1 = Math.max(y1, p.y); }
      const i0 = Math.max(0, Math.floor((x0 - minX) / g)), i1 = Math.min(W - 1, Math.ceil((x1 - minX) / g));
      const j0 = Math.max(0, Math.floor((y0 - minY) / g)), j1 = Math.min(H - 1, Math.ceil((y1 - minY) / g));
      for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) if (AL.inPolyXY(minX + (i + 0.5) * g, minY + (j + 0.5) * g, P)) fn(j * W + i);
    };
    for (const P of yardP) rast(P, (c) => { yard[c] = 1; });
    for (const P of obsP) rast(P, (c) => { yard[c] = 2; });
    return { g, W, H, minX, minY, yard, rast, ft };
  }

  /* ---------- Check coverage: measure the zones as they are now ---------- */
  _checkCoverage() {
    if (!this._lmap) return;
    const say = (t) => { const e = this.shadowRoot.getElementById("hint"); if (e) e.textContent = t; };
    if (!(this._map.boundaries || []).some((b) => b.points && b.points.length >= 3)) { say("Check coverage measures your yard areas \u2014 outline at least one under Yard areas first."); return; }
    const list = Object.entries(this._map.zones).filter(([, z]) => z && z.length >= 3).map(([n, z]) => ({ n: +n, z })).sort((a, b) => a.n - b.n).slice(0, 16);
    if (!list.length) { say("There are no zone shapes on the map to check yet."); return; }
    const G = this._yardGrid([]), mask = new Uint16Array(G.W * G.H);
    list.forEach((it, i) => G.rast(G.ft(it.z), (c) => { mask[c] |= 1 << i; }));
    const bits = (m) => { let k = 0; while (m) { m &= m - 1; k++; } return k; };
    const a = G.g * G.g, pairs = new Map(), off = new Array(list.length).fill(0);
    let lawn = 0, wet = 0, dbl = 0, obs = 0;
    for (let c = 0; c < mask.length; c++) {
      const m = mask[c], y = G.yard[c], k = m ? bits(m) : 0;
      if (y === 1) { lawn++; if (k) wet++; if (k > 1) { dbl++; for (let i = 0; i < list.length; i++) if (m & (1 << i)) for (let j = i + 1; j < list.length; j++) if (m & (1 << j)) { const key = i * 32 + j; pairs.set(key, (pairs.get(key) || 0) + 1); } } }
      else if (k) { if (y === 2) obs++; else for (let i = 0; i < list.length; i++) if (m & (1 << i)) off[i]++; }
    }
    // shade it on the map: overlap amber, dry lawn red, spray off the yard violet
    const cv = document.createElement("canvas"); cv.width = G.W; cv.height = G.H;
    const cx = cv.getContext("2d"), img = cx.createImageData(G.W, G.H);
    for (let j = 0; j < G.H; j++) for (let i = 0; i < G.W; i++) {
      const c = j * G.W + i, m = mask[c], y = G.yard[c], o = ((G.H - 1 - j) * G.W + i) * 4;
      let col = null;
      if (y === 1 && !m) col = [230, 80, 80, 150];
      else if (y === 1 && bits(m) > 1) col = [240, 180, 60, 170];
      else if (y !== 1 && m) col = [170, 110, 230, 160];
      if (col) { img.data[o] = col[0]; img.data[o + 1] = col[1]; img.data[o + 2] = col[2]; img.data[o + 3] = col[3]; }
    }
    cx.putImageData(img, 0, 0);
    const sw = this._toLatLng(G.minX, G.minY), ne = this._toLatLng(G.minX + G.W * G.g, G.minY + G.H * G.g);
    this._clearCoverage();
    this._covSig = JSON.stringify(this._map.zones);
    this._covLayer = window.L.imageOverlay(cv.toDataURL(), [[sw.lat, sw.lng], [ne.lat, ne.lng]], { opacity: 0.85, interactive: false, className: "ws-cov" }).addTo(this._lmap);
    const top = [...pairs.entries()].sort((x, y) => y[1] - x[1]).slice(0, 4).map(([k, v]) => ({ a: list[Math.floor(k / 32)].n, b: list[k % 32].n, v: v * a }));
    this._afReport = { kind: "coverage", n: list.length, lawn: lawn * a, wet: wet * a, dbl: dbl * a, obs: obs * a,
      per: list.map((it, i) => ({ zone: it.n, off: off[i] * a, obs: 0 })), top };
    this._renderAfReport();
  }
  _clearCoverage() { if (this._covLayer) { this._covLayer.remove(); this._covLayer = null; } }

  _afDriftVal() { return typeof this._afDrift === "number" ? this._afDrift : 2; }
  _autoFit(onlyZone) {
    if (!this._lmap || (this._anim && this._anim.autofit)) return;
    const say = (t) => { const e = this.shadowRoot.getElementById("hint"); if (e) e.textContent = t; };
    const pieces = (this._map.boundaries || []).filter((b) => b.points && b.points.length >= 3);
    if (!pieces.length) { say("Auto-fit fills your yard areas — outline at least one under Yard areas first."); return; }
    const withShape = this._map.heads.filter((h) => h.zone != null && this._ctrlShape(h));
    const chosen = onlyZone != null ? withShape.filter((h) => h.zone === onlyZone) : withShape;
    if (!chosen.length) { say("Auto-fit needs numbered heads that have a shape stored on the controller."); return; }
    if (this._measuring) this._measureToggle();
    this._stopAnim(); this._clearCoverage();
    const { g, W, H, minX, minY, yard, rast, ft } = this._yardGrid(chosen);
    const cov = new Uint8Array(W * H);
    // zones that aren't being fitted stay where they are and count as watered ground
    const zones = new Set(chosen.map((h) => h.zone));
    for (const [zn, z] of Object.entries(this._map.zones)) if (!zones.has(+zn) && z && z.length >= 3) rast(ft(z), (c) => { cov[c]++; });
    const movers = chosen.map((h) => {
      const tab = AL.polarTable(this._ctrlShape(h).points), p = this._toFeet(h.lat, h.lng);
      let maxR = 0, area = 0; for (const r of tab) { maxR = Math.max(maxR, r); area += r * r; }
      return { h, tab, maxR, area: area * Math.PI / 360, x0: p.x, y0: p.y, x: p.x, y: p.y,
               hd: typeof h.heading === "number" ? h.heading : 0, dir: this._dirOf(h), placed: false, cells: [] };
    });
    const S = { g, W, H, minX, minY, yard, cov, movers, zones, ids: new Set(chosen.map((h) => h.id)),
                drift: this._afDriftVal(), lam: 4 / (g * g), pass: 1, cur: null, prev: null,
                undo: { heads: JSON.parse(JSON.stringify(this._map.heads)), zones: JSON.parse(JSON.stringify(this._map.zones)) } };
    this._afReport = null; this._renderAfReport();
    const A = this._anim = { autofit: true, raf: null, S, cancel: () => this._afCancel() };
    this._redraw(); this._renderMapToolbar();
    const it = this._afRun(S);
    const frame = () => {
      if (this._anim !== A) return;
      const t0 = performance.now(); let done = false;
      while (performance.now() - t0 < 5) if (it.next().done) { done = true; break; }   // small slices, so you can watch it
      this._afShow(S);
      if (done) this._afFinish(S); else A.raf = requestAnimationFrame(frame);
    };
    this._afShow(S);
    A.raf = requestAnimationFrame(frame);
  }
  // every grid square within reach of a head at (x, y): index, squared distance, compass bearing
  _afPrep(S, m, x, y) {
    const { g, W, H, minX, minY } = S, R = m.maxR, R2 = R * R;
    const i0 = Math.max(0, Math.floor((x - R - minX) / g)), i1 = Math.min(W - 1, Math.ceil((x + R - minX) / g));
    const j0 = Math.max(0, Math.floor((y - R - minY) / g)), j1 = Math.min(H - 1, Math.ceil((y + R - minY) / g));
    const cap = Math.max(1, (i1 - i0 + 1) * (j1 - j0 + 1));
    const idx = new Int32Array(cap), d2 = new Float32Array(cap), br = new Float32Array(cap); let n = 0;
    for (let j = j0; j <= j1; j++) {
      const dy = minY + (j + 0.5) * g - y;
      for (let i = i0; i <= i1; i++) {
        const dx = minX + (i + 0.5) * g - x, q = dx * dx + dy * dy;
        if (q > R2) continue;
        idx[n] = j * W + i; d2[n] = q; br[n] = Math.atan2(dx, dy) * 57.29577951308232; n++;
      }
    }
    return { idx, d2, br, n, x, y };
  }
  _afEach(m, P, hd, dir, fn) {      // fn(cell) for each square the shape covers at this pose
    const tab = m.tab;
    for (let k = 0; k < P.n; k++) {
      let a = dir * (P.br[k] - hd); a -= 360 * Math.floor(a / 360);
      const r = tab[(a | 0) % 360]; if (P.d2[k] <= r * r) fn(P.idx[k]);
    }
  }
  _afEval(S, m, P, hd, dir) {
    const { yard, cov } = S, tab = m.tab; let s = 0;
    for (let k = 0; k < P.n; k++) {
      let a = dir * (P.br[k] - hd); a -= 360 * Math.floor(a / 360);
      const r = tab[(a | 0) % 360]; if (P.d2[k] > r * r) continue;
      const c = P.idx[k], y = yard[c];
      s += y === 1 ? (cov[c] ? -AF_OVL : 1) : (y === 2 ? -AF_OBS : -AF_OUT);
    }
    return s - S.lam * Math.hypot(P.x - m.x0, P.y - m.y0);
  }
  _afPlace(S, m, on) {
    if (on) { m.cells = []; this._afEach(m, this._afPrep(S, m, m.x, m.y), m.hd, m.dir, (c) => m.cells.push(c)); }
    for (const c of m.cells) S.cov[c] += on ? 1 : -1;
  }
  *_afRun(S) {
    const order = S.movers.slice().sort((a, b) => b.area - a.area);           // big shapes first
    for (const m of order) { S.cur = m; yield* this._afOrient(S, m); yield* this._afRefine(S, m); this._afPlace(S, m, true); m.placed = true; }
    S.pass = 2;                                                                 // re-fit each against all the others
    for (const m of order) { S.cur = m; this._afPlace(S, m, false); yield* this._afOrient(S, m); yield* this._afRefine(S, m); this._afPlace(S, m, true); }
    S.pass = 3;
    for (const m of order) { S.cur = m; this._afPlace(S, m, false); yield* this._afRefine(S, m); this._afPlace(S, m, true); }
    S.cur = null;
  }
  *_afOrient(S, m) {                // try every 5 degrees, both sweep directions
    const P = this._afPrep(S, m, m.x, m.y);
    let best = { s: this._afEval(S, m, P, m.hd, m.dir), hd: m.hd, dir: m.dir };
    for (const dir of [1, -1]) for (let hd = 0; hd < 360; hd += 5) {
      const s = this._afEval(S, m, P, hd, dir);
      if (s > best.s) best = { s, hd, dir };
      S.prev = { m, x: m.x, y: m.y, hd, dir }; yield;
    }
    m.hd = best.hd; m.dir = best.dir; S.prev = null;
  }
  *_afRefine(S, m) {                // small turns (and moves, if allowed), shrinking steps
    let as = 4, ps = S.drift > 0 ? Math.min(2, S.drift) : 0;
    let P = this._afPrep(S, m, m.x, m.y), cur = this._afEval(S, m, P, m.hd, m.dir);
    for (let it = 0; it < 150; it++) {
      let best = null;
      for (const da of [-as, as]) {
        const s = this._afEval(S, m, P, m.hd + da, m.dir);
        if (s > cur + 1e-9 && (!best || s > best.s)) best = { s, P, hd: m.hd + da };
      }
      if (ps > 0) for (const [dx, dy] of [[ps, 0], [-ps, 0], [0, ps], [0, -ps]]) {
        const nx = m.x + dx, ny = m.y + dy;
        if (Math.hypot(nx - m.x0, ny - m.y0) > S.drift + 1e-9) continue;
        const Q = this._afPrep(S, m, nx, ny), s = this._afEval(S, m, Q, m.hd, m.dir);
        if (s > cur + 1e-9 && (!best || s > best.s)) best = { s, P: Q, hd: m.hd };
      }
      if (best) { cur = best.s; P = best.P; m.x = P.x; m.y = P.y; m.hd = best.hd; S.prev = { m, x: m.x, y: m.y, hd: m.hd, dir: m.dir }; yield; continue; }
      if (as <= 0.25 && ps <= 0.25) break;
      as = Math.max(0.25, as / 2); if (ps > 0) ps = Math.max(0.25, ps / 2);
      yield;
    }
    S.prev = null;
  }
  _afPoseLL(m, x, y, hd, dir) {
    const c = this._toLatLng(x, y);
    const pts = this._ctrlShape(m.h).points.map((q) => { const d = this._dest(c.lat, c.lng, (hd + dir * q.angle_deg + 720) % 360, q.dist_ft); return [d.lat, d.lng]; });
    return { c, pts };
  }
  _afShow(S) {
    const L = window.L; if (!this._lAF) return;
    for (const m of S.movers) {
      const pv = S.prev && S.prev.m === m ? S.prev : m;
      const { c, pts } = this._afPoseLL(m, pv.x, pv.y, pv.hd, pv.dir);
      const style = S.cur === m ? { color: "#E0A33C", weight: 2.5, fill: true, fillColor: "#E0A33C", fillOpacity: 0.2, dashArray: null }
        : m.placed ? { color: "#35D0A5", weight: 2, fill: true, fillColor: "#35D0A5", fillOpacity: 0.16, dashArray: null }
        : { color: "#8CA0AD", weight: 1.5, fill: false, dashArray: "4 5" };
      if (!m.poly) {
        m.poly = L.polygon(pts, { ...style, interactive: false }).addTo(this._lAF);
        m.mk = L.marker([c.lat, c.lng], { interactive: false, icon: L.divIcon({ className: "", html: `<div class="hd">${m.h.zone}</div>`, iconSize: [22, 22], iconAnchor: [11, 11] }) }).addTo(this._lAF);
      } else { m.poly.setLatLngs(pts); m.poly.setStyle(style); m.mk.setLatLng([c.lat, c.lng]); }
    }
    const e = this.shadowRoot.getElementById("hint");
    if (e) e.textContent = `Auto-fit: pass ${S.pass} of 3 — ${S.cur ? "fitting zone " + S.cur.h.zone : "finishing"}…`;
  }
  _afCancel() {
    if (this._lAF) this._lAF.clearLayers();
    this._redraw(); this._renderMapToolbar();
    const e = this.shadowRoot.getElementById("hint"); if (e) e.textContent = "Auto-fit stopped — nothing was changed.";
  }
  _afFinish(S) {
    this._anim = null; this._lAF.clearLayers();
    let moved = 0;
    for (const m of S.movers) {
      const h = m.h, d = Math.hypot(m.x - m.x0, m.y - m.y0);
      if (d > 0.05) { const ll = this._toLatLng(m.x, m.y); h.lat = ll.lat; h.lng = ll.lng; moved = Math.max(moved, d); }
      h.heading = +(((m.hd % 360) + 360) % 360).toFixed(1); h.reverse = m.dir * this._sysDir() < 0; h.calibrated = true;
      this._map.zones[h.zone] = this._ctrlShapeLL(h);
    }
    const { yard, cov, g } = S, a = g * g; let lawn = 0, wet = 0, dbl = 0;
    for (let c = 0; c < yard.length; c++) if (yard[c] === 1) { lawn++; if (cov[c]) { wet++; if (cov[c] > 1) dbl++; } }
    const per = S.movers.map((m) => { let o = 0, ob = 0; for (const c of m.cells) { if (yard[c] === 0) o++; else if (yard[c] === 2) ob++; } return { zone: m.h.zone, off: o * a, obs: ob * a }; });
    this._afReport = { n: S.movers.length, lawn: lawn * a, wet: wet * a, dbl: dbl * a, per, moved, drift: S.drift, undo: S.undo };
    this._dirty = true; this._redraw(); this._renderMapToolbar(); this._renderAfReport();
  }
  _renderAfReport() {
    const el = this.shadowRoot.getElementById("afreport"); if (!el) return;
    const r = this._afReport; if (!r) { el.className = ""; el.innerHTML = ""; return; }
    const sq = (v) => Math.round(v).toLocaleString() + " sq ft";
    const pct = r.lawn ? Math.round(100 * r.wet / r.lawn) : 0;
    const offTot = r.per.reduce((s, o) => s + o.off, 0), obsTot = r.per.reduce((s, o) => s + o.obs, 0);
    const worst = r.per.filter((o) => o.off >= 10).sort((x, y) => y.off - x.off).slice(0, 3);
    el.className = "afrep";
    if (r.kind === "coverage") {
      const dot = (c) => `<i class="sw" style="background:${c}"></i>`;
      const obsT = r.obs || 0;
      el.innerHTML = `<div class="st"><span><b>Coverage of your zones as drawn</b></span>
        <span>Lawn watered <b>${pct}%</b> <span class="m">(${sq(r.wet)} of ${sq(r.lawn)})</span></span>
        <span>${dot("#e65050")}Dry lawn <b>${sq(r.lawn - r.wet)}</b></span>
        <span class="${r.dbl >= 50 ? "bad" : ""}">${dot("#f0b43c")}Overlap <b>${sq(r.dbl)}</b>${r.top.length ? ` <span class="m">(${r.top.map((t) => `zones ${t.a} & ${t.b}: ${Math.round(t.v)}`).join(", ")})</span>` : ""}</span>
        <span class="${offTot >= 25 ? "bad" : ""}">${dot("#aa6ee6")}Off the yard <b>${sq(offTot + obsT)}</b>${worst.length ? ` <span class="m">(${worst.map((o) => "zone " + o.zone + ": " + Math.round(o.off)).join(", ")}${obsT >= 10 ? ", on obstacles: " + Math.round(obsT) : ""})</span>` : ""}</span>
        ${r.stale ? `<span class="bad">Zones have changed since \u2014 check again.</span>` : ""}
        </div><div class="act"><button class="b" id="afclose" title="Hide" aria-label="Hide">\u00d7</button></div>`;
      el.querySelector("#afclose").addEventListener("click", () => { this._afReport = null; this._clearCoverage(); this._renderAfReport(); });
      return;
    }
    el.innerHTML = `<div class="st"><span><b>Auto-fit placed ${r.n} zone${r.n > 1 ? "s" : ""}</b></span>
      <span>Lawn watered <b>${pct}%</b> <span class="m">(${sq(r.wet)} of ${sq(r.lawn)})</span></span>
      <span>Gaps <b>${sq(r.lawn - r.wet)}</b></span>
      <span>Overlap <b>${sq(r.dbl)}</b></span>
      <span class="${offTot >= 25 ? "bad" : ""}">Off the yard <b>${sq(offTot)}</b>${worst.length ? ` <span class="m">(${worst.map((o) => "zone " + o.zone + ": " + Math.round(o.off)).join(", ")})</span>` : ""}</span>
      ${obsTot >= 10 ? `<span class="bad">On obstacles <b>${sq(obsTot)}</b></span>` : ""}
      <span class="m">${r.drift ? (r.moved > 0.05 ? `Heads moved up to ${r.moved.toFixed(1)} ft.` : "No head needed to move.") : "Head positions kept."} Not saved yet.</span>
      </div><div class="act"><button class="b" id="afundo">Undo</button><button class="b" id="afclose" title="Dismiss" aria-label="Dismiss">×</button></div>`;
    el.querySelector("#afundo").addEventListener("click", () => this._afUndoRun());
    el.querySelector("#afclose").addEventListener("click", () => { this._afReport = null; this._renderAfReport(); });
  }
  _afUndoRun() {
    const r = this._afReport; if (!r || !r.undo) return;
    this._map.heads = r.undo.heads; this._map.zones = r.undo.zones;
    this._afReport = null; this._dirty = true; this._redraw(); this._renderMapToolbar(); this._renderAfReport();
    const e = this.shadowRoot.getElementById("hint"); if (e) e.textContent = "Auto-fit undone.";
  }

  _inPoly(lat, lng, pts) {
    let c = false;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      if (((pts[i].lat > lat) !== (pts[j].lat > lat)) &&
          (lng < (pts[j].lng - pts[i].lng) * (lat - pts[i].lat) / (pts[j].lat - pts[i].lat) + pts[i].lng)) c = !c;
    }
    return c;
  }
  _autoLayout() {
    if (!this._map.heads.length) return;
    if (Object.keys(this._map.zones).length && !confirm("Replace existing zone shapes with auto-generated ones?")) return;
    this._anchor = this._homeLatLng();
    const obs = (this._map.obstacles || []).filter((o) => o.points && o.points.length >= 3);
    const pieces = (this._map.boundaries || []).filter((b) => b.points && b.points.length >= 3);
    const ft = (pts) => pts.map((p) => this._toFeet(p.lat, p.lng));
    const maxR = this._maxThrow();
    const all = this._map.heads.map((h) => ({ id: h.id, zone: h.zone, src: h, maxR, ...this._toFeet(h.lat, h.lng) }));
    const obstacles = obs.map((o) => ft(o.points));
    const notes = [], zones = {};
    for (const h of all) {
      if (h.zone == null) continue;                       // unassigned: still blocks neighbours, gets no zone
      if (obs.some((o) => this._inPoly(h.src.lat, h.src.lng, o.points))) { zones[h.zone] = []; notes.push(`zone ${h.zone} is inside an obstacle`); continue; }
      let piece = null, from = h;
      if (pieces.length) {
        // a head on the lawn's edge may sit on, or just outside, the line you drew:
        // spray is worked out from the nearest point on the lawn
        let best = null, bd = Infinity;
        for (const b of pieces) {
          const P = ft(b.points), s = AL.snapIn(h.x, h.y, P, 3);
          if (s) { const d = Math.hypot(s.x - h.x, s.y - h.y); if (d < bd) { bd = d; best = { P, s }; } }
        }
        if (!best) { zones[h.zone] = []; notes.push(`zone ${h.zone}'s head is more than 3 ft outside every yard area`); continue; }
        piece = best.P; from = { ...h, x: best.s.x, y: best.s.y };
      }
      const poly = AL.zoneFor(from, all, piece, obstacles);
      zones[h.zone] = poly.map((p) => this._toLatLng(p.x, p.y));
    }
    const un = all.filter((h) => h.zone == null).length;
    if (un) notes.push(`${un} head${un > 1 ? "s have" : " has"} no zone number yet (assign to generate)`);
    this._map.zones = zones; this._dirty = true; this._redraw();
    this._animateBuild();
    if (notes.length) { const h = this.shadowRoot.getElementById("hint"); if (h) h.textContent = "Auto-layout: " + notes.join("; ") + "."; }
  }

  _renderMapToolbar() {
    const tb = this.shadowRoot.getElementById("tb"); if (!tb) return;
    const saveBtn = `<button id="save" class="save">${this._saveMsg || (this._dirty ? "Save changes" : "Saved")}</button>`;
    if (!this._edit) { this._setHint(); return; }
    const sh = this._selHeadObj();
    const seg = (k, l) => `<button data-sub="${k}" class="${this._sub === k ? "on" : ""}">${l}</button>`;
    let row2 = "";
    if (this._sub === "areas") {
      row2 = `<button id="newshape" ${this._curBound != null ? "disabled" : ""}>+ New yard area</button>
        <button id="finish" ${this._curBound != null ? "" : "disabled"}>Finish area</button>
        <span class="lbl">${this._map.boundaries.length} area${this._map.boundaries.length === 1 ? "" : "s"}</span>`;
    } else if (this._sub === "obstacles") {
      row2 = `<span class="lbl">Type</span><select id="obstype"><option value="house">House</option><option value="bed">Bed</option><option value="patio">Patio</option><option value="other">Other</option></select>
        <button id="newshape" ${this._curObs != null ? "disabled" : ""}>+ New obstacle</button>
        <button id="finish" ${this._curObs != null ? "" : "disabled"}>Finish obstacle</button>`;
    } else if (this._sub === "heads") {
      const names = {}; for (const z of ((this._data && this._data.zones) || [])) names[z.zone] = this._zoneMeta(z.zone).name;
      const used = {}; for (const h of this._map.heads) if (h.zone != null) used[h.zone] = h.id;
      let aopts = `<option value="">${sh ? (sh.zone != null ? "Zone " + sh.zone : "Assign zone…") : "Select a head first"}</option>`;
      if (sh) {
        aopts += `<option value="none">— unassigned —</option>`;
        const f = this._features();
        const list = f && f.zones.length ? f.zones.slice().sort((a, b) => a - b) : Array.from({ length: MAX_ZONES }, (_, i) => i + 1);
        for (const n of list) aopts += `<option value="${n}">${n}${names[n] ? this._esc(" \u2014 " + names[n]) : ""}${used[n] && used[n] !== sh.id ? " (swap)" : ""}</option>`;
      }
      const ht = (k, l) => `<button data-ht="${k}" class="${this._headTool === k ? "on" : ""}">${l}</button>`;
      row2 = `<span class="seg">${ht("place", "Place")}${ht("move", "Select / move")}${ht("orient", "Orient")}</span>
        <span class="lbl">Zone</span><select id="assign" ${sh ? "" : "disabled"}>${aopts}</select>
        <button id="delhead" ${sh ? "" : "disabled"} title="remove the selected head (or press Delete)">Delete head</button>
        ${this._headTool === "orient" ? `<button id="flipdir" ${this._ctrlShape(sh) ? "" : "disabled"}>${sh && sh.reverse ? "Sweep: reversed" : "Sweep: normal"}</button>
        <button id="ctrlshape" ${this._ctrlShape(sh) ? "" : "disabled"}>Use controller shape</button>` : ""}`;
    } else if (this._sub === "zones") {
      const assigned = this._map.heads.filter((h) => h.zone != null).sort((a, b) => a.zone - b.zone);
      const opts = assigned.map((h) => `<option value="${h.zone}" ${this._selZone === h.zone ? "selected" : ""}>${h.zone}. ${this._esc(this._zoneMeta(h.zone).name)}</option>`).join("");
      row2 = `<span class="lbl">Zone</span><select id="zonesel">${this._selZone == null ? '<option value="">Pick a zone…</option>' : ""}${opts || '<option value="">(no numbered heads yet)</option>'}</select>
        ${this._ctrlShape(sh) ? `<span class="seg"><button data-zt="fit" class="${this._zoneTool === "fit" ? "on" : ""}">Fit shape</button><button data-zt="points" class="${this._zoneTool === "points" ? "on" : ""}">Edit points</button></span>
        ${this._zoneTool === "fit" ? `<button id="flipdir">${sh.reverse ? "Sweep: reversed" : "Sweep: normal"}</button>` : ""}` : ""}
        <span class="lbl" style="margin-left:8px">All zones</span>
        ${this._anim && this._anim.autofit ? `<button id="afstop" class="on">Stop auto-fit</button>`
          : `<button id="autofit" ${assigned.some((h) => this._ctrlShape(h)) ? "" : "disabled"} title="Turn each head's stored controller shape until the zones fill your yard and fit against each other">Auto-fit</button>
        ${sh && sh.zone != null && this._ctrlShape(sh) ? `<button id="autofit1" title="Fit only this zone, against the others as they are">Auto-fit zone ${sh.zone}</button>` : ""}
        <select id="afdrift" title="How far Auto-fit may move each head from where you placed it">${[[0, "Heads stay put"], [2, "Heads may move 2 ft"], [5, "Heads may move 5 ft"], [10, "Heads may move 10 ft"]]
          .map(([v, l]) => `<option value="${v}" ${v === this._afDriftVal() ? "selected" : ""}>${l}</option>`).join("")}</select>`}
        <button id="covchk" ${Object.values(this._map.zones).some((z) => z && z.length >= 3) ? "" : "disabled"} title="measure gaps, overlap and spray off the yard for the zones as drawn">Check coverage</button>
        <button id="loadall" ${assigned.some((h) => this._ctrlShape(h)) ? "" : "disabled"} title="place every numbered head's stored controller outline on the map, as oriented now">Load controller shapes</button>
        <button id="auto" ${assigned.length ? "" : "disabled"} title="draw each zone as the area its head reaches before a neighbour's, the yard edge or an obstacle">Auto-layout</button>
        <select id="profsel" title="load a saved set of zone shapes"><option value="">Profile: ${this._esc(this._activeName())}</option>${(this._map.profiles || []).map((p) => `<option value="${p.id}">Load: ${this._esc(p.name)}</option>`).join("")}</select>`;
    }
    tb.innerHTML = `<div class="tools"><span class="lbl">Editing:</span><span class="seg">${seg("areas", "Yard areas")}${seg("obstacles", "Obstacles")}${seg("heads", "Heads")}${seg("zones", "Zones")}</span>
        <span class="spacer"></span>${saveBtn}</div>
      <div class="tools sub">${row2}</div>`;
    const on = (id, fn) => { const el = tb.querySelector("#" + id); if (el) el.addEventListener(el.tagName === "SELECT" ? "change" : "click", () => fn(el)); };
    tb.querySelectorAll("[data-sub]").forEach((b) => b.addEventListener("click", () => { this._finishShape(true); this._sub = b.dataset.sub; this._applyMode(); this._renderMapToolbar(); this._redraw(); }));
    tb.querySelectorAll("[data-zt]").forEach((b) => b.addEventListener("click", () => { this._zoneTool = b.dataset.zt; this._renderMapToolbar(); this._redraw(); }));
    tb.querySelectorAll("[data-ht]").forEach((b) => b.addEventListener("click", () => { this._headTool = b.dataset.ht; this._applyMode(); this._renderMapToolbar(); this._redraw(); }));
    on("save", () => this._saveMap());
    on("newshape", () => { this._finishShape(true); if (this._sub === "areas") { this._map.boundaries.push({ points: [] }); this._curBound = this._map.boundaries.length - 1; } else { this._map.obstacles.push({ type: this._obsType || "house", points: [] }); this._curObs = this._map.obstacles.length - 1; } this._renderMapToolbar(); this._setHint(); });
    on("finish", () => this._finishShape());
    on("obstype", (el) => { this._obsType = el.value; });
    const ot = tb.querySelector("#obstype"); if (ot) ot.value = this._obsType || "house";
    on("assign", (el) => { if (el.value === "") return; this._assignZone(el.value === "none" ? null : parseInt(el.value, 10)); });
    on("flipdir", () => { const h = this._selHeadObj(); if (!h) return; h.reverse = !h.reverse; this._dirty = true; if (this._isFitting()) this._fitCommit(h); else { this._renderMapToolbar(); this._redraw(); } });
    on("ctrlshape", () => this._useCtrlShape());
    on("delhead", () => this._deleteHead(this._selHeadObj()));
    on("zonesel", (el) => { const n = parseInt(el.value, 10); if (isNaN(n)) return; this._selectHead(this._map.heads.find((h) => h.zone === n)); this._renderMapToolbar(); this._redraw(); });
    on("auto", () => this._autoLayout());
    on("autofit", () => this._autoFit());
    on("covchk", () => this._checkCoverage());
    on("autofit1", () => { const h = this._selHeadObj(); if (h) this._autoFit(h.zone); });
    on("afstop", () => this._stopAnim());
    on("afdrift", (el) => { this._afDrift = parseFloat(el.value); });
    on("loadall", () => this._loadAllCtrlShapes());
    on("profsel", (el) => { if (el.value) this._loadProfile(el.value); });
    this._setHint();
  }
  _setHint() {
    const h = this.shadowRoot.getElementById("hint"); if (!h) return;
    const sh = this._selHeadObj();
    if (!this._edit) return;
    const z = this._selZone != null ? "zone " + this._selZone : null;
    const map = {
      boundary: this._curBound != null ? "Click the map to add points to this yard area, then Finish area. Separate pieces of yard are separate areas." : "Drag a point to move it; double-click a point to delete it. + New yard area starts another piece.",
      obstacle: this._curObs != null ? `Click the map to outline the ${this._obsType || "house"}, then Finish obstacle. Auto-layout keeps spray off these.` : "Drag a point to move it; double-click to delete. + New obstacle outlines a house, bed or patio.",
      head: "Click the map to drop a head. It starts unnumbered (?) — pick its zone in the Zone menu. Place stays on until you pick another tool; a stray head can be removed with Delete head.",
      headsel: "Click a head to select it, then drag to move it. Delete head (or the Delete key) removes it.",
      orient: sh ? (this._ctrlShape(sh) ? "Drag the orange handle until the dotted outline (the controller's stored shape) lines up with the yard. Flip Sweep if it comes out mirrored, then Use controller shape." : "Drag the orange handle to where this head's stream points at startup.") : "Click a head to orient it.",
      zone: this._isFitting() ? `Fitting ${z}: drag the head to move its outline and the \u21bb handle to turn it until it matches the lawn (flip Sweep if it's mirrored). This sets where the head is and which way it faces. Edit points switches to point-by-point editing.` : z ? `Editing ${z}: click the map to add a point, drag to move, double-click to delete. Dashed ring = ${this._maxThrow().toFixed(1)} ft, this system's maximum throw (set in Settings). Points ${(this._map.zones[this._selZone] || []).length} / ${MAX_POINTS}.` : "Pick a zone (or click one on the map) to edit its shape.",
    };
    let t = map[this._mode] || "";
    if (sh && sh.zone == null && this._sub === "heads" && this._headTool !== "place") t = "This head has no zone number — pick one in the Zone menu. " + t;
    h.textContent = t;
  }
  _esc(s) { return String(s == null ? "" : s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c])); }
}
customElements.define("watershed-panel", WatershedPanel);
