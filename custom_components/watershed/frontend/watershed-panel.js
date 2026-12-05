/*
 * Watershed sidebar panel - a dependency-free web component.
 *
 * HA sets `hass`, `narrow`, `route`, `panel` on this element. Views:
 *   - Dashboard: controller + zones + run state (live, read-only)
 *   - Schedule:  the controller's schedules (read-only)
 *   - Map:       an offline map editor - place sprinkler heads in feet, draw the
 *                yard boundary, and edit each zone's polygon (50-point / 36-ft
 *                limits). Pan/zoom, optional background image, saved in HA.
 *   - Profiles:  placeholder for swappable zone-shape sets.
 *
 * The map data is the user's own design (not the controller's) and persists via
 * the watershed/get_map and watershed/save_map WebSocket commands. No build step.
 */

const MAX_POINTS = 50;      // controller limit (from /system/info)
const MAX_THROW_FT = 36;    // user's heads
const MAX_ZONES = 16;

class WatershedPanel extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this._tab = "dashboard";
    this._data = null;
    this._error = null;
    this._built = false;
    // map state
    this._map = null;                       // loaded from HA (or default)
    this._view = { x: 0, y: 0, w: 120, h: 90 }; // viewBox in feet
    this._mode = "select";
    this._selZone = null;
    this._selVtx = null;
    this._dirty = false;
    this._saveMsg = "";
  }

  set hass(hass) {
    this._hass = hass;
    if (!this._built) {
      this._built = true;
      this._build();
      this._refresh();
      this._loadMap();
      this._timer = setInterval(() => this._refresh(), 10000);
    }
  }
  disconnectedCallback() { if (this._timer) clearInterval(this._timer); }

  async _refresh() {
    if (!this._hass) return;
    try {
      this._data = await this._hass.connection.sendMessagePromise({ type: "watershed/get_data" });
      this._error = null;
    } catch (e) { this._error = (e && e.message) || "Couldn't reach the controller."; }
    if (this._tab === "dashboard" || this._tab === "schedule") this._renderBody();
    else this._updateHeader();
  }

  async _loadMap() {
    const def = { heads: [], boundary: [], zones: {}, background: { type: "grid", url: "", width_ft: 120 } };
    try {
      this._map = await this._hass.connection.sendMessagePromise({ type: "watershed/get_map" });
    } catch (e) { this._map = def; }
    if (!this._map || typeof this._map !== "object") this._map = def;
    for (const k of ["heads", "boundary"]) if (!Array.isArray(this._map[k])) this._map[k] = [];
    if (!this._map.zones || typeof this._map.zones !== "object") this._map.zones = {};
    if (!this._map.background) this._map.background = { type: "grid", url: "", width_ft: 120 };
    if (this._tab === "map") this._renderBody();
  }

  async _saveMap() {
    this._map.updated = new Date().toISOString();
    try {
      await this._hass.connection.sendMessagePromise({ type: "watershed/save_map", map: this._map });
      this._dirty = false; this._saveMsg = "Saved";
    } catch (e) { this._saveMsg = "Save failed (kept locally)"; }
    this._renderMapToolbar();
    setTimeout(() => { this._saveMsg = ""; this._renderMapToolbar(); }, 2500);
  }

  _build() {
    this.shadowRoot.innerHTML = `
      <style>
        :host{--bg:#0E1318;--panel:#172029;--line:#263240;--ink:#E8EEF2;--sub:#8CA0AD;
              --teal:#35D0A5;--green:#5fbf2f;--blue:#4FA8E8;--amber:#E0A33C;
              display:block;height:100%;background:var(--bg);color:var(--ink);
              font-family:Inter,Roboto,system-ui,sans-serif;}
        .wrap{max-width:1180px;margin:0 auto;padding:16px 20px 60px;}
        header{display:flex;align-items:center;gap:14px;padding:6px 0 14px;}
        header h1{font-size:18px;font-weight:700;margin:0;}
        header .id{color:var(--sub);font-size:13px;}
        .pill{margin-left:auto;font-size:12px;padding:4px 10px;border-radius:999px;background:#13241c;color:var(--teal);border:1px solid #1d3a2c;}
        .pill.run{background:#132a16;color:var(--green);}
        nav{display:flex;gap:4px;border-bottom:1px solid var(--line);margin-bottom:16px;}
        nav button{background:none;border:0;color:var(--sub);padding:10px 14px;font-size:14px;cursor:pointer;border-bottom:2px solid transparent;}
        nav button.on{color:var(--ink);border-bottom-color:var(--teal);}
        .grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(230px,1fr));gap:12px;}
        .card{background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:14px;}
        .card h3{margin:0 0 4px;font-size:14px;}
        .card .sub{color:var(--sub);font-size:12px;}
        .zrow{display:flex;align-items:center;gap:10px;}
        .dot{width:9px;height:9px;border-radius:50%;background:#394a57;flex:none;}
        .dot.on{background:var(--green);}
        .kv{display:flex;justify-content:space-between;font-size:13px;padding:3px 0;}
        .kv span:last-child{color:var(--sub);}
        .revs{display:flex;gap:3px;margin-top:6px;}
        .revs b{font-size:10px;color:var(--sub);width:16px;text-align:center;}
        .revbar{height:18px;border-radius:3px;background:#1d2a33;display:flex;align-items:flex-end;}
        .revbar i{display:block;width:100%;background:var(--teal);border-radius:3px;}
        table{width:100%;border-collapse:collapse;font-size:13px;}
        th,td{text-align:left;padding:8px 10px;border-bottom:1px solid var(--line);}
        th{color:var(--sub);font-weight:600;}
        .muted{color:var(--sub);}
        .note{color:var(--sub);font-size:12px;margin-top:10px;}
        .err{background:#2a1416;border:1px solid #512;color:#f6a;padding:10px 12px;border-radius:10px;font-size:13px;}
        /* map */
        .tools{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-bottom:10px;}
        .tools button{background:#1b242d;border:1px solid var(--line);color:var(--ink);padding:6px 11px;border-radius:8px;font-size:13px;cursor:pointer;}
        .tools button.on{background:#123; border-color:var(--teal);color:var(--teal);}
        .tools .spacer{flex:1;}
        .tools select,.tools input{background:#1b242d;border:1px solid var(--line);color:var(--ink);padding:6px 8px;border-radius:8px;font-size:13px;}
        .tools input.w{width:64px;}
        .save{background:#123a2b !important;border-color:#1d5c43 !important;color:var(--teal) !important;}
        .hint{color:var(--sub);font-size:12px;margin:6px 0;}
        svg.map{width:100%;height:560px;background:#0b1013;border:1px solid var(--line);border-radius:12px;touch-action:none;display:block;}
        .grid-ln{stroke:#172129;stroke-width:1;vector-effect:non-scaling-stroke;}
        .bound{fill:rgba(79,168,232,.07);stroke:var(--blue);stroke-width:2;vector-effect:non-scaling-stroke;stroke-dasharray:6 4;}
        .bvtx{fill:#0b1013;stroke:var(--blue);stroke-width:2;vector-effect:non-scaling-stroke;cursor:grab;}
        .zpoly{fill:rgba(53,208,165,.14);stroke:var(--teal);stroke-width:2;vector-effect:non-scaling-stroke;}
        .vtx{fill:#0b1013;stroke:var(--teal);stroke-width:2;vector-effect:non-scaling-stroke;cursor:grab;}
        .vtx.sel{fill:var(--teal);}
        .head{fill:var(--amber);stroke:#1b222a;stroke-width:2;vector-effect:non-scaling-stroke;cursor:pointer;}
        .head.sel{stroke:var(--teal);stroke-width:3;}
        .throw{fill:none;stroke:var(--amber);stroke-width:1.5;vector-effect:non-scaling-stroke;stroke-dasharray:4 4;opacity:.5;}
        .hlabel{font:600 12px Inter,sans-serif;fill:#1b222a;text-anchor:middle;dominant-baseline:central;}
        .readout{font:600 13px Inter,sans-serif;fill:var(--ink);paint-order:stroke;stroke:#000;stroke-width:3px;}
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
      this._renderBody();
    });
  }

  _updateHeader() {
    const d = this._data; if (!d) return;
    this.shadowRoot.getElementById("cid").textContent = "#" + d.controller_id + "  -  fw " + (d.system_info.controller.version || "?");
    const st = this.shadowRoot.getElementById("state");
    st.textContent = d.running ? "Watering" : (d.idle ? "Idle" : "Busy");
    st.className = "pill" + (d.running ? " run" : "");
  }

  _renderBody() {
    const body = this.shadowRoot.getElementById("body"); if (!body) return;
    this._updateHeader();
    if (this._error && (this._tab === "dashboard" || this._tab === "schedule")) {
      body.innerHTML = `<div class="err">${this._esc(this._error)}</div>`; return;
    }
    if (this._tab === "dashboard") body.innerHTML = this._dashboard();
    else if (this._tab === "schedule") body.innerHTML = this._schedule();
    else if (this._tab === "profiles") body.innerHTML = this._profiles();
    else if (this._tab === "map") this._renderMap(body);
  }

  _dashboard() {
    const d = this._data; if (!d) return `<div class="muted">Loading...</div>`;
    const zones = d.zones.map((z) => {
      const mx = Math.max(1, ...z.schedule_revs);
      const bars = z.schedule_revs.slice(0, 4).map((r, i) =>
        `<div style="flex:1"><div class="revbar"><i style="height:${Math.round((r / mx) * 100)}%"></i></div><b>${"ABCD"[i]}</b></div>`).join("");
      return `<div class="card"><div class="zrow"><span class="dot ${z.is_running ? "on" : ""}"></span><h3>${this._esc(z.name || "Zone " + z.zone)}</h3></div>
        <div class="kv"><span>Status</span><span>${this._esc(z.status)}</span></div>
        <div class="kv"><span>Water adj</span><span>${z.water_adjust}</span></div><div class="revs">${bars}</div></div>`;
    }).join("");
    const lim = d.system_info.limits;
    return `<div class="grid" style="margin-bottom:16px">
      <div class="card"><h3>${d.dashboard.enabled_zones.length}</h3><div class="sub">enabled zones</div></div>
      <div class="card"><h3>${d.schedules.length} / ${lim.max_schedules}</h3><div class="sub">schedules used</div></div>
      <div class="card"><h3>${d.dashboard.error_count}</h3><div class="sub">errors</div></div>
      <div class="card"><h3>${d.system_info.controller.weather_adjust}x</h3><div class="sub">weather adjust</div></div>
    </div><div class="grid">${zones}</div>
    <div class="note">Live from the controller over your LAN. Read-only in this release.</div>`;
  }

  _schedule() {
    const d = this._data; if (!d) return `<div class="muted">Loading...</div>`;
    const rows = d.schedules.map((s) => `<tr><td>${this._esc(s.name)}</td><td>${this._esc(s.type)}</td>
      <td>${this._esc(s.start_time)}</td><td>${this._esc(s.duration)}</td><td>${s.enabled ? "on" : "<span class='muted'>off</span>"}</td></tr>`).join("");
    return `<table><thead><tr><th>Name</th><th>Type</th><th>Start</th><th>Duration</th><th>Enabled</th></tr></thead><tbody>${rows}</tbody></table>
      <div class="note">The controller allows ${d.system_info.limits.max_schedules} schedules. The coverage scheduler (windows, daily/weekly goals) runs on top of these and arrives with the control phase.</div>`;
  }

  _profiles() {
    return `<div class="card"><h3>Zone-shape profiles</h3><div class="sub">Swappable sets of zone shapes - "new sod", "beds only", "avoid patio" - loaded in and out as data. Built next, on top of the map editor.</div></div>`;
  }

  // ---------------- MAP EDITOR ----------------
  _renderMap(body) {
    if (!this._map) { body.innerHTML = `<div class="muted">Loading map...</div>`; return; }
    body.innerHTML = `<div id="tb"></div><div class="hint" id="hint"></div><svg class="map" id="svg"></svg>
      <div class="note">Your layout is saved in Home Assistant, not on the controller. Heads, boundary and zone shapes are your design data.</div>`;
    this._renderMapToolbar();
    this._renderSvg();
    this._wireMap();
  }

  _renderMapToolbar() {
    const tb = this.shadowRoot.getElementById("tb"); if (!tb) return;
    const heads = this._map.heads.slice().sort((a, b) => a.zone - b.zone);
    const opts = heads.map((h) => `<option value="${h.zone}" ${this._selZone === h.zone ? "selected" : ""}>Zone ${h.zone}</option>`).join("");
    const m = (name, label) => `<button data-mode="${name}" class="${this._mode === name ? "on" : ""}">${label}</button>`;
    tb.className = "tools";
    tb.innerHTML = `${m("select", "Select / pan")}${m("head", "Place head")}${m("boundary", "Draw boundary")}
      <button data-mode="zone" class="${this._mode === "zone" ? "on" : ""}">Edit zone</button>
      <select id="zonesel" title="zone to edit">${opts || '<option value="">(no heads)</option>'}</select>
      <span class="spacer"></span>
      <label class="muted" style="font-size:12px">bg <input id="bgurl" placeholder="image URL (optional)" style="width:150px" value="${this._esc(this._map.background.url || "")}"></label>
      <label class="muted" style="font-size:12px">width ft <input id="bgw" class="w" type="number" value="${this._map.background.width_ft || 120}"></label>
      <button id="fit">Fit</button>
      <button id="save" class="save">${this._saveMsg || (this._dirty ? "Save*" : "Save")}</button>`;
    tb.querySelectorAll("button[data-mode]").forEach((b) =>
      b.addEventListener("click", () => { this._mode = b.dataset.mode; this._selVtx = null; this._renderMap(this.shadowRoot.getElementById("body")); }));
    const zs = tb.querySelector("#zonesel");
    if (zs) zs.addEventListener("change", () => { this._selZone = parseInt(zs.value, 10); this._mode = "zone"; this._renderMap(this.shadowRoot.getElementById("body")); });
    tb.querySelector("#save").addEventListener("click", () => this._saveMap());
    tb.querySelector("#fit").addEventListener("click", () => { this._fit(); this._renderSvg(); });
    const url = tb.querySelector("#bgurl"), w = tb.querySelector("#bgw");
    url.addEventListener("change", () => { this._map.background.url = url.value.trim(); this._map.background.type = url.value.trim() ? "image" : "grid"; this._dirty = true; this._renderMap(this.shadowRoot.getElementById("body")); });
    w.addEventListener("change", () => { this._map.background.width_ft = Math.max(10, parseFloat(w.value) || 120); this._dirty = true; this._renderSvg(); });
    this._setHint();
  }

  _setHint() {
    const h = this.shadowRoot.getElementById("hint"); if (!h) return;
    const hints = {
      select: "Drag heads, boundary points, or the selected zone's vertices. Drag empty space to pan, wheel to zoom. Double-click a head to remove it.",
      head: "Click to drop a sprinkler head. Each gets the next zone number.",
      boundary: "Click to add yard-boundary points. Switch to Select to drag them.",
      zone: `Editing ${this._selZone ? "Zone " + this._selZone : "(pick a zone)"}. Click to add a vertex, drag to move, double-click to delete. Dashed ring = ${MAX_THROW_FT} ft throw.`,
    };
    let txt = hints[this._mode] || "";
    if (this._mode === "zone" && this._selZone) {
      const n = (this._map.zones[this._selZone] || []).length;
      txt += `  Points ${n} / ${MAX_POINTS}.`;
    }
    h.textContent = txt;
  }

  _fit() {
    const pts = [...this._map.boundary, ...this._map.heads];
    for (const z of Object.values(this._map.zones)) pts.push(...z);
    if (pts.length < 2) { this._view = { x: 0, y: 0, w: this._map.background.width_ft || 120, h: (this._map.background.width_ft || 120) * 0.75 }; return; }
    let minx = Infinity, miny = Infinity, maxx = -Infinity, maxy = -Infinity;
    for (const p of pts) { minx = Math.min(minx, p.x); miny = Math.min(miny, p.y); maxx = Math.max(maxx, p.x); maxy = Math.max(maxy, p.y); }
    const pad = Math.max(10, (maxx - minx) * 0.1);
    this._view = { x: minx - pad, y: miny - pad, w: (maxx - minx) + pad * 2, h: Math.max(20, (maxy - miny) + pad * 2) };
  }

  _fpp() { // feet per screen pixel
    const svg = this.shadowRoot.getElementById("svg");
    return this._view.w / (svg ? svg.clientWidth || 800 : 800);
  }

  _renderSvg() {
    const svg = this.shadowRoot.getElementById("svg"); if (!svg) return;
    const v = this._view;
    svg.setAttribute("viewBox", `${v.x} ${v.y} ${v.w} ${v.h}`);
    svg.setAttribute("preserveAspectRatio", "xMidYMid meet");
    const fpp = this._fpp();
    const hr = 8 * fpp, vr = 6 * fpp;      // head / vertex radii in feet, constant on screen
    const bg = this._map.background;
    let parts = [];
    // background image
    if (bg.type === "image" && bg.url) {
      const w = bg.width_ft || 120, h = w * 0.75;
      parts.push(`<image href="${this._esc(bg.url)}" x="0" y="0" width="${w}" height="${h}" preserveAspectRatio="xMidYMid slice" opacity="0.9"/>`);
    }
    // grid lines every 10 ft
    const step = 10;
    const gx0 = Math.floor(v.x / step) * step, gy0 = Math.floor(v.y / step) * step;
    for (let x = gx0; x <= v.x + v.w; x += step) parts.push(`<line class="grid-ln" x1="${x}" y1="${v.y}" x2="${x}" y2="${v.y + v.h}"/>`);
    for (let y = gy0; y <= v.y + v.h; y += step) parts.push(`<line class="grid-ln" x1="${v.x}" y1="${y}" x2="${v.x + v.w}" y2="${y}"/>`);
    // boundary
    if (this._map.boundary.length >= 2) {
      const pts = this._map.boundary.map((p) => `${p.x},${p.y}`).join(" ");
      parts.push(this._map.boundary.length >= 3 ? `<polygon class="bound" points="${pts}"/>` : `<polyline class="bound" fill="none" points="${pts}"/>`);
    }
    this._map.boundary.forEach((p, i) => parts.push(`<circle class="bvtx" data-b="${i}" cx="${p.x}" cy="${p.y}" r="${vr}"/>`));
    // zones
    for (const [zn, poly] of Object.entries(this._map.zones)) {
      if (!poly || poly.length < 2) continue;
      const sel = parseInt(zn, 10) === this._selZone;
      parts.push(`<polygon class="zpoly" points="${poly.map((p) => `${p.x},${p.y}`).join(" ")}" opacity="${sel ? 1 : 0.55}"/>`);
      if (sel) poly.forEach((p, i) => parts.push(`<circle class="vtx ${this._selVtx === i ? "sel" : ""}" data-v="${i}" cx="${p.x}" cy="${p.y}" r="${vr}"/>`));
    }
    // throw ring around selected head
    const selHead = this._map.heads.find((h) => h.zone === this._selZone);
    if (this._mode === "zone" && selHead) parts.push(`<circle class="throw" cx="${selHead.x}" cy="${selHead.y}" r="${MAX_THROW_FT}"/>`);
    // heads
    for (const h of this._map.heads) {
      const sel = h.zone === this._selZone;
      parts.push(`<circle class="head ${sel ? "sel" : ""}" data-h="${h.zone}" cx="${h.x}" cy="${h.y}" r="${hr}"/>`);
      parts.push(`<text class="hlabel" x="${h.x}" y="${h.y}" style="font-size:${10 * fpp}px">${h.zone}</text>`);
    }
    // readout for selected vertex
    if (this._mode === "zone" && this._selVtx != null && selHead) {
      const poly = this._map.zones[this._selZone] || [];
      const p = poly[this._selVtx];
      if (p) {
        const dx = p.x - selHead.x, dy = p.y - selHead.y, dist = Math.hypot(dx, dy);
        let ang = Math.atan2(dy, dx) * 180 / Math.PI; if (ang < 0) ang += 360;
        parts.push(`<text class="readout" x="${p.x + 10 * fpp}" y="${p.y - 10 * fpp}" style="font-size:${13 * fpp}px">${dist.toFixed(1)} ft &#183; ${ang.toFixed(0)}&#176;</text>`);
      }
    }
    svg.innerHTML = parts.join("");
    this._setHint();
    const sv = this.shadowRoot.getElementById("save");
    if (sv) sv.textContent = this._saveMsg || (this._dirty ? "Save*" : "Save");
  }

  _toFeet(ev) {
    const svg = this.shadowRoot.getElementById("svg");
    const pt = svg.createSVGPoint(); pt.x = ev.clientX; pt.y = ev.clientY;
    return pt.matrixTransform(svg.getScreenCTM().inverse());
  }
  _nextZone() {
    const used = new Set(this._map.heads.map((h) => h.zone));
    for (let i = 1; i <= MAX_ZONES; i++) if (!used.has(i)) return i;
    return this._map.heads.length + 1;
  }

  _wireMap() {
    const svg = this.shadowRoot.getElementById("svg"); if (!svg) return;
    let drag = null, pan = null;

    svg.addEventListener("wheel", (ev) => {
      ev.preventDefault();
      const f = this._toFeet(ev), v = this._view, k = ev.deltaY < 0 ? 0.9 : 1.1;
      const nw = Math.min(1000, Math.max(15, v.w * k)), nh = nw * (v.h / v.w);
      this._view = { x: f.x - (f.x - v.x) * (nw / v.w), y: f.y - (f.y - v.y) * (nh / v.h), w: nw, h: nh };
      this._renderSvg();
    }, { passive: false });

    svg.addEventListener("pointerdown", (ev) => {
      const f = this._toFeet(ev);
      const head = ev.target.closest(".head"), bv = ev.target.closest(".bvtx"), vx = ev.target.closest(".vtx");
      if (this._mode === "select" || this._mode === "zone") {
        if (head) { drag = { type: "head", zone: parseInt(head.dataset.h, 10) }; this._selZone = drag.zone; svg.setPointerCapture(ev.pointerId); this._renderMap(this.shadowRoot.getElementById("body")); return; }
        if (bv) { drag = { type: "bvtx", i: parseInt(bv.dataset.b, 10) }; svg.setPointerCapture(ev.pointerId); return; }
        if (vx) { drag = { type: "vtx", i: parseInt(vx.dataset.v, 10) }; this._selVtx = drag.i; svg.setPointerCapture(ev.pointerId); this._renderSvg(); return; }
      }
      if (this._mode === "head") { this._map.heads.push({ zone: this._nextZone(), x: +f.x.toFixed(1), y: +f.y.toFixed(1) }); this._dirty = true; this._renderMap(this.shadowRoot.getElementById("body")); return; }
      if (this._mode === "boundary") { this._map.boundary.push({ x: +f.x.toFixed(1), y: +f.y.toFixed(1) }); this._dirty = true; this._renderSvg(); return; }
      if (this._mode === "zone" && this._selZone) {
        const poly = this._map.zones[this._selZone] || (this._map.zones[this._selZone] = []);
        if (poly.length < MAX_POINTS) { poly.push({ x: +f.x.toFixed(1), y: +f.y.toFixed(1) }); this._selVtx = poly.length - 1; this._dirty = true; this._renderSvg(); }
        return;
      }
      // pan
      pan = { sx: ev.clientX, sy: ev.clientY, vx: this._view.x, vy: this._view.y };
      svg.setPointerCapture(ev.pointerId);
    });

    svg.addEventListener("pointermove", (ev) => {
      if (drag) {
        const f = this._toFeet(ev), x = +f.x.toFixed(1), y = +f.y.toFixed(1);
        if (drag.type === "head") { const h = this._map.heads.find((h) => h.zone === drag.zone); if (h) { h.x = x; h.y = y; } }
        else if (drag.type === "bvtx") { this._map.boundary[drag.i] = { x, y }; }
        else if (drag.type === "vtx") { (this._map.zones[this._selZone] || [])[drag.i] = { x, y }; }
        this._dirty = true; this._renderSvg(); return;
      }
      if (pan) {
        const fpp = this._fpp();
        this._view.x = pan.vx - (ev.clientX - pan.sx) * fpp;
        this._view.y = pan.vy - (ev.clientY - pan.sy) * fpp;
        this._renderSvg();
      }
    });
    const end = () => { drag = null; pan = null; };
    svg.addEventListener("pointerup", end);
    svg.addEventListener("pointercancel", end);

    svg.addEventListener("dblclick", (ev) => {
      const head = ev.target.closest(".head"), vx = ev.target.closest(".vtx");
      if (head) { const z = parseInt(head.dataset.h, 10); this._map.heads = this._map.heads.filter((h) => h.zone !== z); delete this._map.zones[z]; if (this._selZone === z) this._selZone = null; this._dirty = true; this._renderMap(this.shadowRoot.getElementById("body")); }
      else if (vx && this._mode === "zone" && this._selZone) { const i = parseInt(vx.dataset.v, 10); (this._map.zones[this._selZone] || []).splice(i, 1); this._selVtx = null; this._dirty = true; this._renderSvg(); }
    });
  }

  _esc(s) { return String(s == null ? "" : s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c])); }
}

customElements.define("watershed-panel", WatershedPanel);
