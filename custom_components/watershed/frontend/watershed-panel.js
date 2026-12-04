/*
 * Watershed sidebar panel - a dependency-free web component.
 *
 * HA sets `hass`, `narrow`, `route`, `panel` on this element. We read live data
 * through the integration's WebSocket command (watershed/get_data) and render:
 *   - Dashboard: controller + zones + run state (live)
 *   - Schedule:  the controller's schedules
 *   - Map:       an interactive SVG editor (draggable vertices, angle/distance
 *                readout) - the proof that the mapping tools we designed run in
 *                the panel. It will be wired to live zone geometry next.
 *   - Profiles:  placeholder for swappable zone-shape sets.
 *
 * No build step, no dependencies: plain custom element + shadow DOM.
 */

const MAX_POINTS = 50;      // controller limit, confirmed from /system/info
const MAX_THROW_FT = 36;    // user's heads
const PX_PER_FT = 7;        // editor scale (demo); real scale comes from calibration

class WatershedPanel extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this._tab = "dashboard";
    this._data = null;
    this._error = null;
    this._timer = null;
    this._built = false;
    // demo zone geometry for the editor (relative to a head), replaced by live data later
    this._head = { x: 360, y: 250 };
    this._verts = [
      { x: 180, y: 120 }, { x: 540, y: 110 }, { x: 600, y: 300 },
      { x: 470, y: 430 }, { x: 230, y: 410 },
    ];
    this._sel = null;
  }

  set hass(hass) {
    this._hass = hass;
    if (!this._built) {
      this._built = true;
      this._build();
      this._refresh();
      this._timer = setInterval(() => this._refresh(), 10000);
    }
  }

  disconnectedCallback() {
    if (this._timer) clearInterval(this._timer);
  }

  async _refresh() {
    if (!this._hass) return;
    try {
      this._data = await this._hass.connection.sendMessagePromise({ type: "watershed/get_data" });
      this._error = null;
    } catch (e) {
      this._error = (e && e.message) || "Couldn't reach the controller.";
    }
    this._renderBody();
  }

  _build() {
    this.shadowRoot.innerHTML = `
      <style>
        :host{--bg:#0E1318;--panel:#172029;--line:#263240;--ink:#E8EEF2;--sub:#8CA0AD;
              --teal:#35D0A5;--green:#5fbf2f;--blue:#4FA8E8;--amber:#E0A33C;
              display:block;height:100%;background:var(--bg);color:var(--ink);
              font-family:Inter,Roboto,system-ui,sans-serif;}
        .wrap{max-width:1100px;margin:0 auto;padding:16px 20px 60px;}
        header{display:flex;align-items:center;gap:14px;padding:6px 0 14px;}
        header h1{font-size:18px;font-weight:700;margin:0;}
        header .id{color:var(--sub);font-size:13px;}
        .pill{margin-left:auto;font-size:12px;padding:4px 10px;border-radius:999px;
              background:#13241c;color:var(--teal);border:1px solid #1d3a2c;}
        .pill.run{background:#132a16;color:var(--green);}
        nav{display:flex;gap:4px;border-bottom:1px solid var(--line);margin-bottom:16px;}
        nav button{background:none;border:0;color:var(--sub);padding:10px 14px;font-size:14px;
              cursor:pointer;border-bottom:2px solid transparent;}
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
        svg{width:100%;height:auto;background:#0b1013;border:1px solid var(--line);border-radius:12px;touch-action:none;}
        .lawn{fill:#17301b;stroke:#24482b;stroke-width:2;}
        .house{fill:#1b222a;stroke:#2b3744;stroke-width:1.5;}
        .zone{fill:rgba(53,208,165,.14);stroke:var(--teal);stroke-width:2;}
        .vtx{fill:#0b1013;stroke:var(--teal);stroke-width:2;cursor:grab;}
        .vtx.sel{fill:var(--teal);}
        .head{fill:var(--amber);stroke:#1b222a;stroke-width:2;}
        .readout{font:600 13px Inter,sans-serif;fill:var(--ink);}
        .err{background:#2a1416;border:1px solid #512;color:#f6a;padding:10px 12px;border-radius:10px;font-size:13px;}
        .editbar{display:flex;gap:16px;align-items:center;margin:10px 0;font-size:13px;color:var(--sub);}
        .editbar b{color:var(--ink);}
      </style>
      <div class="wrap">
        <header>
          <h1>Watershed</h1><span class="id" id="cid"></span>
          <span class="pill" id="state">...</span>
        </header>
        <nav id="nav">
          <button data-t="dashboard" class="on">Dashboard</button>
          <button data-t="schedule">Schedule</button>
          <button data-t="map">Map &amp; editor</button>
          <button data-t="profiles">Profiles</button>
        </nav>
        <div id="body"></div>
      </div>`;
    this.shadowRoot.getElementById("nav").addEventListener("click", (e) => {
      const b = e.target.closest("button[data-t]");
      if (!b) return;
      this._tab = b.dataset.t;
      for (const el of this.shadowRoot.querySelectorAll("nav button"))
        el.classList.toggle("on", el.dataset.t === this._tab);
      this._renderBody();
    });
  }

  _renderBody() {
    const body = this.shadowRoot.getElementById("body");
    if (!body) return;
    const d = this._data;
    const cid = this.shadowRoot.getElementById("cid");
    const state = this.shadowRoot.getElementById("state");
    if (d) {
      cid.textContent = "#" + d.controller_id + "  -  fw " + (d.system_info.controller.version || "?");
      const running = d.running;
      state.textContent = running ? "Watering" : (d.idle ? "Idle" : "Busy");
      state.className = "pill" + (running ? " run" : "");
    }
    if (this._error && this._tab !== "map") {
      body.innerHTML = `<div class="err">${this._esc(this._error)}</div>`;
      return;
    }
    if (this._tab === "dashboard") body.innerHTML = this._dashboard();
    else if (this._tab === "schedule") body.innerHTML = this._schedule();
    else if (this._tab === "profiles") body.innerHTML = this._profiles();
    else if (this._tab === "map") this._renderMap(body);
  }

  _dashboard() {
    const d = this._data;
    if (!d) return `<div class="muted">Loading...</div>`;
    const zones = d.zones.map((z) => {
      const maxRev = Math.max(1, ...z.schedule_revs);
      const bars = z.schedule_revs.slice(0, 4).map((r, i) =>
        `<div style="flex:1"><div class="revbar"><i style="height:${Math.round((r / maxRev) * 100)}%"></i></div>`
        + `<b>${"ABCD"[i]}</b></div>`).join("");
      return `<div class="card">
        <div class="zrow"><span class="dot ${z.is_running ? "on" : ""}"></span>
          <h3>${this._esc(z.name || "Zone " + z.zone)}</h3></div>
        <div class="kv"><span>Status</span><span>${this._esc(z.status)}</span></div>
        <div class="kv"><span>Water adj</span><span>${z.water_adjust}</span></div>
        <div class="revs">${bars}</div></div>`;
    }).join("");
    const lim = d.system_info.limits;
    return `<div class="grid" style="margin-bottom:16px">
        <div class="card"><h3>${d.dashboard.enabled_zones.length}</h3><div class="sub">enabled zones</div></div>
        <div class="card"><h3>${d.schedules.length} / ${lim.max_schedules}</h3><div class="sub">schedules used</div></div>
        <div class="card"><h3>${d.dashboard.error_count}</h3><div class="sub">errors</div></div>
        <div class="card"><h3>${d.system_info.controller.weather_adjust}x</h3><div class="sub">weather adjust</div></div>
      </div>
      <div class="grid">${zones}</div>
      <div class="note">Live from the controller over your LAN. Read-only in this release.</div>`;
  }

  _schedule() {
    const d = this._data;
    if (!d) return `<div class="muted">Loading...</div>`;
    const rows = d.schedules.map((s) => `<tr>
        <td>${this._esc(s.name)}</td><td>${this._esc(s.type)}</td>
        <td>${this._esc(s.start_time)}</td><td>${this._esc(s.duration)}</td>
        <td>${s.enabled ? "on" : "<span class='muted'>off</span>"}</td></tr>`).join("");
    return `<table><thead><tr><th>Name</th><th>Type</th><th>Start</th><th>Duration</th><th>Enabled</th></tr></thead>
      <tbody>${rows}</tbody></table>
      <div class="note">The controller allows ${d.system_info.limits.max_schedules} schedules. The coverage
      scheduler (watering windows, daily/weekly goals) runs on top of these and arrives with the control phase.</div>`;
  }

  _profiles() {
    return `<div class="card"><h3>Zone-shape profiles</h3>
      <div class="sub">Swappable sets of zone shapes - "new sod", "beds only", "avoid patio" - loaded in and out
      as data. Built in the control phase, alongside the map editor.</div></div>`;
  }

  // --- interactive map / vertex editor (proof the mapping tools work in-panel) ---
  _renderMap(body) {
    const ft = (px) => (px / PX_PER_FT).toFixed(1);
    const H = this._head;
    const poly = this._verts.map((p) => `${p.x},${p.y}`).join(" ");
    const handles = this._verts.map((p, i) =>
      `<circle class="vtx ${i === this._sel ? "sel" : ""}" data-i="${i}" cx="${p.x}" cy="${p.y}" r="7"/>`).join("");
    let readout = "";
    if (this._sel != null) {
      const p = this._verts[this._sel];
      const dx = p.x - H.x, dy = p.y - H.y;
      const dist = Math.hypot(dx, dy);
      let ang = (Math.atan2(dy, dx) * 180) / Math.PI; if (ang < 0) ang += 360;
      readout = `<text class="readout" x="${p.x + 12}" y="${p.y - 10}">${ft(dist)} ft &#183; ${ang.toFixed(0)}&#176;</text>`;
    }
    body.innerHTML = `
      <div class="editbar">
        <span>Points <b>${this._verts.length} / ${MAX_POINTS}</b></span>
        <span>Max throw <b>${MAX_THROW_FT} ft</b></span>
        <span class="muted">Drag a vertex. Angle/distance are measured from the head.</span>
      </div>
      <svg id="svg" viewBox="0 0 720 500">
        <polygon class="lawn" points="40,40 680,40 680,460 40,460"/>
        <rect class="house" x="300" y="300" width="150" height="110" rx="4"/>
        <polygon class="zone" points="${poly}"/>
        <circle class="head" cx="${H.x}" cy="${H.y}" r="8"/>
        ${handles}${readout}
      </svg>
      <div class="note">Proof-of-concept editor running inside Home Assistant. Next: load real zone geometry from the
      controller, snap to the ${MAX_POINTS}-point / ${MAX_THROW_FT}-ft limits, and save shapes as profiles.</div>`;
    this._wireMap();
  }

  _wireMap() {
    const svg = this.shadowRoot.getElementById("svg");
    if (!svg) return;
    const toSvg = (ev) => {
      const pt = svg.createSVGPoint();
      pt.x = ev.clientX; pt.y = ev.clientY;
      return pt.matrixTransform(svg.getScreenCTM().inverse());
    };
    let drag = null;
    svg.addEventListener("pointerdown", (ev) => {
      const h = ev.target.closest(".vtx");
      if (!h) return;
      drag = parseInt(h.dataset.i, 10);
      this._sel = drag;
      svg.setPointerCapture(ev.pointerId);
      this._renderMap(this.shadowRoot.getElementById("body"));
    });
    svg.addEventListener("pointermove", (ev) => {
      if (drag == null) return;
      const p = toSvg(ev);
      this._verts[drag] = {
        x: Math.max(44, Math.min(676, p.x)),
        y: Math.max(44, Math.min(456, p.y)),
      };
      this._renderMap(this.shadowRoot.getElementById("body"));
    });
    const end = () => { drag = null; };
    svg.addEventListener("pointerup", end);
    svg.addEventListener("pointercancel", end);
  }

  _esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"]/g, (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  }
}

customElements.define("watershed-panel", WatershedPanel);
