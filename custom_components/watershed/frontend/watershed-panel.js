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

const MAX_POINTS = 50, MAX_THROW_FT = 36, MAX_ZONES = 16;
const FT_PER_M = 3.28084, M_PER_DEG = 111320;
const OBSTACLE_TYPES = { house: "#8892a0", bed: "#7a9a5a", patio: "#b6a06a", other: "#9a7db0" };
const OSM_URL = "https://tile.openstreetmap.org/{z}/{x}/{y}.png";
const ESRI_URL = "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}";

/* ---- auto-layout geometry (works in planar feet) ---- */
const AL = {
  rayToSeg(ox, oy, dx, dy, ax, ay, bx, by) {
    const ex = bx - ax, ey = by - ay, den = dx * ey - dy * ex;
    if (Math.abs(den) < 1e-12) return Infinity;
    const t = ((ax - ox) * ey - (ay - oy) * ex) / den, s = ((ax - ox) * dy - (ay - oy) * dx) / den;
    return (t > 1e-9 && s >= -1e-9 && s <= 1 + 1e-9) ? t : Infinity;
  },
  rayToPoly(ox, oy, dx, dy, poly) {
    let m = Infinity;
    for (let i = 0; i < poly.length; i++) { const a = poly[i], b = poly[(i + 1) % poly.length]; m = Math.min(m, AL.rayToSeg(ox, oy, dx, dy, a.x, a.y, b.x, b.y)); }
    return m;
  },
  perp(p, a, b) { const dx = b.x - a.x, dy = b.y - a.y, L = Math.hypot(dx, dy) || 1e-9; return Math.abs((p.x - a.x) * dy - (p.y - a.y) * dx) / L; },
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
      let r = MAX_THROW_FT;
      if (boundary && boundary.length >= 3) r = Math.min(r, AL.rayToPoly(h.x, h.y, dx, dy, boundary));
      if (obstacles) for (const ob of obstacles) { if (ob.length >= 3) r = Math.min(r, AL.rayToPoly(h.x, h.y, dx, dy, ob)); }
      for (const j of heads) {
        if (j === h) continue;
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
    this._tab = "dashboard"; this._data = null; this._error = null; this._built = false;
    this._map = null;            // saved layout {heads,boundaries,obstacles,zones,profiles,satellite,center}
    this._mode = "select"; this._selZone = null;
    this._lmap = null; this._anchor = null; this._saveMsg = ""; this._dirty = false;
  }
  set hass(h) {
    this._hass = h;
    if (!this._built) { this._built = true; this._build(); this._refresh(); this._loadMap(); this._timer = setInterval(() => this._refresh(), 10000); }
  }
  disconnectedCallback() { if (this._timer) clearInterval(this._timer); if (this._lmap) { this._lmap.remove(); this._lmap = null; } }

  async _refresh() {
    if (!this._hass) return;
    try { this._data = await this._hass.connection.sendMessagePromise({ type: "watershed/get_data" }); this._error = null; }
    catch (e) { this._error = (e && e.message) || "Couldn't reach the controller."; }
    if (this._tab === "dashboard" || this._tab === "schedule") this._renderBody(); else this._updateHeader();
  }
  async _loadMap() {
    const def = { heads: [], boundaries: [], obstacles: [], zones: {}, profiles: [], activeProfile: null, satellite: { provider: "none", url: "", layer: "osm" }, center: null };
    try { this._map = await this._hass.connection.sendMessagePromise({ type: "watershed/get_map" }); } catch (e) { this._map = def; }
    const m = this._map = (this._map && typeof this._map === "object") ? this._map : def;
    if (!Array.isArray(m.boundaries)) m.boundaries = (Array.isArray(m.boundary) && m.boundary.length) ? [{ points: m.boundary }] : [];
    delete m.boundary;
    for (const k of ["heads", "boundaries", "obstacles"]) if (!Array.isArray(m[k])) m[k] = [];
    if (!m.zones || typeof m.zones !== "object") m.zones = {};
    if (!m.satellite) m.satellite = def.satellite;
    if (!Array.isArray(m.profiles)) m.profiles = [];
    if (!("activeProfile" in m)) m.activeProfile = null;
    // migrate away from any old feet-based schema (heads without lat)
    m.heads = m.heads.filter((h) => typeof h.lat === "number" && typeof h.lng === "number");
    m.heads.forEach((h, i) => { if (!h.id) h.id = "h" + Date.now().toString(36) + i; if (h.zone === undefined) h.zone = null; });
    if (this._tab === "map") this._renderBody();
  }
  async _saveMap() {
    this._map.updated = new Date().toISOString();
    try { await this._hass.connection.sendMessagePromise({ type: "watershed/save_map", map: this._map }); this._dirty = false; this._saveMsg = "Saved"; }
    catch (e) { this._saveMsg = "Save failed (kept locally)"; }
    this._renderMapToolbar(); setTimeout(() => { this._saveMsg = ""; this._renderMapToolbar(); }, 2500);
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
        .wrap{max-width:1180px;margin:0 auto;padding:16px 20px 60px;}
        header{display:flex;align-items:center;gap:14px;padding:6px 0 14px;}
        header h1{font-size:18px;font-weight:700;margin:0;} header .id{color:var(--sub);font-size:13px;}
        .pill{margin-left:auto;font-size:12px;padding:4px 10px;border-radius:999px;background:#13241c;color:var(--teal);border:1px solid #1d3a2c;}
        .pill.run{background:#132a16;color:var(--green);}
        nav{display:flex;gap:4px;border-bottom:1px solid var(--line);margin-bottom:16px;}
        nav button{background:none;border:0;color:var(--sub);padding:10px 14px;font-size:14px;cursor:pointer;border-bottom:2px solid transparent;}
        nav button.on{color:var(--ink);border-bottom-color:var(--teal);}
        .grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(230px,1fr));gap:12px;}
        .card{background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:14px;}
        .card h3{margin:0 0 4px;font-size:14px;} .card .sub{color:var(--sub);font-size:12px;}
        .zrow{display:flex;align-items:center;gap:10px;} .dot{width:9px;height:9px;border-radius:50%;background:#394a57;flex:none;} .dot.on{background:var(--green);}
        .kv{display:flex;justify-content:space-between;font-size:13px;padding:3px 0;} .kv span:last-child{color:var(--sub);}
        .revs{display:flex;gap:3px;margin-top:6px;} .revs b{font-size:10px;color:var(--sub);width:16px;text-align:center;}
        .revbar{height:18px;border-radius:3px;background:#1d2a33;display:flex;align-items:flex-end;} .revbar i{display:block;width:100%;background:var(--teal);border-radius:3px;}
        table{width:100%;border-collapse:collapse;font-size:13px;} th,td{text-align:left;padding:8px 10px;border-bottom:1px solid var(--line);} th{color:var(--sub);font-weight:600;}
        .muted{color:var(--sub);} .note{color:var(--sub);font-size:12px;margin-top:10px;} .err{background:#2a1416;border:1px solid #512;color:#f6a;padding:10px 12px;border-radius:10px;font-size:13px;}
        .tools{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-bottom:10px;}
        .tools button{background:#1b242d;border:1px solid var(--line);color:var(--ink);padding:6px 11px;border-radius:8px;font-size:13px;cursor:pointer;}
        .tools button.on{background:#123;border-color:var(--teal);color:var(--teal);}
        .tools .spacer{flex:1;} .tools select,.tools input{background:#1b242d;border:1px solid var(--line);color:var(--ink);padding:6px 8px;border-radius:8px;font-size:13px;}
        .save{background:#123a2b !important;border-color:#1d5c43 !important;color:var(--teal) !important;}
        .hint{color:var(--sub);font-size:12px;margin:6px 0;}
        #lmap{width:100%;height:560px;border:1px solid var(--line);border-radius:12px;background:#0b1013;}
        .hd{width:22px;height:22px;border-radius:50%;background:var(--amber);color:#1b222a;font:700 12px Inter,sans-serif;display:flex;align-items:center;justify-content:center;border:2px solid #1b222a;box-shadow:0 0 0 1px #0007;}
        .hd.sel{border-color:var(--teal);box-shadow:0 0 0 2px var(--teal);}
        .hd.un{background:#5b6670;color:#e8eef2;}
        .vtx{width:12px;height:12px;border-radius:50%;background:#0b1013;border:2px solid var(--teal);}
        .ohandle{width:14px;height:14px;border-radius:50%;background:var(--amber);border:2px solid #1b222a;}
        .ovtx{width:11px;height:11px;border-radius:2px;background:#0b1013;border:2px solid #888;}
        .bvtx{width:11px;height:11px;border-radius:50%;background:#0b1013;border:2px solid var(--blue);}
        .leaflet-container{background:#0b1013;font-family:inherit;}
      </style>
      <div class="wrap">
        <header><h1>Watershed</h1><span class="id" id="cid"></span><span class="pill" id="state">...</span></header>
        <nav id="nav">
          <button data-t="dashboard" class="on">Dashboard</button>
          <button data-t="schedule">Schedule</button>
          <button data-t="map">Map &amp; editor</button>
          <button data-t="profiles">Profiles</button>
        </nav>
        <div id="body"></div>
      </div>`;
    this.shadowRoot.getElementById("nav").addEventListener("click", (e) => {
      const b = e.target.closest("button[data-t]"); if (!b) return;
      this._tab = b.dataset.t;
      for (const el of this.shadowRoot.querySelectorAll("nav button")) el.classList.toggle("on", el.dataset.t === this._tab);
      if (this._lmap && this._tab !== "map") { this._lmap.remove(); this._lmap = null; }
      this._renderBody();
    });
  }

  _updateHeader() {
    const d = this._data; if (!d) return;
    this.shadowRoot.getElementById("cid").textContent = "#" + d.controller_id + "  -  fw " + (d.system_info.controller.version || "?");
    const st = this.shadowRoot.getElementById("state");
    st.textContent = d.running ? "Watering" : (d.idle ? "Idle" : "Busy"); st.className = "pill" + (d.running ? " run" : "");
  }

  _renderBody() {
    const body = this.shadowRoot.getElementById("body"); if (!body) return;
    this._updateHeader();
    if (this._error && (this._tab === "dashboard" || this._tab === "schedule")) { body.innerHTML = `<div class="err">${this._esc(this._error)}</div>`; return; }
    if (this._tab === "dashboard") body.innerHTML = this._dashboard();
    else if (this._tab === "schedule") body.innerHTML = this._schedule();
    else if (this._tab === "profiles") { body.innerHTML = this._profiles(); this._wireProfiles(); }
    else if (this._tab === "map") this._renderMap(body);
  }

  _dashboard() {
    const d = this._data; if (!d) return `<div class="muted">Loading...</div>`;
    const zones = d.zones.map((z) => {
      const mx = Math.max(1, ...z.schedule_revs);
      const bars = z.schedule_revs.slice(0, 4).map((r, i) => `<div style="flex:1"><div class="revbar"><i style="height:${Math.round((r / mx) * 100)}%"></i></div><b>${"ABCD"[i]}</b></div>`).join("");
      return `<div class="card"><div class="zrow"><span class="dot ${z.is_running ? "on" : ""}"></span><h3>${this._esc(z.name || "Zone " + z.zone)}</h3></div>
        <div class="kv"><span>Status</span><span>${this._esc(z.status)}</span></div><div class="kv"><span>Water adj</span><span>${z.water_adjust}</span></div><div class="revs">${bars}</div></div>`;
    }).join("");
    const lim = d.system_info.limits;
    return `<div class="grid" style="margin-bottom:16px">
      <div class="card"><h3>${d.dashboard.enabled_zones.length}</h3><div class="sub">enabled zones</div></div>
      <div class="card"><h3>${d.schedules.length} / ${lim.max_schedules}</h3><div class="sub">schedules used</div></div>
      <div class="card"><h3>${d.dashboard.error_count}</h3><div class="sub">errors</div></div>
      <div class="card"><h3>${d.system_info.controller.weather_adjust}x</h3><div class="sub">weather adjust</div></div>
    </div><div class="grid">${zones}</div><div class="note">Live from the controller over your LAN. Read-only in this release.</div>`;
  }
  _schedule() {
    const d = this._data; if (!d) return `<div class="muted">Loading...</div>`;
    const rows = d.schedules.map((s) => `<tr><td>${this._esc(s.name)}</td><td>${this._esc(s.type)}</td><td>${this._esc(s.start_time)}</td><td>${this._esc(s.duration)}</td><td>${s.enabled ? "on" : "<span class='muted'>off</span>"}</td></tr>`).join("");
    return `<table><thead><tr><th>Name</th><th>Type</th><th>Start</th><th>Duration</th><th>Enabled</th></tr></thead><tbody>${rows}</tbody></table>
      <div class="note">The controller allows ${d.system_info.limits.max_schedules} schedules. The coverage scheduler runs on top of these and arrives with the control phase.</div>`;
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
    this._saveMap(); this._tab = "map";
    for (const el of this.shadowRoot.querySelectorAll("nav button")) el.classList.toggle("on", el.dataset.t === "map");
    this._renderBody();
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
    body.innerHTML = `<div id="tb"></div><div class="hint" id="hint"></div><div id="lmap"></div>
      <div class="note">Base map OpenStreetMap; turn on Satellite in the layer control (top-right). Your layout is saved in Home Assistant, not on the controller.</div>`;
    this._renderMapToolbar();
    try { await this._ensureLeaflet(); } catch (e) { this.shadowRoot.getElementById("lmap").innerHTML = `<div class="err">Map library failed to load.</div>`; return; }
    this._initMap();
  }

  _initMap() {
    const L = window.L, el = this.shadowRoot.getElementById("lmap"); if (!L || !el) return;
    if (this._lmap) { this._lmap.remove(); this._lmap = null; }
    const center = this._homeLatLng();
    this._anchor = center;
    const map = this._lmap = L.map(el, { center, zoom: 19, zoomControl: true, maxZoom: 22 });
    const osm = L.tileLayer(OSM_URL, { maxZoom: 22, maxNativeZoom: 19, attribution: "&copy; OpenStreetMap contributors" });
    const bases = { "Streets (OSM)": osm };
    const esri = L.tileLayer(ESRI_URL, { maxZoom: 22, maxNativeZoom: 19, attribution: "Tiles &copy; Esri" });
    bases["Satellite (Esri)"] = esri;
    const sat = this._map.satellite || {};
    if (sat.url) bases["Satellite (custom)"] = L.tileLayer(sat.url.replace("{key}", sat.key || ""), { maxZoom: 22, attribution: "Custom imagery" });
    (sat.layer === "esri" ? esri : (sat.layer === "custom" && bases["Satellite (custom)"]) ? bases["Satellite (custom)"] : osm).addTo(map);
    this._lHeads = L.layerGroup().addTo(map);
    this._lBound = L.layerGroup().addTo(map);
    this._lZones = L.layerGroup().addTo(map);
    this._lObstacles = L.layerGroup().addTo(map);
    this._lRing = L.layerGroup().addTo(map);
    L.control.layers(bases, { Heads: this._lHeads, Boundary: this._lBound, Zones: this._lZones, Obstacles: this._lObstacles }).addTo(map);
    map.on("baselayerchange", (e) => { this._map.satellite.layer = e.name.includes("Esri") ? "esri" : (e.name.includes("custom") ? "custom" : "osm"); this._dirty = true; this._renderMapToolbar(); });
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

  _mapClick(e) {
    const ll = { lat: +e.latlng.lat.toFixed(7), lng: +e.latlng.lng.toFixed(7) };
    if (this._mode === "head") {
      const h = { id: this._newId(), zone: null, ...ll };
      this._map.heads.push(h); this._selectHead(h); this._dirty = true; this._redraw(); this._renderMapToolbar();
    } else if (this._mode === "boundary") {
      if (this._curBound == null || !this._map.boundaries[this._curBound]) { this._map.boundaries.push({ points: [ll] }); this._curBound = this._map.boundaries.length - 1; }
      else this._map.boundaries[this._curBound].points.push(ll);
      this._dirty = true; this._redraw();
    } else if (this._mode === "zone" && this._selZone != null) {
      const poly = this._map.zones[this._selZone] || (this._map.zones[this._selZone] = []);
      if (poly.length < MAX_POINTS) { poly.push(ll); this._dirty = true; this._redraw(); }
    } else if (this._mode === "obstacle") {
      if (this._curObs == null || !this._map.obstacles[this._curObs]) { this._map.obstacles.push({ type: this._obsType || "house", points: [ll] }); this._curObs = this._map.obstacles.length - 1; }
      else this._map.obstacles[this._curObs].points.push(ll);
      this._dirty = true; this._redraw();
    }
  }
  _finishShape() {
    if (this._curBound != null && this._map.boundaries[this._curBound] && this._map.boundaries[this._curBound].points.length < 3) this._map.boundaries.splice(this._curBound, 1);
    if (this._curObs != null && this._map.obstacles[this._curObs] && this._map.obstacles[this._curObs].points.length < 3) this._map.obstacles.splice(this._curObs, 1);
    this._curBound = null; this._curObs = null; this._redraw();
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

  _redraw() {
    const L = window.L, map = this._lmap; if (!L || !map) return;
    this._lHeads.clearLayers(); this._lBound.clearLayers(); this._lZones.clearLayers(); this._lObstacles.clearLayers(); this._lRing.clearLayers();
    const editable = (m) => this._mode === m || this._mode === "select";
    // obstacles (no-spray)
    this._map.obstacles.forEach((ob, oi) => {
      if (!ob.points || !ob.points.length) return;
      const col = OBSTACLE_TYPES[ob.type] || OBSTACLE_TYPES.other;
      const shape = ob.points.length >= 2 ? L[ob.points.length >= 3 ? "polygon" : "polyline"](ob.points.map((p) => [p.lat, p.lng]), { color: col, weight: 2, fillColor: col, fillOpacity: 0.35 }).addTo(this._lObstacles) : null;
      if (editable("obstacle")) ob.points.forEach((p, i) => this._vtx(this._lObstacles, p, `<div class="ovtx" style="border-color:${col}"></div>`, 11,
        (q) => { ob.points[i] = q; }, () => { ob.points.splice(i, 1); if (ob.points.length < 2) { this._map.obstacles.splice(oi, 1); this._curObs = null; } }, shape, () => ob.points));
    });
    // yard boundaries (one or more pieces, for non-contiguous yards)
    this._map.boundaries.forEach((b, bi) => {
      if (!b.points || !b.points.length) return;
      const cur = bi === this._curBound;
      const shape = b.points.length >= 2 ? L[b.points.length >= 3 ? "polygon" : "polyline"](b.points.map((p) => [p.lat, p.lng]), { color: "#4FA8E8", weight: cur ? 3 : 2, dashArray: "6 4", fillOpacity: 0.07 }).addTo(this._lBound) : null;
      if (editable("boundary")) b.points.forEach((p, i) => this._vtx(this._lBound, p, '<div class="bvtx"></div>', 11,
        (q) => { b.points[i] = q; }, () => { b.points.splice(i, 1); if (b.points.length < 2) { this._map.boundaries.splice(bi, 1); this._curBound = null; } }, shape, () => b.points));
    });
    // zones
    for (const [zn, poly] of Object.entries(this._map.zones)) {
      if (!poly || poly.length < 2) continue;
      const sel = parseInt(zn, 10) === this._selZone;
      const shape = L.polygon(poly.map((p) => [p.lat, p.lng]), { color: "#35D0A5", weight: 2, fillOpacity: sel ? 0.18 : 0.08 }).addTo(this._lZones);
      if (sel && (this._mode === "zone" || this._mode === "select")) poly.forEach((p, i) => this._vtx(this._lZones, p, '<div class="vtx"></div>', 12,
        (q) => { poly[i] = q; }, () => { poly.splice(i, 1); }, shape, () => poly));
    }
    const sh = this._selHeadObj();
    // throw ring around the selected head
    if (sh && this._mode === "zone") L.circle([sh.lat, sh.lng], { radius: MAX_THROW_FT / FT_PER_M, color: "#E0A33C", weight: 1.5, dashArray: "4 4", fill: false, opacity: 0.6 }).addTo(this._lRing);
    // heading arrow + (orient mode) draggable handle
    this._ctrlOverlay = null;
    if (sh && (this._mode === "orient" || this._mode === "zone")) {
      const cl = this._ctrlShapeLL(sh);
      if (cl) this._ctrlOverlay = L.polygon(cl.map((q) => [q.lat, q.lng]), { color: "#c9d4dc", weight: 2, dashArray: "2 5", fill: false, interactive: false }).addTo(this._lRing);
    }
    if (sh && (this._mode === "orient" || typeof sh.heading === "number")) this._redrawHeading(sh, this._mode === "orient");
    // heads
    for (const h of this._map.heads) {
      const sel = h.id === this._selHead, un = h.zone == null;
      const mk = L.marker([h.lat, h.lng], { draggable: true, icon: L.divIcon({ className: "", html: `<div class="hd ${sel ? "sel" : ""} ${un ? "un" : ""}">${un ? "?" : h.zone}</div>`, iconSize: [22, 22], iconAnchor: [11, 11] }) }).addTo(this._lHeads);
      mk.on("drag", (ev) => { const ll = ev.target.getLatLng(); h.lat = +ll.lat.toFixed(7); h.lng = +ll.lng.toFixed(7); this._dirty = true; });
      mk.on("dragend", () => this._redraw());
      mk.on("click", (ev) => { L.DomEvent.stop(ev); this._selectHead(h); if (this._mode !== "orient") this._mode = h.zone != null ? "zone" : "select"; this._redraw(); this._renderMapToolbar(); });
      mk.on("dblclick", (ev) => {
        L.DomEvent.stop(ev); this._map.heads = this._map.heads.filter((x) => x.id !== h.id);
        if (h.zone != null) delete this._map.zones[h.zone];
        if (this._selHead === h.id) this._selectHead(null);
        this._dirty = true; this._redraw(); this._renderMapToolbar();
      });
    }
    this._setHint();
    const sv = this.shadowRoot.getElementById("save"); if (sv) sv.textContent = this._saveMsg || (this._dirty ? "Save*" : "Save");
  }
  _redrawHeading(oh, withHandle) {
    const L = window.L; const hd = typeof oh.heading === "number" ? oh.heading : 0;
    const end = this._dest(oh.lat, oh.lng, hd, MAX_THROW_FT * 0.6);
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
  _ctrlShape(h) {
    const shapes = (this._data && this._data.zone_shapes) || {};
    const sh = h && h.zone != null ? shapes[String(h.zone)] : null;
    return sh && Array.isArray(sh.points) && sh.points.length >= 3 ? sh : null;
  }
  _ctrlShapeLL(h) {
    const sh = this._ctrlShape(h); if (!sh) return null;
    const hd = typeof h.heading === "number" ? h.heading : 0, dir = h.reverse ? -1 : 1;
    return sh.points.map((q) => {
      const d = this._dest(h.lat, h.lng, (hd + dir * q.angle_deg + 360) % 360, q.dist_ft);
      return { lat: +d.lat.toFixed(7), lng: +d.lng.toFixed(7) };
    });
  }
  _useCtrlShape() {
    const h = this._selHeadObj(); const cl = this._ctrlShapeLL(h);
    if (!cl) return;
    if (this._map.zones[h.zone] && this._map.zones[h.zone].length > 2 && !confirm(`Replace Zone ${h.zone}'s drawn shape with the controller's stored shape?`)) return;
    this._map.zones[h.zone] = cl; this._dirty = true; this._mode = "zone"; this._renderMapToolbar(); this._redraw();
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
    const all = this._map.heads.map((h) => ({ id: h.id, zone: h.zone, src: h, ...this._toFeet(h.lat, h.lng) }));
    const obstacles = obs.map((o) => ft(o.points));
    const notes = [], zones = {};
    for (const h of all) {
      if (h.zone == null) continue;                       // unassigned: still blocks neighbours, gets no zone
      if (obs.some((o) => this._inPoly(h.src.lat, h.src.lng, o.points))) { zones[h.zone] = []; notes.push(`zone ${h.zone} is inside an obstacle`); continue; }
      let piece = null;
      if (pieces.length) {
        piece = pieces.find((b) => this._inPoly(h.src.lat, h.src.lng, b.points));
        if (!piece) { zones[h.zone] = []; notes.push(`zone ${h.zone} is outside every yard boundary`); continue; }
      }
      const poly = AL.zoneFor(h, all, piece ? ft(piece.points) : null, obstacles);
      zones[h.zone] = poly.map((p) => this._toLatLng(p.x, p.y));
    }
    const un = all.filter((h) => h.zone == null).length;
    if (un) notes.push(`${un} head${un > 1 ? "s have" : " has"} no zone number yet (assign to generate)`);
    this._map.zones = zones; this._dirty = true; this._redraw();
    if (notes.length) { const h = this.shadowRoot.getElementById("hint"); if (h) h.textContent = "Auto-layout: " + notes.join("; ") + "."; }
  }

  _renderMapToolbar() {
    const tb = this.shadowRoot.getElementById("tb"); if (!tb) return;
    const assigned = this._map.heads.filter((h) => h.zone != null).sort((a, b) => a.zone - b.zone);
    const opts = assigned.map((h) => `<option value="${h.zone}" ${this._selZone === h.zone ? "selected" : ""}>Zone ${h.zone}</option>`).join("");
    const names = {}; for (const z of ((this._data && this._data.zones) || [])) names[z.zone] = z.name;
    const sh = this._selHeadObj();
    const used = {}; for (const h of this._map.heads) if (h.zone != null) used[h.zone] = h.id;
    let aopts = `<option value="">${sh ? (sh.zone != null ? "Zone " + sh.zone : "Assign zone…") : "Select a head"}</option>`;
    if (sh) {
      aopts += `<option value="none">— unassigned —</option>`;
      for (let n = 1; n <= MAX_ZONES; n++) {
        const nm = names[n] ? " — " + names[n] : "";
        const tag = used[n] && used[n] !== sh.id ? " (swap)" : "";
        aopts += `<option value="${n}">${n}${this._esc(nm)}${tag}</option>`;
      }
    }
    const m = (n, l) => `<button data-mode="${n}" class="${this._mode === n ? "on" : ""}">${l}</button>`;
    const sat = this._map.satellite || {};
    tb.className = "tools";
    tb.innerHTML = `${m("select", "Select")}${m("head", "Place head")}
      <select id="assign" title="assign a zone number to the selected head" ${sh ? "" : "disabled"}>${aopts}</select>
      ${m("boundary", "Draw boundary")}${m("zone", "Edit zone")}${m("orient", "Orient head")}${m("obstacle", "Draw obstacle")}
      <select id="obstype" title="obstacle type"><option value="house">House</option><option value="bed">Bed</option><option value="patio">Patio</option><option value="other">Other</option></select>
      <button id="finish">Finish shape</button>
      <select id="zonesel">${opts || '<option value="">(no zones)</option>'}</select>
      <button id="ctrlshape" title="copy the controller's stored outline for this zone onto the map" ${this._ctrlShape(sh) ? "" : "disabled"}>Use controller shape</button>
      <button id="flipdir" title="the head sweeps the other way: mirror the controller outline" ${this._ctrlShape(sh) ? "" : "disabled"}>${sh && sh.reverse ? "Sweep: reversed" : "Sweep: normal"}</button>
      <button id="auto">Auto-layout</button><button id="fit">Fit</button>
      <select id="profsel" title="load a profile"><option value="">Profile: ${this._esc(this._activeName())}</option>${(this._map.profiles || []).map((p) => `<option value="${p.id}">Load: ${this._esc(p.name)}</option>`).join("")}</select>
      <span class="spacer"></span>
      <label class="muted" style="font-size:12px">sat URL <input id="saturl" placeholder="https://.../{z}/{x}/{y}?key={key}" style="width:150px" value="${this._esc(sat.url || "")}"></label>
      <input id="satkey" placeholder="key" style="width:70px" value="${this._esc(sat.key || "")}">
      <button id="save" class="save">${this._saveMsg || (this._dirty ? "Save*" : "Save")}</button>`;
    tb.querySelectorAll("button[data-mode]").forEach((b) => b.addEventListener("click", () => {
      if (b.dataset.mode !== this._mode) { this._curObs = null; this._curBound = null; }
      this._mode = b.dataset.mode; this._renderMapToolbar(); this._redraw();
    }));
    const as = tb.querySelector("#assign");
    if (as) as.addEventListener("change", () => { if (as.value === "") return; this._assignZone(as.value === "none" ? null : parseInt(as.value, 10)); });
    const zs = tb.querySelector("#zonesel");
    if (zs) zs.addEventListener("change", () => { const n = parseInt(zs.value, 10); this._selectHead(this._map.heads.find((h) => h.zone === n)); this._mode = "zone"; this._renderMapToolbar(); this._redraw(); });
    const ot = tb.querySelector("#obstype"); if (ot) { ot.value = this._obsType || "house"; ot.addEventListener("change", () => { this._obsType = ot.value; }); }
    tb.querySelector("#finish").addEventListener("click", () => this._finishShape());
    tb.querySelector("#auto").addEventListener("click", () => this._autoLayout());
    tb.querySelector("#ctrlshape").addEventListener("click", () => this._useCtrlShape());
    tb.querySelector("#flipdir").addEventListener("click", () => { const h = this._selHeadObj(); if (!h) return; h.reverse = !h.reverse; this._dirty = true; this._renderMapToolbar(); this._redraw(); });
    const ps = tb.querySelector("#profsel"); if (ps) ps.addEventListener("change", () => { if (ps.value) this._loadProfile(ps.value); });
    tb.querySelector("#fit").addEventListener("click", () => this._fit());
    tb.querySelector("#save").addEventListener("click", () => this._saveMap());
    const u = tb.querySelector("#saturl"), k = tb.querySelector("#satkey");
    const apply = () => { this._map.satellite.url = u.value.trim(); this._map.satellite.key = k.value.trim(); this._dirty = true; this._initMap(); };
    u.addEventListener("change", apply); k.addEventListener("change", apply);
    this._setHint();
  }
  _setHint() {
    const h = this.shadowRoot.getElementById("hint"); if (!h) return;
    const sh = this._selHeadObj();
    const z = this._selZone != null ? "Zone " + this._selZone : "(click a head with a zone number)";
    const map = {
      select: "Drag heads or any point to move it; double-click a point or head to delete it. Click a head to select it.",
      head: "Click the map to drop a head. It starts unnumbered (?) — then pick its zone in the “Assign zone” menu.",
      boundary: "Click to add points to this yard area; “Finish shape” closes it so you can start another (for yards in separate pieces). Drag points to adjust; double-click to remove.",
      zone: `Editing ${z}. Click to add a vertex, drag to move, double-click to delete. Dashed ring = ${MAX_THROW_FT} ft throw.`,
      orient: `Orient a head: click it, then drag the amber handle to where its stream points at startup. ${sh ? (this._ctrlShape(sh) ? "The dotted outline is the controller's stored shape: turn the handle (and flip Sweep if it's mirrored) until it lines up with the yard, then Use controller shape." : "Head selected.") : "Click a head."}`,
      obstacle: `Drawing a ${this._obsType || "house"} no-spray area. Click to add points; “Finish shape” completes it. Auto-layout clips zones around these.`,
    };
    let t = map[this._mode] || "";
    if (sh && sh.zone == null && this._mode !== "head") t = "Selected head has no zone number — pick one in “Assign zone”. " + t;
    if (this._mode === "zone" && this._selZone != null) t += `  Points ${(this._map.zones[this._selZone] || []).length} / ${MAX_POINTS}.`;
    h.textContent = t;
  }
  _esc(s) { return String(s == null ? "" : s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c])); }
}
customElements.define("watershed-panel", WatershedPanel);
