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

// Irrigreen: each head's zone shape is programmable (50 points, distances from ~5 ft
// out); how far a head can throw is set by system pressure - about 25 ft at 40 PSI,
// 30 at 60, 35 at 80 - and is the same for every head. MAX_THROW_FT is only a fallback.
const WS_VERSION = "0.30.0";
const MAX_POINTS = 50, MAX_THROW_FT = 30, MAX_ZONES = 16;
// Auto-fit scoring, per square of ground: +1 for lawn only this zone waters; these
// penalties for spray landing off the yard, on an obstacle, or on a neighbour's lawn.
const AF_OUT = 2, AF_OBS = 3, AF_OVL = 0.5;
/* Irrigreen's pressure chart: max water distance 25 ft at 40 PSI, rising 2.5 ft per
   10 PSI to 35 ft at 80 PSI (assumes 8+ GPM at the head). Heads are rated for 40-80 PSI. */
const throwFromPsi = (psi) => 25 + (Math.min(80, Math.max(40, psi)) - 40) * 0.25;
const DEMO_DWELL = 6;        // seconds of demo time each zone waters
const DEMO_PASSES = 2;       // passes shown per zone in the demo
const FT_PER_M = 3.28084, M_PER_DEG = 111320;
const OBSTACLE_TYPES = { house: "#8892a0", bed: "#7a9a5a", patio: "#b6a06a", other: "#9a7db0" };
const DEFAULT_SETTINGS = { layoutMethod: "watershed", seamOverlap: 0.5, hideSchedules: false, shapeCCW: false, throwMode: "psi", psi: 60, throwFt: 30, layers: { heads: true, zones: true, areas: true, obstacles: true, throw: false } };
const DEFAULT_SCHED = { period: "week", windows: [{ start: "04:00", end: "07:00" }], allowed: { rule: "all", weekdays: [], interval: 1, anchor: null }, zones: {} };
const RULE_LABELS = [["all", "Every allowed day"], ["odd", "Odd calendar days"], ["even", "Even calendar days"], ["weekdays", "Specific weekdays"], ["interval", "Every N days"]];
const PRETTY = { grass_cool_weather: "Cool-season grass", grass_warm_weather: "Warm-season grass", sun_all: "Full sun", sun_partial: "Partial sun", sun_shade: "Shade" };
const OSM_URL = "https://tile.openstreetmap.org/{z}/{x}/{y}.png";
const ESRI_URL = "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}";
// Built-in base maps (no key). More can be added in Settings → Map sources.
const BASE_SOURCES = [
  { id: "osm", name: "Streets (OpenStreetMap)", short: "Streets", url: OSM_URL, maxNative: 19, attribution: "&copy; OpenStreetMap contributors", note: "a map, not a photo" },
  { id: "esri", name: "Esri World Imagery", short: "Esri imagery", url: ESRI_URL, maxNative: 19, attribution: "Tiles &copy; Esri" },
  { id: "usgs", name: "USGS imagery (US only)", short: "USGS", url: "https://basemap.nationalmap.gov/arcgis/rest/services/USGSImageryOnly/MapServer/tile/{z}/{y}/{x}", maxNative: 16, attribution: "USGS The National Map", note: "about 1 m, US only" },
];

const ICON_FIT = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M2 6V2h4M10 2h4v4M14 10v4h-4M6 14H2v-4"/></svg>';
const ICON_RULER = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"><path d="M1.5 10.5 10.5 1.5l4 4-9 9z"/><path d="M4.5 7.5l1.5 1.5M6.5 5.5l1 1M8.5 3.5l1.5 1.5" stroke-linecap="round"/></svg>';

/* ---- auto-layout geometry (works in planar feet) ---- */

/* ---------- shared "printing" visual (zone tiles, Yard status, run sheet) ----------
   One colour: idle teal; a running zone turns green and its fill deepens with progress.
   Water is a tight jet from the head to the zone edge. Full-circle zones rotate one way,
   one turn per pass. Partial arcs sweep start->end, then the spray drops low while the
   head swings back, then the next pass starts (to be confirmed against real heads).
   Where the jet just watered stays faintly blue and fades, like water soaking in.
   Shape: {span:[a0,a1] degrees clockwise from north, pts:[[angle,dist],...]} or
   {span, xy:[[x,y],...]} in feet with the head at 0,0 and y pointing north. */
const PF = (() => {
  const IDLE = "#35D0A5", RUN = "#5fbf2f", WATER = "#cfe9ff", WET = "#7cc0f5", SWEEP = 0.86;
  const P = (cx, cy, a, r) => { const t = a * Math.PI / 180; return [cx + Math.sin(t) * r, cy - Math.cos(t) * r]; };
  const full = (s) => s.span[1] - s.span[0] >= 359.5;
  function fit(s, W, H, PAD) {
    const raw = s.xy ? s.xy.map(([x, y]) => [x, -y]) : s.pts.map(([a, d]) => P(0, 0, a, d));
    const all = [...raw, [0, 0]], xs = all.map((p) => p[0]), ys = all.map((p) => p[1]);
    const w = Math.max(1e-6, Math.max(...xs) - Math.min(...xs)), h = Math.max(1e-6, Math.max(...ys) - Math.min(...ys));
    const k = Math.min((W - 2 * PAD) / w, (H - 2 * PAD) / h);
    const ox = PAD + ((W - 2 * PAD) - w * k) / 2 - Math.min(...xs) * k, oy = PAD + ((H - 2 * PAD) - h * k) / 2 - Math.min(...ys) * k;
    const pts = raw.map(([x, y]) => [ox + x * k, oy + y * k]); if (!s.xy && !full(s)) pts.unshift([ox, oy]);
    const rmax = Math.max(...pts.map(([x, y]) => Math.hypot(x - ox, y - oy))) + 6;
    return { cx: ox, cy: oy, rmax, poly: pts.map((p) => p.map((v) => v.toFixed(1)).join(",")).join(" ") };
  }
  function phase(s, t, passes) {
    const span = s.span[1] - s.span[0], x = Math.max(0, Math.min(t, 0.99999)) * passes, pass = Math.floor(x), f = x - pass;
    if (full(s)) return { a: s.span[0] + x * 360, on: true, pass };
    if (f < SWEEP) return { a: s.span[0] + (f / SWEEP) * span, on: true, pass };
    return { a: s.span[1] - ((f - SWEEP) / (1 - SWEEP)) * span, on: false, pass };
  }
  function slice(cx, cy, a0, a1, R) {
    if (a1 < a0) [a0, a1] = [a1, a0];
    const [x0, y0] = P(cx, cy, a0, R), [x1, y1] = P(cx, cy, a1, R);
    return `M${cx.toFixed(1)} ${cy.toFixed(1)} L${x0.toFixed(1)} ${y0.toFixed(1)} A${R.toFixed(1)} ${R.toFixed(1)} 0 ${a1 - a0 > 180 ? 1 : 0} 1 ${x1.toFixed(1)} ${y1.toFixed(1)} Z`;
  }
  function jet(cx, cy, a, R, op, s) {
    let out = "";
    for (let k = -2; k <= 2; k++) {
      const b = a + k; if (!full(s) && (b < s.span[0] || b > s.span[1])) continue;
      const [x, y] = P(cx, cy, b, R), o = (k === 0 ? 0.75 : 0.42 - 0.08 * Math.abs(k)) * op;
      out += `<line x1="${cx.toFixed(1)}" y1="${cy.toFixed(1)}" x2="${x.toFixed(1)}" y2="${y.toFixed(1)}" stroke="${WATER}" stroke-width="${k === 0 ? 2.4 : 1.2}" stroke-opacity="${o.toFixed(3)}" stroke-linecap="round"/>`;
    }
    return out;
  }
  function markup(s, t, passes, { W = 170, H = 170, id = "x", grid = true } = {}) {
    passes = Math.max(1, passes || 1);
    const { cx, cy, rmax, poly } = fit(s, W, H, Math.min(W, H) < 100 ? 5 : 10), running = t > 0 && t < 1;
    const col = running ? RUN : IDLE, fillOp = running ? 0.12 + 0.5 * t : 0.05;
    let wet = "", water = "";
    if (running) {
      const cur = phase(s, t, passes), TRAIL = 0.16 / passes, N = 18, step = 0.34 / N;
      for (let i = 1; i <= N; i++) {
        const ts = t - i * TRAIL / N; if (ts <= 0) break;
        const ph = phase(s, ts, passes); if (!ph.on) continue;
        const anchor = full(s) || (cur.on && ph.pass === cur.pass) ? cur.a : s.span[1];
        if (Math.abs(ph.a - anchor) > 0.2) wet += `<path d="${slice(cx, cy, anchor, ph.a, rmax)}" fill="${WET}" fill-opacity="${step.toFixed(4)}"/>`;
      }
      water = cur.on ? jet(cx, cy, cur.a, rmax, 1, s) : jet(cx, cy, cur.a, rmax * 0.16, 0.6, s);
    }
    const bg = grid ? `<pattern id="g${id}" width="14" height="14" patternUnits="userSpaceOnUse"><path d="M14 0H0V14" fill="none" stroke="#1a242d"/></pattern>` : "";
    return `<defs>${bg}<clipPath id="c${id}"><polygon points="${poly}"/></clipPath></defs>
      ${grid ? `<rect width="${W}" height="${H}" rx="12" fill="url(#g${id})"/>` : ""}
      <polygon points="${poly}" fill="${col}" fill-opacity="${fillOp.toFixed(3)}"/>
      <g clip-path="url(#c${id})">${wet}${water}</g>
      <polygon points="${poly}" fill="none" stroke="${col}" stroke-width="${running ? 3 : 2}" stroke-linejoin="round"/>
      <circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="4.5" fill="${running ? "#eaf6ff" : "#E8EEF2"}" stroke="#0E1318" stroke-width="2"/>`;
  }
  const svg = (s, t, passes, o = {}) => { const W = o.W || 170, H = o.H || 170;
    return `<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" style="max-width:100%;height:auto">${markup(s, t, passes, o)}</svg>`; };
  // Controller polar shape -> PF shape. The widest angular gap (90 deg or more) marks a partial arc.
  function fromPolar(points, dir) {
    if (!points || points.length < 3) return null;
    const pts = points.map((q) => [(((dir * q.angle_deg) % 360) + 360) % 360, q.dist_ft]).sort((a, b) => a[0] - b[0]);
    let gap = 0, gi = -1;
    for (let i = 0; i < pts.length; i++) { const g = ((pts[(i + 1) % pts.length][0] - pts[i][0]) + 360) % 360 || 360; if (g > gap) { gap = g; gi = i; } }
    if (gap < 90) return { span: [0, 360], pts };
    const start = (gi + 1) % pts.length, ord = [];
    for (let k = 0; k < pts.length; k++) { const [a, d] = pts[(start + k) % pts.length]; ord.push([a < pts[start][0] ? a + 360 : a, d]); }
    return { span: [ord[0][0], ord[ord.length - 1][0]], pts: ord };
  }
  return { svg, markup, phase, fromPolar, full };
})();
const DAY_KEYS = ["mo", "tu", "we", "th", "fr", "sa", "su"];
// Seven day squares M..S; `on` is a set of weekday numbers (Mon=0) that get their colour.
const DAYS = (on) => `<span class="days">${DAY_KEYS.map((k, i) => `<i class="${on.has(i) ? "y " + k : ""}">${"MTWTFSS"[i]}</i>`).join("")}</span>`;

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
  /* A head snapped onto the lawn can land just inside an obstacle drawn up to the lawn
     edge (a house wall). Move it to just outside that obstacle, when that's within tol
     ft and still on the lawn; null if it can't be. */
  clearOf(x, y, obstacles, P, tol) {
    const inside = (px, py) => obstacles.some((o) => o.length >= 3 && AL.inPolyXY(px, py, o));
    if (!inside(x, y)) return { x, y };
    let best = null, bd = tol;
    for (const o of obstacles) {
      if (o.length < 3 || !AL.inPolyXY(x, y, o)) continue;
      for (let i = 0; i < o.length; i++) { const c = AL.closestOnSeg(x, y, o[i], o[(i + 1) % o.length]), d = Math.hypot(c.x - x, c.y - y);
        if (d > bd) continue;
        const k = 0.1 / (d || 1e-9), q = d > 1e-9 ? { x: c.x + (c.x - x) * k, y: c.y + (c.y - y) * k } : null;
        if (q && !inside(q.x, q.y) && (!P || AL.inPolyXY(q.x, q.y, P))) { bd = d; best = q; } }
    }
    return best;
  },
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
  /* Can head j spray point (px, py)? Within its reach, not through an obstacle, and
     not across the edge of its own yard area (j.piece). */
  sees(j, px, py, obstacles) {
    const vx = px - j.x, vy = py - j.y, d = Math.hypot(vx, vy);
    if (d < 1e-6) return true;
    if (d > (j.maxR || MAX_THROW_FT) + 1e-6) return false;
    const dx = vx / d, dy = vy / d;
    if (obstacles) for (const ob of obstacles) if (ob.length >= 3 && AL.rayToPoly(j.x, j.y, dx, dy, ob) < d - 1e-6) return false;
    if (j.piece && j.piece.length >= 3 && AL.reachIn(j.piece, j.x, j.y, dx, dy, 3) < d - 0.05) return false;
    return true;
  },
  /* The area head h waters in an auto-layout: every point it can reach that no
     neighbour has a better claim to (see below). A neighbour's claim only counts
     where that neighbour can actually reach - so the far side of a garage corner
     goes to whichever head can see it, rather than to nobody. Rays are cast every
     degree and exactly at every corner of the yard and obstacles, so corners are
     kept instead of being cut off. */
  zoneFor(h, heads, boundary, obstacles) {
    const TAU = 2 * Math.PI, R = h.maxR || MAX_THROW_FT, angles = [];
    for (let deg = 0; deg < 360; deg += 1) angles.push(deg * Math.PI / 180);
    const corners = [];
    if (boundary) corners.push(...boundary);
    if (obstacles) for (const ob of obstacles) corners.push(...ob);
    for (const c of corners) {
      const dx = c.x - h.x, dy = c.y - h.y;
      if (dx * dx + dy * dy > (R + 1) * (R + 1) || (dx === 0 && dy === 0)) continue;
      // atan2 gives -pi..pi; the sweep runs 0..2pi, so bring corners into the same
      // range or they'd be traced out of order (and the outline would cross itself)
      const a = Math.atan2(dy, dx);
      for (const v of [a - 0.002, a, a + 0.002]) angles.push(((v % TAU) + TAU) % TAU);
    }
    angles.sort((x, y) => x - y);
    const samples = [];
    for (const th of angles) {
      const dx = Math.cos(th), dy = Math.sin(th);
      let r = R;
      if (boundary && boundary.length >= 3) r = Math.min(r, AL.reachIn(boundary, h.x, h.y, dx, dy, 3));
      if (obstacles) for (const ob of obstacles) { if (ob.length >= 3) r = Math.min(r, AL.rayToPoly(h.x, h.y, dx, dy, ob)); }
      // A spot belongs to the head that reaches it most comfortably: the smallest
      // distance-to-reach ratio among heads that can water it. Equal reach gives the
      // halfway line; a longer-throwing head claims more, but every head always keeps
      // the ground around itself. The shape keeps the farthest spot this head owns on
      // the ray (stored shapes have one distance per direction), so ground beyond a
      // neighbour's patch isn't left dry.
      const others = heads.filter((j) => j.id !== h.id && Math.hypot(j.x - h.x, j.y - h.y) < R + (j.maxR || MAX_THROW_FT));
      const owns = (t) => {
        const px = h.x + dx * t, py = h.y + dy * t, mine = t / R;
        for (const j of others) {
          const dj = Math.hypot(px - j.x, py - j.y) / (j.maxR || MAX_THROW_FT);
          if (dj < mine - 1e-9 && AL.sees(j, px, py, obstacles)) return false;
        }
        return true;
      };
      if (others.length && r > 0) {
        let last = 0, step = 0.25;
        for (let t = step; t <= r + 1e-9; t += step) if (owns(Math.min(t, r))) last = Math.min(t, r);
        if (last < r) {
          let good = last, bad = Math.min(last + step, r);
          while (bad - good > 0.04) { const m = (good + bad) / 2; if (owns(m)) good = m; else bad = m; }
          r = good;
        }
      }
      if (r > 0.2 && isFinite(r)) samples.push({ x: h.x + dx * r, y: h.y + dy * r });
    }
    if (samples.length < 3) return [];
    let tol = 0.25, ring = AL.rdp(samples, tol);
    while (ring.length > MAX_POINTS - 2) { tol *= 1.4; ring = AL.rdp(samples, tol); }
    // the samples run all the way round, so the last point sits right beside the
    // first: drop it when it adds nothing, so no two vertices overlap where it closes
    while (ring.length > 3) {
      const a = ring[ring.length - 1], b = ring[0], c = ring[ring.length - 2];
      if (Math.hypot(a.x - b.x, a.y - b.y) < 1 || AL.perp(a, c, b) < tol) ring.pop(); else break;
    }
    return AL.reinforce(AL.coverChords(ring, samples, h, tol), 8, MAX_POINTS);
  },
  /* Simplifying to the controller's point limit draws straight lines across curves
     and bends, which leaves thin unwatered slivers along the edges. Push each kept
     corner out from the head just far enough that the straight edges cover the
     samples they replaced (never more than the simplification tolerance): a few
     inches of overspray instead of a strip of dry lawn. */
  coverChords(ring, samples, h, tol) {
    const n = ring.length; if (n < 3) return ring;
    const idx = ring.map((p) => samples.indexOf(p));
    if (idx.some((i) => i < 0)) return ring;
    const push = new Array(n).fill(0);
    for (let k = 0; k < n; k++) {
      const i0 = idx[k], i1 = idx[(k + 1) % n], A = ring[k], B = ring[(k + 1) % n];
      const ex = B.x - A.x, ey = B.y - A.y, L = Math.hypot(ex, ey) || 1e-9;
      // outward = away from the head
      const nx = ey / L, ny = -ex / L, side = Math.sign((A.x - h.x) * nx + (A.y - h.y) * ny) || 1;
      let worst = 0;
      for (let i = (i0 + 1) % samples.length; i !== i1; i = (i + 1) % samples.length) {
        const q = samples[i], out = ((q.x - A.x) * nx + (q.y - A.y) * ny) * side;
        if (out > worst) worst = out;
      }
      worst = Math.min(worst, tol);
      push[k] = Math.max(push[k], worst); push[(k + 1) % n] = Math.max(push[(k + 1) % n], worst);
    }
    return ring.map((p, k) => {
      if (!push[k]) return p;
      const vx = p.x - h.x, vy = p.y - h.y, d = Math.hypot(vx, vy) || 1e-9;
      return { x: p.x + vx / d * push[k], y: p.y + vy / d * push[k] };
    });
  },
};

/* Auto-layout by segmentation ("watershed" / zones of influence), the way an image
   pipeline would do it:
     1. rasterize the lawn (each head's yard area, minus obstacles) at `res` ft
     2. per head, which pixels it can spray in a straight line within its reach
     3. label each pixel with the head that reaches it most comfortably
        (distance / reach; equal reach -> halfway line)
     4. clean the labels: islands go to the next-best head, 3x3 majority smoothing
     5. convert each region to the controller's format: one distance per direction
        (the farthest pixel of the region along each ray), simplified to the point cap
   The outline is built in strictly increasing angle around the head with the head
   itself inserted wherever the region has no ground, so it is always a simple
   (non-crossing) polygon. */
const OVERLAP_FT = 0.25, EDGE_FT = 0.15;
const ALR = {
  // Polar line-of-sight table for one head: farthest reach per direction bin.
  sightTable(h, obstacles, nb) {
    const t = new Float32Array(nb), R = h.maxR || MAX_THROW_FT;
    for (let k = 0; k < nb; k++) {
      const th = (k + 0.5) * 2 * Math.PI / nb, dx = Math.cos(th), dy = Math.sin(th);
      let r = R;
      if (h.piece && h.piece.length >= 3) r = Math.min(r, AL.reachIn(h.piece, h.x, h.y, dx, dy, 3));
      if (obstacles) for (const ob of obstacles) if (ob.length >= 3) r = Math.min(r, AL.rayToPoly(h.x, h.y, dx, dy, ob));
      t[k] = r;
    }
    return t;
  },
  layout(heads, obstacles, opt) {
    opt = opt || {};
    const g = opt.res || 0.25, NB = 3600, live = heads.filter((h) => !h.skip);
    if (!live.length) return { polys: {} };
    // bounds: every head's reach circle
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const h of live) { const R = h.maxR || MAX_THROW_FT; x0 = Math.min(x0, h.x - R); y0 = Math.min(y0, h.y - R); x1 = Math.max(x1, h.x + R); y1 = Math.max(y1, h.y + R); }
    x0 -= g; y0 -= g;
    const W = Math.ceil((x1 - x0) / g) + 2, H = Math.ceil((y1 - y0) / g) + 2;
    const sight = live.map((h) => ALR.sightTable(h, obstacles, NB));
    const binOf = (dx, dy) => { let a = Math.atan2(dy, dx); if (a < 0) a += 2 * Math.PI; return Math.min(NB - 1, Math.floor(a / (2 * Math.PI) * NB)); };
    // exact straight-line test, used where neighbouring direction bins disagree
    // (beside a corner) so a pixel is never lost to the binning
    const exact = (k, px, py) => {
      const h = live[k], dx = px - h.x, dy = py - h.y, d = Math.hypot(dx, dy), ux = dx / d, uy = dy / d;
      if (d > (h.maxR || MAX_THROW_FT)) return false;
      if (obstacles) for (const ob of obstacles) if (ob.length >= 3 && AL.rayToPoly(h.x, h.y, ux, uy, ob) < d - 1e-6) return false;
      if (h.piece && h.piece.length >= 3 && AL.reachIn(h.piece, h.x, h.y, ux, uy, 3) < d - 1e-6) return false;
      return true;
    };
    const sees = (k, px, py) => {
      const h = live[k], dx = px - h.x, dy = py - h.y, d = Math.hypot(dx, dy);
      if (d < 1e-9) return true;
      const b = binOf(dx, dy), t = sight[k], r0 = t[b], r1 = t[(b + 1) % NB], r2 = t[(b + NB - 1) % NB];
      const lo = Math.min(r0, r1, r2), hi = Math.max(r0, r1, r2);
      if (d <= lo) return true;
      if (d > hi) return false;
      return exact(k, px, py);
    };
    const score = (k, px, py) => Math.hypot(px - live[k].x, py - live[k].y) / (live[k].maxR || MAX_THROW_FT);
    // 3. label: a flood. Every head's front starts at once and grows outward square by
    //    square, cheapest first (distance / reach; with equal throws, simply distance), and
    //    a square belongs to the first front to reach it. Water only goes out in straight
    //    lines, so a front takes a square only if the straight line back to its head
    //    crosses no other head's ground. Fronts stop at each other, at walls and the lawn
    //    edge, and at their throw.
    const lab = new Int16Array(W * H).fill(-1);
    const reserved = new Int16Array(W * H).fill(-1);
    const sq = (k, i, j) => { const px = x0 + (i + 0.5) * g, py = y0 + (j + 0.5) * g, q = g * 0.4;
      return sees(k, px, py) || sees(k, px - q, py - q) || sees(k, px + q, py - q) || sees(k, px - q, py + q) || sees(k, px + q, py + q); };
    const NK = live.length;
    const flood = () => {
      lab.fill(-1);
      const hs = [], hp = [], hk = [], tried = new Uint8Array(W * H * NK);
      const less = (a, b) => hs[a] < hs[b] || (hs[a] === hs[b] && (hp[a] < hp[b] || (hp[a] === hp[b] && hk[a] < hk[b])));
      const swap = (a, b) => { let t = hs[a]; hs[a] = hs[b]; hs[b] = t; t = hp[a]; hp[a] = hp[b]; hp[b] = t; t = hk[a]; hk[a] = hk[b]; hk[b] = t; };
      const push = (sc, p, k) => { hs.push(sc); hp.push(p); hk.push(k); let n = hs.length - 1; while (n > 0) { const m = (n - 1) >> 1; if (!less(n, m)) break; swap(n, m); n = m; } };
      const pop = () => { const r = [hp[0], hk[0]]; const n1 = hs.length - 1; swap(0, n1); hs.pop(); hp.pop(); hk.pop();
        let n = 0; for (;;) { const a = 2 * n + 1, b = a + 1; let m = n; if (a < hs.length && less(a, m)) m = a; if (b < hs.length && less(b, m)) m = b; if (m === n) break; swap(n, m); n = m; } return r; };
      const offer = (k, i, j) => {
        if (i < 0 || j < 0 || i >= W || j >= H) return; const p = j * W + i;
        if (lab[p] >= 0 || (reserved[p] >= 0 && reserved[p] !== k) || tried[p * NK + k]) return; tried[p * NK + k] = 1;
        const h = live[k], px = x0 + (i + 0.5) * g, py = y0 + (j + 0.5) * g;
        if (Math.hypot(px - h.x, py - h.y) > (h.maxR || MAX_THROW_FT) + g || !sq(k, i, j)) return;
        push(score(k, px, py), p, k);
      };
      live.forEach((h, k) => offer(k, Math.floor((h.x - x0) / g), Math.floor((h.y - y0) / g)));
      while (hs.length) {
        const [p, k] = pop(); if (lab[p] >= 0) continue;
        const i = p % W, j = (p - i) / W, h = live[k], px = x0 + (i + 0.5) * g, py = y0 + (j + 0.5) * g, d = Math.hypot(px - h.x, py - h.y);
        if (reserved[p] !== k && d > g * 1.5) {
          // (a line that only grazes a neighbour's edge - under 1 ft of its ground, as along
          //  a seam drawn in 3 in squares - isn't blocked)
          let blocked = false, foreign = 0;
          for (let t = g / 2; t < d - g * 0.75; t += g / 2) {
            const qi = Math.floor((h.x + (px - h.x) * t / d - x0) / g), qj = Math.floor((h.y + (py - h.y) * t / d - y0) / g);
            const L = lab[qj * W + qi]; if (L >= 0 && L !== k && (foreign += g / 2) > 1) { blocked = true; break; }
          }
          if (blocked) continue;
        }
        lab[p] = k;
        for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) if (di || dj) offer(k, i + di, j + dj);
      }
    };
    // Lawn no front reached (it sits behind someone else's ground for every head that can
    // water it; with equal throws that only happens round walls) is still watered: by the
    // best head that can see it, which has to spray across the ground in between, so that
    // ground is set aside for it too and the flood is run again. One zone covers it, not two.
    const leftovers = () => {
      const best = new Float32Array(W * H).fill(Infinity), who = new Int16Array(W * H).fill(-1);
      live.forEach((h, k) => {
        const R = h.maxR || MAX_THROW_FT;
        const i0 = Math.max(0, Math.floor((h.x - R - x0) / g)), i1 = Math.min(W - 1, Math.ceil((h.x + R - x0) / g));
        const j0 = Math.max(0, Math.floor((h.y - R - y0) / g)), j1 = Math.min(H - 1, Math.ceil((h.y + R - y0) / g));
        for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
          const p = j * W + i; if (lab[p] >= 0) continue;
          const px = x0 + (i + 0.5) * g, py = y0 + (j + 0.5) * g, d = Math.hypot(px - h.x, py - h.y);
          if (d > R || !sq(k, i, j)) continue;
          // the head that has to spray across the least of other zones' ground to get there
          // (then the nearest), so the crossing - and the ground set aside for it - is smallest
          let cross = 0;
          for (let t = g / 2; t < d; t += g / 2) {
            const qi = Math.floor((h.x + (px - h.x) * t / d - x0) / g), qj = Math.floor((h.y + (py - h.y) * t / d - y0) / g);
            const L = lab[qj * W + qi]; if (L >= 0 && L !== k) cross += g / 2;
          }
          // past 3 ft of someone else's zone it isn't worth it: the patch is left dry (Check
          // coverage shows it) rather than a zone reaching right across its neighbour
          if (cross > 3) continue;
          const sc = cross * 1000 + score(k, px, py); if (sc < best[p]) { best[p] = sc; who[p] = k; }
        }
      });
      return who;
    };
    flood();
    for (let round = 0; round < 3; round++) {
      const who = leftovers(); let added = 0;
      for (let p = 0; p < W * H; p++) {
        const k = who[p]; if (k < 0) continue;
        if (reserved[p] !== k) { reserved[p] = k; added++; }
        const i = p % W, j = (p - i) / W, h = live[k], px = x0 + (i + 0.5) * g, py = y0 + (j + 0.5) * g, d = Math.hypot(px - h.x, py - h.y);
        for (let t = g / 2; t < d; t += g / 2) {
          const qi = Math.floor((h.x + (px - h.x) * t / d - x0) / g), qj = Math.floor((h.y + (py - h.y) * t / d - y0) / g);
          for (const [ai, aj] of [[qi, qj], [qi + 1, qj], [qi - 1, qj], [qi, qj + 1], [qi, qj - 1]]) {
            if (ai < 0 || aj < 0 || ai >= W || aj >= H) continue;
            const q = aj * W + ai, L = lab[q];
            if (reserved[q] >= 0 || L === k || L < 0 || !sq(k, ai, aj)) continue;
            const o = live[L]; if (Math.hypot(x0 + (ai + 0.5) * g - o.x, y0 + (aj + 0.5) * g - o.y) < 2) continue;   // right by its own head stays
            reserved[q] = k; added++;
          }
        }
      }
      if (!added) break;
      flood();
    }
    { const who = leftovers(); for (let p = 0; p < W * H; p++) if (who[p] >= 0) lab[p] = who[p]; }
    const cx = (i) => x0 + (i + 0.5) * g, cy = (j) => y0 + (j + 0.5) * g;
    const nextBest = (idx, not) => {
      const i = idx % W, j = (idx - i) / W, px = cx(i), py = cy(j);
      let bk = -1, bs = Infinity;
      for (let k = 0; k < live.length; k++) { if (k === not || !sees(k, px, py)) continue; const s = score(k, px, py); if (s < bs) { bs = s; bk = k; } }
      return bk;
    };
    // 4a. islands: every pixel of a head's label that isn't connected to its main
    //     region goes to the next-best head that can water it
    const fixIslands = () => {
      const comp = new Int32Array(W * H).fill(-1);
      let nc = 0; const compLab = [], compSize = [], compPix = [];
      for (let idx = 0; idx < W * H; idx++) {
        if (lab[idx] < 0 || comp[idx] >= 0) continue;
        const L = lab[idx], stack = [idx], pix = []; comp[idx] = nc;
        while (stack.length) {
          const p = stack.pop(); pix.push(p); const i = p % W, j = (p - i) / W;
          if (i > 0 && comp[p - 1] < 0 && lab[p - 1] === L) { comp[p - 1] = nc; stack.push(p - 1); }
          if (i < W - 1 && comp[p + 1] < 0 && lab[p + 1] === L) { comp[p + 1] = nc; stack.push(p + 1); }
          if (j > 0 && comp[p - W] < 0 && lab[p - W] === L) { comp[p - W] = nc; stack.push(p - W); }
          if (j < H - 1 && comp[p + W] < 0 && lab[p + W] === L) { comp[p + W] = nc; stack.push(p + W); }
        }
        compLab.push(L); compSize.push(pix.length); compPix.push(pix); nc++;
      }
      // main component per head: the one nearest the head (normally under it)
      const main = live.map((h, k) => {
        let bc = -1, bd = Infinity;
        for (let c = 0; c < nc; c++) {
          if (compLab[c] !== k) continue;
          let dmin = Infinity;
          for (const p of compPix[c]) { const i = p % W, j = (p - i) / W, d = Math.hypot(cx(i) - h.x, cy(j) - h.y); if (d < dmin) dmin = d; if (dmin < g) break; }
          if (dmin < bd - 1e-9 || (Math.abs(dmin - bd) < 1e-9 && compSize[c] > compSize[bc])) { bd = dmin; bc = c; }
        }
        return bc;
      });
      let moved = 0;
      for (let c = 0; c < nc; c++) {
        const k = compLab[c]; if (c === main[k]) continue;
        for (const p of compPix[c]) { const nk = nextBest(p, k); if (nk >= 0) { lab[p] = nk; moved++; } }
      }
      return moved;
    };
    // 4b. 3x3 majority smoothing (a pixel only changes to a head that can water it)
    const smooth = () => {
      const out = lab.slice(); let changed = 0;
      for (let j = 1; j < H - 1; j++) for (let i = 1; i < W - 1; i++) {
        const idx = j * W + i, L = lab[idx]; if (L < 0) continue;
        const cnt = new Map();
        for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) {
          if (!di && !dj) continue; const v = lab[idx + dj * W + di]; if (v >= 0) cnt.set(v, (cnt.get(v) || 0) + 1);
        }
        let bv = L, bc = cnt.get(L) || 0;
        for (const [v, c] of cnt) if (c > bc) { bv = v; bc = c; }
        if (bv !== L && bc >= 5 && sees(bv, cx(i), cy(j))) { out[idx] = bv; changed++; }
      }
      lab.set(out); return changed;
    };
    fixIslands();
    for (let pass = 0; pass < 2; pass++) { if (!smooth()) break; }
    for (let pass = 0; pass < 3; pass++) { if (!fixIslands()) break; }
    // 5. convert each region to one distance per direction, then to the point cap
    let polys = {};
    const labelAt = (x, y) => { const i = Math.floor((x - x0) / g), j = Math.floor((y - y0) / g); return (i < 0 || j < 0 || i >= W || j >= H) ? -1 : lab[j * W + i]; };
    const STEPS = 1440, TAU = 2 * Math.PI, pad = g * 0.71, ov = Math.max(0, Math.min(3, +opt.overlap || 0));
    const outline = (h, k) => {
      // farthest edge of the head's own pixels in each direction bin; a pixel counts in
      // every bin its footprint touches, so the outline can never cut a corner off one
      const R = h.maxR || MAX_THROW_FT, pix = [], far = new Float64Array(STEPS);
      const i0 = Math.max(0, Math.floor((h.x - R - x0) / g)), i1 = Math.min(W - 1, Math.ceil((h.x + R - x0) / g));
      const j0 = Math.max(0, Math.floor((h.y - R - y0) / g)), j1 = Math.min(H - 1, Math.ceil((h.y + R - y0) / g));
      // the head's own squares, plus (seam overlap) a neighbour's squares within `ov` ft of
      // them that this head can also water - so it sprays that far past the seam
      const BW = i1 - i0 + 1, mine = new Uint8Array(BW * (j1 - j0 + 1));
      for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) if (lab[j * W + i] === k) mine[(j - j0) * BW + (i - i0)] = 1;
      if (ov > 0) {
        const n = Math.ceil(ov / g), r2 = (ov / g) ** 2, add = [];
        for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
          if (lab[j * W + i] !== k) continue;
          // only from squares on a seam (next to another head's ground)
          let seam = false;
          for (let dj = -1; dj <= 1 && !seam; dj++) for (let di = -1; di <= 1; di++) { const ii = i + di, jj = j + dj; if (ii >= 0 && jj >= 0 && ii < W && jj < H) { const L = lab[jj * W + ii]; if (L >= 0 && L !== k) { seam = true; break; } } }
          if (!seam) continue;
          for (let dj = -n; dj <= n; dj++) for (let di = -n; di <= n; di++) {
            if (di * di + dj * dj > r2) continue;
            const ii = i + di, jj = j + dj; if (ii < i0 || jj < j0 || ii > i1 || jj > j1) continue;
            const m = (jj - j0) * BW + (ii - i0); if (mine[m]) continue;
            const L = lab[jj * W + ii]; if (L < 0 || L === k) continue;
            mine[m] = 2; add.push(ii, jj);
          }
        }
        for (let q = 0; q < add.length; q += 2) { const ii = add[q], jj = add[q + 1]; if (!sees(k, cx(ii), cy(jj))) mine[(jj - j0) * BW + (ii - i0)] = 0; }
      }
      for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
        if (!mine[(j - j0) * BW + (i - i0)]) continue;
        const dx = cx(i) - h.x, dy = cy(j) - h.y, d = Math.hypot(dx, dy);
        pix.push(dx, dy);
        if (d < pad) continue;
        let a = Math.atan2(dy, dx); if (a < 0) a += TAU;
        const half = Math.asin(Math.min(1, pad / d));
        const s0 = Math.floor((a - half) / TAU * STEPS), s1 = Math.floor((a + half) / TAU * STEPS);
        for (let s2 = s0; s2 <= s1; s2++) { const b = ((s2 % STEPS) + STEPS) % STEPS; if (d + pad > far[b]) far[b] = d + pad; }
      }
      // right by its own head the ground is always its own (nobody else is nearer for
      // their reach), so cover the first 1.5 ft it can see in every direction - a head on
      // the lawn edge otherwise leaves thin wedges beside itself
      for (let b = 0; b < STEPS; b++) {
        const sb = sight[k][Math.min(NB - 1, Math.floor((b + 0.5) / STEPS * NB))], near = Math.min(sb, 1.5);
        if (near > 0.3 && near > far[b]) far[b] = near;
      }
      // close notches narrower than ~2 degrees (dilate, then erode): a seam that runs
      // across the 3 in squares otherwise comes out as a little staircase. Only ever
      // adds ground, so nothing the head owns is lost.
      { const HW = 4, dil = new Float64Array(STEPS), clo = new Float64Array(STEPS);
        for (let b = 0; b < STEPS; b++) { let m = 0; for (let q = -HW; q <= HW; q++) m = Math.max(m, far[(b + q + STEPS) % STEPS]); dil[b] = m; }
        for (let b = 0; b < STEPS; b++) { let m = Infinity; for (let q = -HW; q <= HW; q++) m = Math.min(m, dil[(b + q + STEPS) % STEPS]); clo[b] = Math.max(far[b], m); }
        far.set(clo); }
      // two corners per bin (its start and end angle), pushed out so the chord between
      // them still clears the bin's farthest point
      const prof = [], sec = 1 / Math.cos(Math.PI / STEPS);
      for (let b = 0; b < STEPS; b++) {
        let rmax = 0, rcap = Infinity;
        // (one bin either side too: along a shadow edge the line of sight changes inside a bin)
        // rcap, the least of them, limits how far a corner may later be pushed out there
        for (let q = Math.floor((b - 1) / STEPS * NB); q <= Math.floor((b + 2) / STEPS * NB); q++) { const v = sight[k][(q % NB + NB) % NB]; rmax = Math.max(rmax, v); rcap = Math.min(rcap, v); }
        // a pixel's corner may stick past the lawn edge; the outline stops at it
        const r = far[b] ? Math.min(far[b] * sec, rmax + EDGE_FT) : 0;
        const edge = r > 0 && r >= rmax - 0.3;   // stops at the lawn edge, an obstacle or the throw
        rcap = Math.max(rcap, Math.min(r, rmax));
        prof.push({ th: b / STEPS * TAU + 1e-7, r, rmax, rcap, edge }, { th: (b + 1) / STEPS * TAU - 1e-7, r, rmax, rcap, edge });
      }
      return ALR.toRing(h, prof, opt.maxPoints || MAX_POINTS, pix, g);
    };
    let rings = live.map((h, k) => outline(h, k));
    live.forEach((h, k) => { polys[h.id] = rings[k]; });
    return { polys, grid: { x0, y0, g, W, H, lab }, heads: live };
  },
  /* Profile (angle, r) -> outline with at most `cap` points. Angles increase all the
     way round; where the region has no ground the head itself is a vertex, so the
     polygon never crosses itself. */
  toRing(h, prof, cap, pix, g) {
    const MINR = 0.3, n = prof.length;
    if (!prof.some((p) => p.r > MINR)) return [];
    // start at a gap if there is one, so the ring opens and closes on the head
    let start = 0;
    const gi = prof.findIndex((p) => p.r <= MINR);
    if (gi >= 0) start = gi;
    const pts = [];
    let inGap = prof[start].r <= MINR;
    if (inGap) pts.push({ x: h.x, y: h.y, head: true });
    for (let s = 0; s < n; s++) {
      const p = prof[(start + s) % n];
      if (p.r <= MINR) { if (!inGap) { pts.push({ x: h.x, y: h.y, head: true }); inGap = true; } continue; }
      inGap = false;
      pts.push({ x: h.x + Math.cos(p.th) * p.r, y: h.y + Math.sin(p.th) * p.r, th: p.th, rmax: p.rmax, rcap: p.rcap, edge: p.edge });
    }
    // simplify (keeps order, so the outline stays simple), tightest tolerance that fits
    // leave some of the point budget for the refinement below
    const target = Math.max(8, cap - 12);
    // start at ~5 in: finer than that only traces the 3 in squares as a staircase
    let tol = 0.4, ring = ALR.simplify(pts, tol, h);
    while (ring.length > target && tol < 50) { tol *= 1.25; ring = ALR.simplify(pts, tol, h); }
    // push corners out (along their own direction) so the straight edges cover the
    // ground they replaced; never past what the head can reach in that direction
    // the outline must still contain every profile point (so every owned pixel). Where
    // it can't (the corner would go past the head's throw), spend a spare point there.
    const flat = [];
    // (at the head's limit, its true throw is the target; the extra edge allowance is slack)
    for (const p of pts) if (!p.head) {
      const vx = p.x - h.x, vy = p.y - h.y, d = Math.hypot(vx, vy) || 1e-9, t = p.rmax != null ? Math.min(d, p.rmax) : d;
      flat.push(vx / d * t, vy / d * t);
    }
    const mp = Math.max(1, tol * 3);
    let out = ALR.coverPixels(h, ring, flat, 0, mp);
    for (let guard = 0; guard < cap && ring.length < cap; guard++) {
      const w = ALR.worstShort(h, out, pts, new Set(ring));
      if (!w || w.short < 0.04) break;
      const at = pts.indexOf(w.p); if (at < 0) break;
      // insert in profile order (the ring may start anywhere in the profile)
      const order = ring.map((q) => pts.indexOf(q)), N = pts.length;
      let pos = -1;
      for (let k = 0; k < ring.length; k++) {
        const a = order[k], b = order[(k + 1) % ring.length];
        if ((at - a + N) % N < (b - a + N) % N || ring.length === 1) { pos = k + 1; break; }
      }
      if (pos < 0) break;
      ring.splice(pos, 0, w.p);
      out = ALR.coverPixels(h, ring, flat, 0, mp);
    }
    ring = out;
    return AL.reinforce(ring.map((p) => ({ x: p.x, y: p.y })), 8, cap);
  },
  // RDP on a closed ring: split at the two points farthest apart, simplify both halves.
  simplify(pts, tol, h) {
    if (pts.length <= 3) return pts.slice();
    let a = 0, b = 1, bd = -1;
    for (let i = 0; i < pts.length; i += Math.max(1, pts.length >> 6)) for (let j = 0; j < pts.length; j++) {
      const d = (pts[i].x - pts[j].x) ** 2 + (pts[i].y - pts[j].y) ** 2; if (d > bd) { bd = d; a = i; b = j; }
    }
    if (a > b) [a, b] = [b, a];
    const left = pts.slice(a, b + 1), right = pts.slice(b).concat(pts.slice(0, a + 1));
    const keepHead = (seg) => {    // head vertices are always kept (they mark a gap)
      const out = []; let last = 0;
      for (let i = 1; i < seg.length; i++) if (seg[i].head || i === seg.length - 1) { const part = h ? ALR.rdpRadial(seg.slice(last, i + 1), tol, h) : AL.rdp(seg.slice(last, i + 1), tol); out.push(...part.slice(0, -1)); last = i; }
      out.push(seg[seg.length - 1]); return out;
    };
    const L = keepHead(left), Rr = keepHead(right);
    return L.slice(0, -1).concat(Rr.slice(0, -1));
  },
  /* RDP where the error is measured along the head's own direction (how far short of,
     or past, the point the straight edge is when looking from the head). Plain RDP
     measures square to the edge, which lets an edge running nearly towards the head
     cut deep into the ground beside it. */
  rdpRadial(seg, tol, h) {
    if (seg.length <= 2) return seg.slice();
    const A = seg[0], B = seg[seg.length - 1], ex = B.x - A.x, ey = B.y - A.y;
    // an edge out from the head can't be pushed out afterwards, so it's held tighter
    if (A.head || B.head) return AL.rdp(seg, tol / 3);
    let wi = -1, we = tol;
    for (let i = 1; i < seg.length - 1; i++) {
      const q = seg[i], ux = q.x - h.x, uy = q.y - h.y, d = Math.hypot(ux, uy) || 1e-9;
      const den = (ux / d) * ey - (uy / d) * ex;
      let err;
      // plain distance to the edge's line, unless looking from the head shows a larger
      // miss AND the edge isn't running almost straight out from the head (where a
      // sideways miss of an inch would read as feet)
      const L = Math.hypot(ex, ey) || 1e-9, perp = Math.abs((q.x - A.x) * ey - (q.y - A.y) * ex) / L;
      if (Math.abs(den) < 1e-9) err = perp;
      // a point beyond the edge (d > r) is pushed out to afterwards, so it may miss by
      // twice as much as one the edge passes outside of (that would be overspray)
      // and where the point is the lawn edge, an obstacle or the throw (not a neighbour),
      // passing outside it is overspray, so that is held to half
      else { const r = ((A.x - h.x) * ey - (A.y - h.y) * ex) / den; err = r <= 0 ? Infinity : Math.min(d > r ? (d - r) / 2 : (r - d) * (q.edge ? 2 : 1), perp * 3); }
      if (err > we) { we = err; wi = i; }
    }
    if (wi < 0) return [A, B];
    // an edge that would pass behind the head (the stretch covers half a turn or more):
    // split it in the middle, not one point at a time
    if (we === Infinity) wi = seg.length >> 1;
    const L = ALR.rdpRadial(seg.slice(0, wi + 1), tol, h), R = ALR.rdpRadial(seg.slice(wi), tol, h);
    return L.slice(0, -1).concat(R);
  },
  cover(h, ring, pts, tol) {
    const idx = ring.map((p) => pts.indexOf(p)), n = ring.length;
    if (idx.some((i) => i < 0) || n < 3) return ring;
    const push = new Array(n).fill(0);
    for (let k = 0; k < n; k++) {
      const A = ring[k], B = ring[(k + 1) % n]; if (A.head || B.head) continue;
      const ex = B.x - A.x, ey = B.y - A.y, L = Math.hypot(ex, ey) || 1e-9, nx = ey / L, ny = -ex / L;
      const side = Math.sign((A.x - h.x) * nx + (A.y - h.y) * ny) || 1;
      let worst = 0;
      for (let i = (idx[k] + 1) % pts.length; i !== idx[(k + 1) % n]; i = (i + 1) % pts.length) {
        const q = pts[i]; if (q.head) continue;
        const out = ((q.x - A.x) * nx + (q.y - A.y) * ny) * side; if (out > worst) worst = out;
      }
      worst = Math.min(worst, tol);
      push[k] = Math.max(push[k], worst); push[(k + 1) % n] = Math.max(push[(k + 1) % n], worst);
    }
    return ring.map((p, k) => {
      if (!push[k] || p.head) return { x: p.x, y: p.y, head: p.head, rmax: p.rmax };
      const vx = p.x - h.x, vy = p.y - h.y, d = Math.hypot(vx, vy) || 1e-9;
      // straight edges across a curve at the head's limit may poke out by an inch or two
      const nd = Math.min(d + push[k], p.rmax != null ? Math.max(d, p.rmax + EDGE_FT) : d + push[k]);
      return { x: h.x + vx / d * nd, y: h.y + vy / d * nd, rmax: p.rmax };
    });
  },
  // the profile point furthest outside the outline (looking from the head)
  worstShort(h, ring, pts, skip) {
    const n = ring.length, TAU = 2 * Math.PI, norm = (a) => (a % TAU + TAU) % TAU;
    const ang = ring.map((p) => p.head ? null : norm(Math.atan2(p.y - h.y, p.x - h.x)));
    let best = null;
    for (const q of pts) {
      if (q.head || (skip && skip.has(q))) continue;
      const dx = q.x - h.x, dy = q.y - h.y, d0 = Math.hypot(dx, dy); if (d0 < 1e-9) continue;
      const d = q.rmax != null ? Math.min(d0, q.rmax) : d0;
      const th = norm(Math.atan2(dy, dx)), ux = dx / d0, uy = dy / d0, qx = h.x + ux * d, qy = h.y + uy * d;
      for (let k = 0; k < n; k++) {
        const a = ang[k], b = ang[(k + 1) % n]; if (a == null || b == null) continue;
        const span = norm(b - a); if (span > Math.PI || norm(th - a) > span + 1e-12) continue;
        const A = ring[k], B = ring[(k + 1) % n], ex = B.x - A.x, ey = B.y - A.y, den = ux * ey - uy * ex;
        if (Math.abs(den) < 1e-12) break;
        const r = ((A.x - h.x) * ey - (A.y - h.y) * ex) / den, L = Math.hypot(ex, ey) || 1e-9;
        const out = ((qx - A.x) * ey - (qy - A.y) * ex) / L * Math.sign((A.x - h.x) * ey - (A.y - h.y) * ex || 1);
        // ranked by the true width of the miss (square to the edge), so the point budget
        // goes to the widest misses first
        let sh = Math.min(d - r, Math.max(0, out));
        // at the lawn edge, an obstacle or the throw, an edge passing more than ~2 in
        // outside the point is overspray: that point is wanted as a corner too
        if (q.edge && r - d0 > 0.2) sh = Math.max(sh, Math.min(r - d0, Math.max(0, -out)) - 0.2);
        if (!best || sh > best.short) best = { p: q, short: sh };
        break;
      }
    }
    return best;
  },
  /* Guarantee: every pixel the head owns lies inside its outline. The outline is
     star-shaped around the head, so for each pixel find the edge in its direction; if
     the pixel (plus half a diagonal) is beyond it, scale that edge's two corners out
     from the head until it isn't - never past what the head can reach there. */
  coverPixels(h, ring, pix, g, maxPush) {
    const n = ring.length; if (n < 3) return ring;
    const TAU = 2 * Math.PI, NB = 720, norm = (a) => (a % TAU + TAU) % TAU;
    const ang = ring.map((p) => p.head ? null : norm(Math.atan2(p.y - h.y, p.x - h.x)));
    const bins = Array.from({ length: NB }, () => []);
    for (let k = 0; k < n; k++) {
      const a = ang[k], b = ang[(k + 1) % n]; if (a == null || b == null) continue;
      const span = norm(b - a); if (span > Math.PI) continue;
      const b0 = Math.floor(a / TAU * NB), nb = Math.ceil(span / TAU * NB) + 1;
      for (let t = 0; t <= nb; t++) bins[(b0 + t) % NB].push(k);
    }
    const f = new Float64Array(n).fill(1), pad = g;
    for (let q = 0; q < pix.length; q += 2) {
      const dx = pix[q], dy = pix[q + 1], d = Math.hypot(dx, dy); if (d < 1e-9) continue;
      const th = norm(Math.atan2(dy, dx)), ux = dx / d, uy = dy / d;
      for (const k of bins[Math.min(NB - 1, Math.floor(th / TAU * NB))]) {
        const a = ang[k], span = norm(ang[(k + 1) % n] - a);
        if (norm(th - a) > span + 1e-12) continue;
        const A = ring[k], B = ring[(k + 1) % n], ex = B.x - A.x, ey = B.y - A.y;
        const den = ux * ey - uy * ex; if (Math.abs(den) < 1e-12) continue;
        const r = ((A.x - h.x) * ey - (A.y - h.y) * ex) / den;
        if (r > 1e-9 && d + pad > r + 1e-9) {
          // first try moving only the corner nearer the head (on an edge running out from
          // the head, that's the one the miss is beside; moving the far one would spray
          // past it), else move both
          const k2 = (k + 1) % n, inner = Math.hypot(A.x - h.x, A.y - h.y) <= Math.hypot(B.x - h.x, B.y - h.y) ? k : k2;
          const I = ring[inner], O = inner === k ? B : A, di = Math.hypot(I.x - h.x, I.y - h.y) || 1e-9;
          // (the push limit is for moving both corners; one corner alone, within what its
          // head can reach, only moves the edge over ground the head can water)
          const capI = I.rcap != null ? I.rcap : I.rmax;
          const limI = capI != null ? Math.max(di, capI + EDGE_FT) : di + (maxPush || 0);
          const rAt = (sc) => { const ix = h.x + (I.x - h.x) * sc, iy = h.y + (I.y - h.y) * sc, fx = O.x - ix, fy = O.y - iy, dd = ux * fy - uy * fx;
            return Math.abs(dd) < 1e-12 ? 0 : ((ix - h.x) * fy - (iy - h.y) * fx) / dd; };
          const sMax = limI / di;
          // only for an edge running roughly out from the head (within ~17 degrees);
          // across the head's view, moving one corner far would bulge the edge
          const L2 = Math.hypot(ex, ey) || 1e-9, sinPhi = Math.abs(((I.x - h.x) * ey - (I.y - h.y) * ex) / (di * L2));
          if (sinPhi < 0.3 && sMax > 1 && rAt(sMax) >= d + pad) {
            let lo = 1, hi = sMax; for (let it = 0; it < 30; it++) { const mid = (lo + hi) / 2; if (rAt(mid) >= d + pad) hi = mid; else lo = mid; }
            if (hi > f[inner]) f[inner] = hi;
          } else { const need = (d + pad) / r; if (need > f[k]) f[k] = need; if (need > f[k2]) f[k2] = need; }
        }
        break;
      }
    }
    return ring.map((p, k) => {
      if (p.head || f[k] <= 1) return p;
      const vx = p.x - h.x, vy = p.y - h.y, d = Math.hypot(vx, vy) || 1e-9;
      const cap = p.rcap != null ? p.rcap : p.rmax;
      const lim = cap != null ? Math.max(d, cap + EDGE_FT) : d * f[k];
      const nd = Math.min(d * f[k], lim, maxPush != null ? d + maxPush : Infinity);
      return { x: h.x + vx / d * nd, y: h.y + vy / d * nd, rmax: p.rmax, rcap: p.rcap };
    });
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
    this._lmap = null; this._anchor = null; this._saveMsg = ""; this.__dirty = false;
    this._ctlMsg = null; this._ctlBusy = false;   // watering-control feedback + in-flight guard
  }
  // HA tells a panel when it's on a narrow screen (sidebar hidden): show the menu button
  set narrow(v) { this._narrow = !!v; this.toggleAttribute("narrow", this._narrow); }
  get narrow() { return !!this._narrow; }
  set hass(h) {
    this._hass = h; this._applyTheme();
    if (!this._built) { this._built = true; this._keyFn = (e) => this._onKey(e); window.addEventListener("keydown", this._keyFn);
      if (!this._visFn) { this._visFn = () => { if (document.visibilityState === "hidden") this._flushSave(); else this._refresh(); }; document.addEventListener("visibilitychange", this._visFn); } this._build(); this._refresh(); this._loadMap(); this._timer = setInterval(() => this._refresh(), 10000); }
  }
  /* Light or dark: the Appearance setting, or Home Assistant's own mode. */
  _applyTheme() {
    const t = (this._map && this._map.settings && this._map.settings.theme) || "auto";
    const dark = t === "auto" ? !(this._hass && this._hass.themes && this._hass.themes.darkMode === false) : t === "dark";
    if (this.hasAttribute("light") === dark) this.toggleAttribute("light", !dark);
  }
  disconnectedCallback() { this._flushSave(); if (this._keyFn) { window.removeEventListener("keydown", this._keyFn); this._keyFn = null; this._built = false; } this._tickLive(false); if (this._timer) clearInterval(this._timer); if (this._lmap) { this._lmap.remove(); this._lmap = null; } }

  /* The Refresh button: re-read everything from the controller now. */
  async _refreshNow() {
    if (this._refreshing || !this._hass) return;
    this._refreshing = true; this._renderStatus();
    try { this._data = await this._hass.connection.sendMessagePromise({ type: "watershed/refresh" }); this._error = null; }
    catch (e) { this._error = (e && e.message) || "Couldn't reach the controller."; }
    this._refreshing = false;
    this._updateHeader(); this._renderStatus(); if (this._data) this._editRightsCheck();
  }
  async _refresh() {
    if (!this._hass) return;
    if (document.visibilityState === "hidden" && this._data) return;   // a background tab or a dark wall tablet: catch up when shown
    try { this._data = await this._hass.connection.sendMessagePromise({ type: "watershed/get_data" }); this._error = null; }
    catch (e) { this._error = (e && e.message) || "Couldn't reach the controller."; }
    this._updateHeader();
    if (this._data) this._editRightsCheck();
    // Patch what changed instead of rebuilding the page: no scroll jumps, open sheets stay open.
    if (this._tab === "zones") this._zonesLive(true);
    else if (this._tab === "yard") { this._renderStatus(); if (!this._anim) { this._redraw(); this._renderZoneInfo(); } }
    else if (this._tab === "conditions" && this._cond && Date.now() - (this._condAt || 0) > 25000) this._loadConditions(true);
  }
  _settings() { return this._map && this._map.settings ? this._map.settings : DEFAULT_SETTINGS; }
  async _loadMap() {
    const def = { heads: [], boundaries: [], obstacles: [], zones: {}, profiles: [], activeProfile: null, satellite: { provider: "none", url: "", layer: "osm" }, settings: null, center: null };
    // Unsaved edits from before the page was hidden stay; they save on their own.
    if (this._map && this._dirty) { this._renderNav(); this._renderBody(); return; }
    let got;
    try { got = await this._hass.connection.sendMessagePromise({ type: "watershed/get_map" }); this._mapLoadErr = null; }
    catch (e) {
      // Never start from an empty layout because of a failed read: that would save over yours.
      this._mapLoadErr = (e && (e.message || e.code)) || "no reply";
      if (this._map) { this._renderNav(); this._renderBody(); return; }
      got = def;
    }
    this._map = got; this._mapLoadFailed = got === def;
    const m = this._map = (this._map && typeof this._map === "object") ? this._map : def;
    if (!Array.isArray(m.boundaries)) m.boundaries = (Array.isArray(m.boundary) && m.boundary.length) ? [{ points: m.boundary }] : [];
    delete m.boundary;
    for (const k of ["heads", "boundaries", "obstacles"]) if (!Array.isArray(m[k])) m[k] = [];
    if (!m.zones || typeof m.zones !== "object") m.zones = {};
    if (!m.satellite) m.satellite = def.satellite;
    m.settings = Object.assign({}, DEFAULT_SETTINGS, m.settings || {});
    m.settings.layers = Object.assign({}, DEFAULT_SETTINGS.layers, (m.settings && m.settings.layers) || {});
    this._applyTheme();
    if (!Array.isArray(m.profiles)) m.profiles = [];
    if (!("activeProfile" in m)) m.activeProfile = null;
    // migrate away from any old feet-based schema (heads without lat)
    m.heads = m.heads.filter((h) => typeof h.lat === "number" && typeof h.lng === "number");
    m.heads.forEach((h, i) => { if (!h.id) h.id = "h" + Date.now().toString(36) + i; if (h.zone === undefined) h.zone = null; });
    this._renderNav(); this._renderBody();
  }
  /* Every change to the layout marks it dirty, which saves it automatically a moment
     later (and right away if the page is closed or hidden). Saves are queued, never
     overlapping, and an edit made while a save is in flight is saved after it. */
  get _dirty() { return !!this.__dirty; }
  set _dirty(v) {
    this.__dirty = !!v;
    if (v) { this._rev = (this._rev || 0) + 1; clearTimeout(this._autoT); this._autoT = setTimeout(() => this._autoSave(), 1500); }
  }
  _autoSave() {
    if (!this._dirty || !this._map) return;
    // don't save half a shape the user is still drawing; try again shortly
    const drawing = (this._curBound != null || this._curObs != null) && this._edit;
    if (drawing) { clearTimeout(this._autoT); this._autoT = setTimeout(() => this._autoSave(), 3000); return; }
    this._saveMap();
  }
  /* Watering and layout changes need an admin (the server checks too); others can look. */
  // The server says whether this user may make changes (admins, plus the editors an admin
  // picked in Watershed's options); until it has, go by Home Assistant's admin flag.
  _canEdit() {
    if (this._data && typeof this._data.can_edit === "boolean") return this._data.can_edit;
    return !(this._hass && this._hass.user && this._hass.user.is_admin === false);
  }
  /* After new data: if editing rights changed (first load, or an admin changed the list), redraw what depends on them. */
  _editRightsCheck() {
    const now = this._canEdit();
    if (this._lastCanEdit === undefined) { this._lastCanEdit = now; if (now) return; }
    else if (now === this._lastCanEdit) return;
    this._lastCanEdit = now; this._renderNav(); this._renderBody();
  }
  async _saveMap() {
    if (!this._map || !this._hass) return;
    if (!this._canEdit()) { this._dirty = false; return; }   // a viewer's layer toggles stay in this browser only
    if (this._mapLoadFailed) {           // we never read your saved layout: don't overwrite it
      this._saveMsg = "Not saved: layout didn't load"; this._saveErr = this._mapLoadErr; this._afterSave();
      this._loadMap(); return;
    }
    clearTimeout(this._autoT);
    if (this._saving) { this._saveAgain = true; return this._saving; }
    const rev = this._rev || 0;
    this._map.updated = new Date().toISOString();
    this._saveMsg = "Saving…"; this._afterSave();
    this._saving = (async () => {
      try {
        await this._hass.connection.sendMessagePromise({ type: "watershed/save_map", map: this._map });
        if ((this._rev || 0) === rev) this.__dirty = false;
        this._saveMsg = "Saved"; this._saveErr = null;
      } catch (e) {
        this._saveErr = (e && (e.message || e.code)) || "no reply";
        this._saveMsg = "Not saved: retry";
      }
    })();
    await this._saving; this._saving = null;
    if (this._saveAgain || (this._dirty && !this._saveErr)) { this._saveAgain = false; if (this._dirty) return this._saveMap(); }
    this._afterSave();
    clearTimeout(this._msgT);
    if (!this._saveErr) this._msgT = setTimeout(() => { this._saveMsg = ""; this._afterSave(); }, 2500);
  }
  _flushSave() { if (this._dirty && this._map && this._hass) this._saveMap(); }
  _afterSave() {
    if (this._tab === "yard" || this._tab === "editor") {
      const b = this.shadowRoot.getElementById("save");
      if (b) { b.textContent = this._saveMsg || (this._dirty ? "Save changes" : "Saved"); b.title = this._saveErr ? "Last save failed: " + this._saveErr : ""; b.classList.toggle("bad", !!this._saveErr); }
      else if (this._tab === "yard") this._renderMapToolbar();
    }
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
        :host{--c1:#0e1318;--c2:#141c24;--c3:#111920;--c4:#0f1720;--c5:#263240;--c6:#1d2731;--c7:#e8eef2;--c8:#8ca0ad;--c9:#7f919e;--c10:#35d0a5;--c11:#5fbf2f;--c12:#4fa8e8;--c13:#e0a33c;--c14:#ff7a9c;--c15:#b98cf0;--c16:#f07c82;--c17:#5ed4d8;--c18:#e9d45b;--c19:#e77fc3;--c20:#13241c;--c21:#1d3a2c;--c22:#132a16;--c23:#1d5c43;--c24:#2a2214;--c25:#5a4520;--c26:#151d25;--c27:#2a1416;--c28:#5a2231;--c29:#9fd0ff;--c30:#122233;--c31:#24496b;--c32:#c9b6f5;--c33:#1c1830;--c34:#3d3466;--c35:#121b23;--c36:#2a3744;--c37:#33414f;--c38:#0f161c;--c39:#1f2c38;--c40:#1f6b4f;--c41:#13251d;--c42:#101820;--c43:#07140f;--c44:#20121a;--c45:#3d4c58;--c46:#23303b;--c47:#0b1015;--c48:#35506a;--c49:#1f2a34;--c50:#0b1218;--c51:#13221c;--c52:#2f6b57;--c53:#7cc2a6;--c54:#7a5a22;--c55:#17150f;--c56:#394a57;--c57:#1d2a33;--c58:#512;--c59:#f6a;--c60:#f2c879;--c61:#121a21;--c62:#1b242d;--c63:#123;--c64:#17402f;--c65:#2f8a63;--c66:#d8f5e8;--c67:#123a2b;--c68:#2b3640;--c69:#d6f5ec;--c70:#0b6b52;--c71:#fff5;--c72:#1a2733;--c73:#0b1013;--c74:#1b222a;--c75:#ffb3c1;--c76:#3a1c22;--c77:#111c24;--c78:#2f5a44;--c79:#17261f;--c80:#cfe9dc;--c81:#5b6670;--c82:#888;--c83:#16251a;}
        :host{--held:#9fd0ff;--skipc:#c9b6f5;--err:#f6a;--track:#1f2a34;}
        :host([light]){--held:#1765a8;--skipc:#6a3fb0;--err:#c2185b;--track:#d5dee6;}
        /* a colour picked at run time (a tier's colour, a rule's state): as is on dark, darkened toward the text colour on light */
        .dyn{color:var(--dyn);} :host([light]) .dyn{color:color-mix(in srgb, var(--dyn) 40%, var(--ink));}
        :host([light]){--c1:#eef2f5;--c2:#ffffff;--c3:#f6f8fa;--c4:#f3f6f9;--c5:#c9d3df;--c6:#d5dee6;--c7:#162027;--c8:#516572;--c9:#53636e;--c10:#196c55;--c11:#366d1b;--c12:#15649e;--c13:#835a15;--c14:#c60033;--c15:#7f2de4;--c16:#c2161f;--c17:#1b6b6e;--c18:#6e600f;--c19:#b1217f;--c20:#e0efe8;--c21:#cee6da;--c22:#dceede;--c23:#badecf;--c24:#eee7db;--c25:#ddd0b9;--c26:#e0e6ed;--c27:#eedbdd;--c28:#ddb8c2;--c29:#0061be;--c30:#d7e1ec;--c31:#adc3d7;--c32:#5a2dc0;--c33:#dad6eb;--c34:#b0a8d3;--c35:#e1e9f0;--c36:#c5d0db;--c37:#bcc8d4;--c38:#e7edf2;--c39:#cfdae5;--c40:#b0d9ca;--c41:#e0efe8;--c42:#e4ebf1;--c43:#f0f8f4;--c44:#f0e4eb;--c45:#b4c1cb;--c46:#cdd8e1;--c47:#edf1f6;--c48:#a5bcd2;--c49:#d3dce5;--c50:#ebf1f5;--c51:#e2efea;--c52:#a7d4c5;--c53:#336d56;--c54:#d4c3a5;--c55:#f2f1eb;--c56:#b5c3cf;--c57:#d4dfe6;--c58:#e3c4cc;--c59:#c20056;--c60:#835a0d;--c61:#e3eaf0;--c62:#d9e0e8;--c63:#d8e2ec;--c64:#cde7dc;--c65:#266f50;--c66:#1d6f4a;--c67:#d3eae2;--c68:#c9d2da;--c69:#1b6f56;--c70:#bbded5;--c71:#1f1f1f55;--c72:#d4dfe9;--c73:#e9eef2;--c74:#dbe1e8;--c75:#c70025;--c76:#e7ced3;--c77:#e1eaf0;--c78:#b2d7c4;--c79:#dfebe6;--c80:#163023;--c81:#59636d;--c82:#626262;--c83:#e0ece3;}
        :host{--bg:var(--c1);--panel:var(--c2);--card:var(--c2);--card2:var(--c3);--well:var(--c4);--line:var(--c5);--line2:var(--c6);--ink:var(--c7);--sub:var(--c8);--faint:var(--c9);
              --teal:var(--c10);--green:var(--c11);--blue:var(--c12);--amber:var(--c13);--pink:var(--c14);
              --mon:var(--c12);--tue:var(--c13);--wed:var(--c15);--thu:var(--c16);--fri:var(--c17);--sat:var(--c18);--sun:var(--c19);
              display:block;min-height:100vh;min-height:100dvh;box-sizing:border-box;isolation:isolate;background:var(--bg);color:var(--ink);font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,system-ui,sans-serif;}
        /* One width and one left edge on every tab: title, tabs and page all line up,
           and nothing changes width when you switch tabs. */
        .wrap{max-width:1280px;margin:0 auto;padding:18px 24px 60px;box-sizing:border-box;}
        header{display:flex;align-items:center;gap:12px;height:44px;}
        header h1{font-size:20px;font-weight:700;margin:0;letter-spacing:-.2px;}
        :focus-visible{outline:2px solid var(--teal);outline-offset:2px;}
        /* touch screens: controls at least 40px tall, so they're easy to hit with a finger */
        @media (pointer:coarse){ .xbtn,.back,nav button,.xseg button{min-height:40px;} .xbtn.sm{min-height:36px;} }
        /* (isolation above keeps the map's controls - Leaflet stacks them at z-index 400-1000 -
            under Home Assistant's own menu and dialogs) */
        /* Home Assistant hides its sidebar on narrow screens; a panel has to offer the button */
        .hamenu{display:none;background:none;border:0;color:var(--ink);width:44px;height:44px;margin-left:-10px;border-radius:50%;cursor:pointer;align-items:center;justify-content:center;}
        :host([narrow]) .hamenu{display:inline-flex;}
        .hamenu:hover{background:rgba(255,255,255,.06);}
        header .sp{flex:1;} header .brk{display:none;}
        nav{display:flex;gap:2px;border-bottom:1px solid var(--line);margin:6px 0 20px;overflow-x:auto;scrollbar-width:none;flex:1;min-width:0;}
        .navwrap{display:flex;align-items:flex-start;position:relative;} .navarr{display:none;flex:none;background:transparent;border:0;color:var(--ink);font-size:24px;line-height:1;width:32px;min-height:40px;cursor:pointer;margin-top:6px;}
        .navwrap.less .navarr.l,.navwrap.more .navarr.r{display:block;} .navarr.r{background:linear-gradient(90deg,transparent,var(--bg) 40%);} .navarr.l{background:linear-gradient(270deg,transparent,var(--bg) 40%);} .navwrap.more nav{-webkit-mask-image:none;mask-image:none;}
        nav button{background:none;border:0;color:var(--sub);padding:10px 14px;font-size:14px;cursor:pointer;border-bottom:2px solid transparent;margin-bottom:-1px;white-space:nowrap;font-family:inherit;}
        nav button:first-child{padding-left:2px;}
        nav button.on{color:var(--ink);border-bottom-color:var(--teal);font-weight:600;}
        /* status pills: fixed min-width so a change of state never resizes the row */
        .xchip{display:inline-flex;align-items:center;justify-content:center;gap:6px;padding:4px 11px;border-radius:999px;font-size:12px;font-weight:700;border:1px solid;white-space:nowrap;box-sizing:border-box;}
        .xchip.state{min-width:104px;}
        .c-idle{color:var(--teal);background:var(--c20);border-color:var(--c21);} .c-live{color:var(--green);background:var(--c22);border-color:var(--c23);}
        .c-tier{color:var(--amber);background:var(--c24);border-color:var(--c25);cursor:pointer;} .c-off{color:var(--sub);background:var(--c26);border-color:var(--line);}
        .c-err{color:var(--pink);background:var(--c27);border-color:var(--c28);}
        .c-hold{color:var(--c29);background:var(--c30);border-color:var(--c31);cursor:pointer;} .c-skip{color:var(--c32);background:var(--c33);border-color:var(--c34);}
        /* conditions */
        .cnow{display:flex;gap:10px;align-items:center;flex-wrap:wrap;}
        .csec{margin-top:14px;} .sech{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:4px;}
        .sech .ent{font-size:12px;color:var(--sub);margin-top:2px;} .sech .ent b{color:var(--ink);font-weight:600;}
        .rule{display:grid;grid-template-columns:6px minmax(0,1fr) auto auto auto;gap:14px;align-items:center;padding:12px 14px;border:1px solid var(--line);border-radius:12px;background:var(--card2,var(--c35));margin-top:8px;}
        .rule .bar{align-self:stretch;min-height:40px;border-radius:3px;background:var(--c36);} .rule.active .bar{background:var(--k);} .rule.off{opacity:.5;}
        .rule .nm{font-weight:700;font-size:13.5px;} .rule .sent{font-size:12.5px;color:var(--sub);margin-top:3px;line-height:1.5;} .rule .sent b{color:var(--ink);font-weight:600;}
        .rule .live{font-size:12px;white-space:nowrap;text-align:right;min-width:110px;} .rule .live small{display:block;color:var(--faint);font-size:11px;margin-top:2px;}
        .xseg.mini button{padding:5px 10px;font-size:12px;min-height:28px;}
        .cadd{width:100%;border:1px dashed var(--c37);border-radius:12px;padding:14px;margin-top:8px;display:flex;align-items:center;gap:10px;color:var(--sub);font-size:13px;background:none;cursor:pointer;font-family:inherit;text-align:left;} .cadd b{color:var(--teal);}
        .future{font-size:12px;color:var(--faint);margin-top:8px;padding-left:2px;}
        .modal .lbl{display:block;font-size:12px;color:var(--sub);font-weight:600;margin:16px 0 6px;}
        .modal .ent{display:flex;align-items:center;gap:10px;border:1px solid var(--line);border-radius:10px;padding:9px 12px;background:var(--well,var(--c38));}
        .modal .t{font-size:10px;font-weight:700;padding:2px 7px;border-radius:999px;background:var(--c39);color:var(--sub);min-width:58px;text-align:center;}
        .sentence{display:flex;flex-wrap:wrap;align-items:center;gap:8px;font-size:13.5px;}
        .sentence .in{display:inline-flex;align-items:center;gap:4px;font-variant-numeric:tabular-nums;color:var(--sub);}
        .zchips{display:inline-flex;gap:6px;flex-wrap:wrap;} .zchips button{border:1px solid var(--line);border-radius:999px;padding:5px 11px;font-size:12px;color:var(--sub);background:none;cursor:pointer;font-family:inherit;}
        .zchips button.on{border-color:var(--c40);background:var(--c41);color:var(--teal);font-weight:600;}
        .cprev{margin-top:14px;border-radius:12px;padding:12px 14px;background:var(--c33);border:1px solid var(--c34);font-size:13px;} .cprev b{color:var(--c32);}
        .row2{display:grid;grid-template-columns:1fr 1fr;gap:16px;}
        .modal .search{width:100%;box-sizing:border-box;margin-top:14px;}
        .modal .cols{display:grid;grid-template-columns:minmax(0,1fr) 260px;gap:18px;margin-top:14px;}
        .modal .list{border:1px solid var(--line);border-radius:12px;overflow:auto;max-height:420px;}
        .modal .it{display:grid;grid-template-columns:auto minmax(0,1fr) auto;gap:10px;align-items:center;padding:10px 12px;border-top:1px solid var(--line);font-size:13px;cursor:pointer;}
        .modal .it:first-child{border-top:0;} .modal .it.on{background:var(--c41);box-shadow:inset 3px 0 0 var(--teal);}
        .modal .it .id{display:block;font-size:11px;color:var(--faint);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;} .modal .val{font-variant-numeric:tabular-nums;color:var(--sub);white-space:nowrap;}
        .modal .fit{padding-left:18px;margin:8px 0 0;} .modal .fit li{margin:6px 0;font-size:13px;}
        .xbtn{display:inline-flex;align-items:center;justify-content:center;gap:6px;border:1px solid var(--line);background:var(--c42);color:var(--ink);border-radius:10px;padding:9px 16px;font-size:13px;font-weight:600;white-space:nowrap;cursor:pointer;font-family:inherit;box-sizing:border-box;}
        .xbtn:disabled{opacity:.4;cursor:default;}
        .xbtn.run{border-color:var(--c40);color:var(--teal);background:var(--c41);} .xbtn.go{border-color:var(--c40);color:var(--c43);background:var(--teal);}
        .xbtn.stop{border-color:var(--c28);color:var(--pink);background:var(--c44);} .xbtn.ghost{background:none;} .xbtn.sm{padding:6px 11px;font-size:12px;}
        .xseg{display:inline-flex;border:1px solid var(--line);border-radius:10px;overflow:hidden;}
        .xseg button{background:none;border:0;padding:7px 14px;font-size:13px;color:var(--sub);cursor:pointer;font-family:inherit;}
        .xseg button.on{background:var(--c39);color:var(--ink);font-weight:600;}
        .num,.big,time{font-variant-numeric:tabular-nums;}
        .sub{color:var(--sub);font-size:12px;}
        .ph{display:flex;align-items:flex-end;justify-content:space-between;gap:16px;margin-bottom:16px;flex-wrap:wrap;}
        .ph h2{font-size:18px;margin:0;}
        .phact{display:flex;gap:8px;align-items:center;flex-wrap:wrap;}
        .sgrid{display:grid;grid-template-columns:240px 1fr;gap:22px;margin-top:18px;}
        .rgrid{display:grid;grid-template-columns:minmax(0,1.1fr) minmax(0,1fr);gap:14px;}
        .chead{display:flex;justify-content:space-between;align-items:baseline;gap:4px 12px;flex-wrap:wrap;}
        .ph .sub{color:var(--sub);font-size:13px;margin-top:3px;}
        .grid2{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px;} @media (max-width:860px){.grid2{grid-template-columns:minmax(0,1fr);}}
        .well{background:var(--well);border:1px solid var(--line);border-radius:12px;padding:12px;}
        .days{display:inline-flex;gap:3px;}
        .days i{width:17px;height:17px;border-radius:5px;font-size:9px;font-weight:800;font-style:normal;display:inline-flex;align-items:center;justify-content:center;color:var(--c45);border:1px solid var(--c46);box-sizing:border-box;}
        .days i.y{color:var(--c47);border-color:transparent;}
        .days i.y.mo{background:var(--mon);}.days i.y.tu{background:var(--tue);}.days i.y.we{background:var(--wed);}.days i.y.th{background:var(--thu);}.days i.y.fr{background:var(--fri);}.days i.y.sa{background:var(--sat);}.days i.y.su{background:var(--sun);}
        .tiles{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px;} @media (max-width:900px){.tiles{grid-template-columns:1fr;}}
        .tile{position:relative;background:var(--card);border:1px solid var(--line);border-radius:16px;padding:16px;display:flex;gap:18px;align-items:center;min-height:204px;box-sizing:border-box;cursor:pointer;}
        .tile:hover{border-color:var(--c48);} .tile.running{border-color:var(--c23);box-shadow:0 0 0 1px var(--c23) inset;}
        .tile > .days{position:absolute;top:14px;right:14px;}
        .tile .art{flex:none;width:170px;height:170px;}
        .tbody{flex:1;min-width:0;align-self:stretch;display:flex;flex-direction:column;justify-content:center;padding-top:10px;}
        .tbody .act{margin-top:auto;padding-top:12px;display:flex;gap:8px;}
        .zname{font-size:16px;font-weight:700;} .meta{font-size:12px;color:var(--sub);margin-top:3px;line-height:1.5;}
        .big{font-size:26px;font-weight:700;letter-spacing:-.5px;} .big small{font-size:13px;color:var(--sub);font-weight:500;}
        .passes{display:flex;gap:5px;margin-top:8px;} .passes i{width:22px;height:6px;border-radius:3px;background:var(--c49);}
        .passes i.done{background:var(--green);} .passes i.cur{background:linear-gradient(90deg,var(--green) var(--f),var(--c49) var(--f));}
        .xbar{height:8px;border-radius:999px;background:var(--well);border:1px solid var(--line);overflow:hidden;} .xbar i{display:block;height:100%;background:var(--green);}
        .modal{position:fixed;inset:0;background:#05080bcc;display:flex;align-items:center;justify-content:center;z-index:2000;padding:20px;}
        .sheet{width:min(780px,100%);max-height:calc(100vh - 40px);overflow:auto;background:var(--card);border:1px solid var(--line);border-radius:20px;padding:24px;box-shadow:0 30px 80px #000a;box-sizing:border-box;}
        .pc{flex:1;border:1px solid var(--line);border-radius:12px;padding:12px;text-align:center;cursor:pointer;background:none;color:var(--ink);font-family:inherit;}
        .pc.on{border-color:var(--c40);background:var(--c41);} .pc b{display:block;font-size:22px;} .pc span{font-size:12px;color:var(--sub);} .pc.on span{color:var(--teal);}
        .xkv{display:flex;justify-content:space-between;gap:12px;font-size:13px;padding:7px 0;border-top:1px solid var(--line2);} .xkv:first-child{border-top:0;} .xkv > span:first-child{color:var(--sub);white-space:nowrap;}
        .ok{color:var(--green);} .bad{color:var(--amber);}
        .tl{position:relative;height:30px;background:var(--c50);border:1px solid var(--line);border-radius:8px;margin-top:10px;}
        .tl.tall{height:70px;border-radius:10px;}
        .tl .win{position:absolute;top:0;bottom:0;background:var(--c51);border-left:1px dashed var(--c52);border-right:1px dashed var(--c52);}
        .tl .win span{position:absolute;top:4px;left:6px;font-size:11px;color:var(--c53);white-space:nowrap;}
        .tl .blk{position:absolute;top:6px;bottom:6px;background:var(--teal);border-radius:5px;}
        .tl .run{position:absolute;height:22px;bottom:10px;border-radius:5px;color:var(--c47);font-size:10px;font-weight:700;padding:4px 6px;overflow:hidden;white-space:nowrap;box-sizing:border-box;}
        .tl .now{position:absolute;top:-4px;bottom:-4px;width:2px;background:var(--ink);}
        .ax{position:relative;height:16px;font-size:11px;color:var(--faint);margin-top:4px;} .ax span{position:absolute;transform:translateX(-50%);white-space:nowrap;}
        .week{display:grid;grid-template-columns:repeat(7,minmax(0,1fr));gap:10px;margin-top:14px;}
        .day{border:1px solid var(--line);border-radius:12px;padding:10px;height:230px;display:flex;flex-direction:column;box-sizing:border-box;}
        .day.off{opacity:.45;} .day.today{border-color:var(--c40);box-shadow:0 0 0 1px var(--c40) inset;}
        .dname{font-size:12px;color:var(--sub);text-align:center;} .dnum{font-size:18px;font-weight:700;text-align:center;margin:2px 0 8px;}
        .day:not(.off) .dnum{color:var(--dc);}
        .stack{flex:1;display:flex;flex-direction:column;justify-content:flex-end;gap:4px;min-height:0;overflow:hidden;} .off .stack{justify-content:center;}
        .zbar{border-radius:5px;background:var(--dc);color:var(--c43);font-size:10px;font-weight:700;padding:2px 5px;white-space:nowrap;overflow:hidden;flex:none;}
        .dpill{font-size:11px;color:var(--sub);text-align:center;margin-top:6px;} .noh{color:var(--sub);font-size:11px;text-align:center;}
        .zl{display:grid;grid-template-columns:minmax(0,1fr) 110px 110px 100px;gap:10px;align-items:center;font-size:13px;padding:9px 0;border-top:1px solid var(--line2);}
        .zl.h{color:var(--sub);font-size:11px;font-weight:600;border-top:0;}
        .step{display:inline-flex;align-items:center;border:1px solid var(--line);border-radius:8px;overflow:hidden;}
        .step button{background:none;border:0;color:var(--sub);padding:4px 9px;cursor:pointer;font-size:14px;} .step span{padding:4px 8px;min-width:18px;text-align:center;font-variant-numeric:tabular-nums;}
        .opt{display:flex;align-items:center;justify-content:space-between;gap:14px;padding:12px 0;border-top:1px solid var(--line2);flex-wrap:wrap;}
        .opt:first-of-type{border-top:0;} .opt b{font-size:13px;display:block;} .opt .sub{font-size:12px;margin-top:2px;}
        .tier{border:1px solid var(--line);border-radius:14px;padding:14px;display:flex;align-items:center;gap:14px;margin-top:10px;background:var(--card2);cursor:pointer;}
        .tier:hover{border-color:var(--c48);} .tier.on{border-color:var(--tc,var(--c54));box-shadow:0 0 0 1px var(--tc,var(--c54)) inset;background:var(--c55);}
        .tier .sw{width:10px;align-self:stretch;border-radius:5px;background:var(--tc,var(--c56));flex:none;}
        .tname{font-weight:700;font-size:14px;} .trule{font-size:12px;color:var(--sub);margin:2px 0 8px;}
        .clock{position:relative;height:8px;border-radius:4px;background:var(--c49);width:150px;} .clock b{position:absolute;top:0;bottom:0;background:var(--teal);border-radius:4px;}
        .cax{display:flex;justify-content:space-between;width:150px;font-size:10.5px;color:var(--faint);margin-top:3px;}
        .wk{display:grid;grid-template-columns:repeat(7,1fr);gap:8px;margin-top:12px;height:140px;} .wk > div{display:flex;flex-direction:column;}
        .wk .col{flex:1;display:flex;flex-direction:column;justify-content:flex-end;gap:3px;} .wk .seg2{border-radius:4px;background:var(--dc);}
        .wk .lb{font-size:11px;color:var(--sub);text-align:center;margin-top:4px;} .wk [style*="--dc"] .lb{color:var(--dc);font-weight:700;}
        .wlist{display:flex;flex-direction:column;gap:6px;} .wrow{display:flex;gap:6px;align-items:center;}
        .wrow input[type=time]{width:120px;}
        .profgrid{display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:14px;}
        .prof{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:14px;} .prof.on{border-color:var(--c40);box-shadow:0 0 0 1px var(--c40) inset;}
        .thumbs{display:grid;grid-template-columns:repeat(4,1fr);gap:6px;margin:12px 0;} .thumbs > div{background:var(--well);border-radius:8px;aspect-ratio:1;display:flex;align-items:center;justify-content:center;font-size:10px;color:var(--faint);}
        .thumbs svg{width:100%;height:100%;}
        .grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(230px,1fr));gap:12px;}
        .card{background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:14px;}
        .card h3{margin:0 0 4px;font-size:14px;} .card .sub{color:var(--sub);font-size:12px;}
        .card.click{cursor:pointer;} .card.click:hover{border-color:var(--c48);}
        .zrow{display:flex;align-items:center;gap:10px;} .dot{width:9px;height:9px;border-radius:50%;background:var(--c56);flex:none;} .dot.on{background:var(--green);}
        .kv{display:flex;justify-content:space-between;font-size:13px;padding:3px 0;gap:10px;} .kv span:last-child{color:var(--sub);text-align:right;}
        .tag{display:inline-block;font-size:11px;padding:1px 7px;border-radius:999px;border:1px solid var(--line);color:var(--sub);margin:4px 4px 0 0;}
        .tag.on{color:var(--amber);border-color:var(--c25);}
        .revs{display:flex;gap:3px;margin-top:6px;} .revs b{font-size:10px;color:var(--sub);width:16px;text-align:center;}
        .revbar{height:18px;border-radius:3px;background:var(--c57);display:flex;align-items:flex-end;} .revbar i{display:block;width:100%;background:var(--teal);border-radius:3px;}
        table{width:100%;border-collapse:collapse;font-size:13px;} th,td{text-align:left;padding:8px 10px;border-bottom:1px solid var(--line);} th{color:var(--sub);font-weight:600;}
        .muted{color:var(--sub);} .note{color:var(--sub);font-size:12px;margin-top:10px;} .err{background:var(--c27);border:1px solid var(--c58);color:var(--c59);padding:10px 12px;border-radius:10px;font-size:13px;}
        .warn{background:var(--c24);border:1px solid var(--c25);color:var(--c60);padding:8px 12px;border-radius:10px;font-size:13px;margin-bottom:10px;}
        .tools{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-bottom:8px;}
        .tools.sub{padding:8px 10px;background:var(--c61);border:1px solid var(--line);border-radius:10px;}
        button.b,.tools button{background:var(--c62);border:1px solid var(--line);color:var(--ink);padding:6px 11px;border-radius:8px;font-size:13px;cursor:pointer;}
        .tools button.on{background:var(--c63);border-color:var(--teal);color:var(--teal);} .tools button.prim:not(:disabled){background:var(--c64);border-color:var(--c65);color:var(--c66);font-weight:600;}
        .tools button:disabled{opacity:.45;cursor:default;}
        .seg{display:inline-flex;border:1px solid var(--line);border-radius:9px;overflow:hidden;}
        .seg button{border:0 !important;border-radius:0 !important;border-right:1px solid var(--line) !important;}
        .seg button:last-child{border-right:0 !important;}
        .tools .spacer{flex:1;} select,input{background:var(--c62);border:1px solid var(--line);color:var(--ink);padding:6px 8px;border-radius:8px;font-size:13px;}
        .lbl{color:var(--sub);font-size:12px;}
        .save{background:var(--c67) !important;border-color:var(--c23) !important;color:var(--teal) !important;}
        .save.bad{background:var(--c27) !important;border-color:var(--c28) !important;color:var(--pink) !important;}
        .layers{display:flex;flex-wrap:wrap;gap:8px 18px;align-items:center;margin:0 0 8px;font-size:12px;color:var(--sub);}
        .layers .grp{display:inline-flex;flex-wrap:nowrap;gap:6px;align-items:center;}
        .ws-ctl a{display:flex !important;align-items:center;justify-content:center;color:var(--c68);}
        .ws-ctl a.on{background:var(--c69);color:var(--c70);}
        .ws-mnote{position:absolute;top:10px;left:50%;transform:translateX(-50%);z-index:800;background:#0E1318e6;color:var(--ink);border:1px solid var(--line);border-radius:999px;padding:5px 12px;font-size:12px;pointer-events:none;white-space:nowrap;}
        .ws-mtip{background:var(--c1);color:#fff;border:1px solid var(--c71);font:600 12px Inter,Roboto,sans-serif;box-shadow:none;}
        .ws-mtip span{font-weight:400;color:var(--sub);} .ws-mtip::before{display:none;}
        .afrep{background:var(--c61);border:1px solid var(--line);border-radius:10px;padding:10px 12px;margin:0 0 8px;font-size:13px;display:flex;gap:12px;align-items:center;}
        .afrep .st{display:flex;flex-wrap:wrap;gap:6px 16px;align-items:center;flex:1;min-width:0;} .afrep .act{display:flex;gap:6px;flex:none;}
        .tgrid{display:grid;grid-template-columns:max-content 84px max-content;gap:8px 10px;align-items:center;margin:10px 0;font-size:13px;} .tout{font-size:13px;} .tgrid .chk{margin:0;} .tgrid input[type=number]{width:100%;box-sizing:border-box;}
        .afrep b{color:var(--ink);} .afrep .sw{display:inline-block;width:10px;height:10px;border-radius:3px;margin-right:6px;vertical-align:-1px;} .afrep .m{color:var(--sub);} .afrep .bad{color:var(--c60);}
        .chip{font-size:12px;padding:4px 10px;border-radius:999px;border:1px solid var(--line);background:var(--c61);color:var(--sub);cursor:pointer;}
        .chip.on{color:var(--ink);border-color:var(--c48);background:var(--c72);}
        .hint{color:var(--sub);font-size:12px;margin:6px 0;}
        .status{display:flex;flex-wrap:wrap;gap:18px;font-size:13px;margin:0 0 10px;color:var(--sub);} .status b{color:var(--ink);font-weight:600;}
        #lmap{width:100%;height:clamp(460px, calc(100vh - 300px), 1600px);border:1px solid var(--line);border-radius:12px;background:var(--c73);box-sizing:border-box;}
        .hd{width:22px;height:22px;border-radius:50%;background:var(--amber);color:var(--c74);font:700 12px Inter,sans-serif;display:flex;align-items:center;justify-content:center;border:2px solid var(--c74);box-shadow:0 0 0 1px #0007;}
        .hd.sel{border-color:var(--teal);box-shadow:0 0 0 2px var(--teal);}
        /* Our tiles overlap by 1px (see _makeTiles), so they must blend normally: Leaflet's
           default "plus-lighter" adds overlapping pixels together and draws bright lines. */
        .leaflet-container .leaflet-imagery-pane img.leaflet-tile,.leaflet-container .leaflet-imagery2-pane img.leaflet-tile{mix-blend-mode:normal;}
        .tilenote{position:absolute;left:50%;top:12px;transform:translateX(-50%);z-index:1000;max-width:min(520px,80%);background:var(--c27);color:var(--c75);border:1px solid var(--c28);border-radius:10px;padding:8px 6px 8px 12px;font-size:13px;line-height:1.4;display:flex;gap:6px;align-items:flex-start;}
        .tilenote button{flex:none;background:none;border:0;color:var(--c75);font-size:20px;line-height:1;min-width:32px;min-height:32px;cursor:pointer;border-radius:8px;} .tilenote button:hover{background:var(--c76);}
        [hidden]{display:none !important;}
        .layers .ltog{display:none;}
        .ys-head .refr{margin-left:auto;font-size:12.5px;padding:5px 10px;}
        .viewonly{margin:-8px 0 16px;padding:9px 14px;border:1px solid var(--line);border-radius:10px;background:var(--card2);color:var(--sub);font-size:13px;} .viewonly[hidden]{display:none;}
        .ws-cross{display:none;position:absolute;left:50%;top:50%;width:28px;height:28px;margin:-14px 0 0 -14px;z-index:650;pointer-events:none;
          background:linear-gradient(#fff,#fff) center/2px 100% no-repeat,linear-gradient(#fff,#fff) center/100% 2px no-repeat;filter:drop-shadow(0 0 2px #000);}
        .leaflet-container:focus-visible .ws-cross{display:block;}
        [role=dialog]:focus{outline:none;}
        .tbhelp{background:var(--c77);border:1px solid var(--line);border-radius:10px;padding:10px 14px;margin:4px 0 8px;font-size:13px;line-height:1.5;color:var(--sub);}
        .tbhelp dl{margin:0;display:grid;gap:4px;} .tbhelp dt{display:inline;font-weight:700;color:var(--ink);} .tbhelp dt::after{content:": ";} .tbhelp dd{display:inline;margin:0;}
        .card.start{margin-bottom:14px;border-color:var(--c78);} .card.start ol{margin:8px 0 6px;padding-left:20px;line-height:1.7;font-size:14px;} .card.start .xbtn{margin-top:10px;}
        .savebar{position:sticky;bottom:12px;z-index:5;display:flex;justify-content:space-between;align-items:center;gap:12px;margin-top:14px;background:var(--c79);border:1px solid var(--c78);border-radius:12px;padding:10px 14px;font-size:14px;color:var(--c80);box-shadow:0 6px 18px rgba(0,0,0,.35);} .savebar[hidden]{display:none;}
        .hd.loc{box-shadow:0 0 0 3px var(--c73),0 0 0 5px var(--c7);}
        .srcrow{display:flex;align-items:center;gap:10px;padding:7px 0;border-top:1px solid var(--line2);font-size:13px;} .srcrow:first-child{border-top:0;}
        .alignbox{position:absolute;right:12px;top:12px;z-index:1000;width:236px;background:var(--card);border:1px solid var(--line);border-radius:14px;padding:12px;font-size:13px;box-shadow:0 8px 24px #0008;}
        .apad{display:grid;grid-template-columns:repeat(3,40px);gap:4px;justify-content:center;align-items:center;}
        .apad button{height:34px;border-radius:8px;border:1px solid var(--line);background:var(--card2);color:var(--ink);cursor:pointer;font-size:14px;}
        .aligning{cursor:move !important;} .aligning .leaflet-interactive{pointer-events:none;}
        .refpt{width:20px;height:20px;border-radius:5px;background:var(--c7);color:var(--c73);font:700 11px Inter,sans-serif;display:flex;align-items:center;justify-content:center;border:2px solid var(--c73);box-shadow:0 0 0 1px #0007;}
        .refpt.sm{display:inline-flex;width:22px;height:22px;flex:none;}
        .lgrid{display:grid;grid-template-columns:minmax(0,1fr) 340px;gap:22px;margin-top:16px;}
        .lrow{display:flex;align-items:center;gap:8px;margin:7px 0;} .lrow input{flex:1;min-width:0;}
        .lsvg{width:100%;height:auto;background:var(--c38);border:1px solid var(--line);border-radius:12px;}
        .lsteps{font-size:13px;line-height:1.5;color:var(--sub);margin:12px 0;} .lsteps ol{margin:6px 0 0;padding-left:20px;} .lsteps li{margin:4px 0;} .lsteps b{color:var(--ink);}
        .lres{margin-top:10px;font-size:13.5px;}
        .hd.un{background:var(--c81);color:var(--c7);} .hd.run{background:var(--green);}
        .vtx{width:12px;height:12px;border-radius:50%;background:var(--c73);border:2px solid var(--teal);}
        .rhandle{width:20px;height:20px;border-radius:50%;background:var(--c10);color:var(--c73);font:700 13px Inter,sans-serif;display:flex;align-items:center;justify-content:center;border:2px solid var(--c73);cursor:grab;box-shadow:0 0 0 1px #0007;}
        .ohandle{width:14px;height:14px;border-radius:50%;background:var(--amber);border:2px solid var(--c74);}
        .ovtx{width:11px;height:11px;border-radius:2px;background:var(--c73);border:2px solid var(--c82);}
        .bvtx{width:11px;height:11px;border-radius:50%;background:var(--c73);border:2px solid var(--blue);}
        .leaflet-container{background:var(--c73);font-family:inherit;}
        .zinfo{margin-top:10px;}
        .yard{display:grid;grid-template-columns:minmax(0,1fr) 300px;gap:14px;align-items:start;}
        .yard #lmap, .yard .ystat{height:clamp(420px, calc(100vh - 250px), 1600px);}
        .ystat{box-sizing:border-box;overflow:auto;padding:14px;}
        @media (max-width:860px){.yard{grid-template-columns:1fr;} .yard .ystat{height:auto;}}
        .ys-head{display:flex;align-items:center;gap:8px;margin-bottom:10px;} .ys-head h3{margin:0;font-size:16px;}
        .actz{background:var(--c61);border:1px solid var(--line);border-radius:10px;padding:10px;margin-bottom:12px;}
        .actz .nm{font-size:14px;font-weight:600;margin-bottom:6px;}
        .actz svg{display:block;width:100%;height:auto;}
        .actz .pct{display:flex;align-items:baseline;gap:8px;margin-top:6px;} .actz .pct b{font-size:24px;}
        .actz .bar{height:5px;border-radius:3px;background:var(--c57);margin:6px 0 4px;overflow:hidden;} .actz .bar i{display:block;height:100%;width:0;background:var(--green);}
        .zline.cur{background:var(--c83);}
        .demobar{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin:8px 0 0;}
        .demobar input[type=range]{accent-color:var(--teal);}
        .zline{display:flex;align-items:center;gap:8px;font-size:13px;padding:4px 2px;cursor:pointer;border-radius:6px;} .zline:hover{background:var(--c57);} .zline span:last-child{margin-left:auto;}
        .zpage{display:grid;grid-template-columns:minmax(260px,360px) 1fr;gap:14px;} @media (max-width:760px){.zpage{grid-template-columns:1fr;}}
        .back{background:none;border:0;color:var(--teal);cursor:pointer;font-size:14px;padding:6px 2px;min-height:32px;display:inline-flex;align-items:center;margin-bottom:6px;font-family:inherit;}
        .field{display:flex;flex-direction:column;gap:4px;margin:10px 0;} .field input[type=text],.field input:not([type]){width:100%;max-width:520px;}
        .chk{display:flex;align-items:center;gap:8px;font-size:13px;margin:10px 0;}
        /* Phones: one column everywhere, nothing wider than the screen. */
        @media (max-width:640px){
          .layers .ltog{display:inline-flex;} .layers:not(.open) .grp{display:none;}
          .tilenote{left:56px;right:8px;transform:none;max-width:none;font-size:12px;}
          .wrap{padding:12px 12px 48px;}
          header{flex-wrap:wrap;height:auto;row-gap:8px;column-gap:8px;}
          header h1{flex:1 1 auto;} #stopall{order:1;}
          header .brk{display:block;order:2;flex-basis:100%;height:0;}
          header #heldchip,header #tierchip,header #state{order:3;}
          header .sp{display:none;}
          nav.more{-webkit-mask-image:linear-gradient(90deg,#000 85%,transparent);mask-image:linear-gradient(90deg,#000 85%,transparent);}
          .xchip.state{min-width:0;}
          nav button{padding:10px 10px;font-size:13.5px;}
          input:not([type=checkbox]):not([type=radio]):not([type=range]),select{max-width:100%;box-sizing:border-box;}
          .phact select{flex:1 1 100%;}
          .sgrid,.rgrid,.row2,.modal .cols,.lgrid{grid-template-columns:1fr;}
          .sgrid > div:first-child svg{max-width:200px;height:auto;}
          .modal{padding:8px;align-items:flex-start;}
          .sheet .mfoot{position:sticky;bottom:-16px;z-index:2;background:var(--card);margin-bottom:-16px;padding:10px 0 16px;border-top:1px solid var(--line);}
          .modal .list{max-height:38vh;}
          .sheet{padding:16px;border-radius:16px;max-height:calc(100vh - 16px);}
          .tile{padding:40px 14px 14px;gap:12px;min-height:0;}
          .tile .art{width:120px;height:120px;} .tile .art svg{width:120px;height:120px;}
          .tbody{padding-top:0;}
          .tile > .days{left:14px;right:auto;}
          .week{gap:4px;} .day{padding:6px 2px;height:170px;border-radius:9px;}
          .dnum{font-size:15px;margin-bottom:4px;} .dname{font-size:11px;}
          .zbar{font-size:0;padding:0;min-height:6px;} .noh{display:none;} .dpill{font-size:11px;line-height:1.25;}
          .zl{grid-template-columns:108px 104px minmax(0,1fr);row-gap:6px;}
          .zl > :first-child{grid-column:1 / -1;font-weight:600;}
          .zl.h{display:none;}
          .tier{flex-wrap:wrap;gap:10px;padding:12px;} .tier .tclock{display:none;}
          .rule{grid-template-columns:6px minmax(0,1fr) auto auto;gap:8px 10px;padding:10px 12px;}
          .rule .bar{grid-row:1 / span 2;}
          .rule > div:nth-child(2){grid-column:2 / -1;}
          .rule .live{grid-column:2;grid-row:2;text-align:left;min-width:0;white-space:normal;}
          .cnow > .sub{text-align:left !important;flex-basis:100%;}
          .sech{flex-wrap:wrap;}
          .layers .grp{flex-wrap:wrap;}
        }
        /* the smallest phones (320-380px wide) */
        @media (max-width:380px){
          .wrap{padding:10px 8px 40px;}
          .card{padding-left:12px;padding-right:12px;}
          .zl{grid-template-columns:minmax(0,1fr) minmax(0,1fr);}
          .phact select,#rtpl{min-width:0;width:100%;} .wrow input[type=time]{width:auto;flex:1 1 0;min-width:0;}
          .week{gap:2px;} .day{padding:6px 1px;} .dpill{font-size:10px;overflow-wrap:anywhere;hyphens:auto;}
        }
      </style>
      <div class="wrap">
        <header><button id="hamenu" class="hamenu" aria-label="Open the Home Assistant menu" title="Home Assistant menu"><svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true"><path fill="currentColor" d="M3 6h18v2H3zm0 5h18v2H3zm0 5h18v2H3z"/></svg></button><h1>Watershed</h1><span class="sp"></span><span class="brk"></span><span id="heldchip"></span><span id="tierchip"></span>
          <span class="xchip state c-off" id="state">…</span>
          <button class="xbtn stop sm" id="stopall" disabled>■ Stop all</button></header>
        <div class="navwrap"><button class="navarr l" id="navl" tabindex="-1" aria-label="Scroll to earlier pages">\u2039</button><nav id="nav" aria-label="Watershed pages"></nav><button class="navarr r" id="navr" tabindex="-1" aria-label="Scroll to more pages">\u203a</button></div>
        <div class="viewonly" id="viewonly" hidden>View only: this Home Assistant user can see everything here but can't make changes. An administrator can allow it under Settings \u2192 Devices & services \u2192 Watershed \u2192 Configure.</div>
        <div id="body"></div>
      </div>`;
    this._renderNav();
    this.shadowRoot.getElementById("nav").addEventListener("click", (e) => {
      const b = e.target.closest("button[data-t]"); if (!b) return;
      this._goTab(b.dataset.t);
    });
    this.shadowRoot.getElementById("stopall").addEventListener("click", () => this._stopAll());
    this.shadowRoot.getElementById("hamenu").addEventListener("click", () => this.dispatchEvent(new Event("hass-toggle-menu", { bubbles: true, composed: true })));
    this.shadowRoot.getElementById("tierchip").addEventListener("click", () => this._goTab("restrictions"));
    this.shadowRoot.getElementById("heldchip").addEventListener("click", () => this._goTab("conditions"));
  }
  _goTab(t) {
    if (t === this._tab) return;
    if (this._tab === "settings" && this._setDirty && !confirm("You have unsaved settings. Leave without saving them?")) return;
    if (this._tab === "settings") this._setDirty = false;
    if (this._tab === "editor" && this._dirty && !confirm("You have unsaved map changes. Leave the editor anyway? (They stay until you reload; Save keeps them.)")) return;
    if ((this._tab === "yard" || this._tab === "editor") && this._lmap) { this._stopAnim(); this._finishShape(true); this._lmap.remove(); this._lmap = null; }
    this._tab = t; if (t !== "zones") this._zonePage = null;
    this._renderNav(); this._renderBody();
  }
  _renderNav() {
    const nav = this.shadowRoot.getElementById("nav"); if (!nav) return;
    // Profiles live under Map editor, the controller's own schedules under Settings.
    const tabs = [["yard", "Yard"], ["zones", "Zones"], ["plan", "Plan"], ["restrictions", "Restrictions"], ["conditions", "Conditions"], ["editor", "Map editor"], ["settings", "Settings"]]
      .filter(([k]) => k !== "editor" || this._canEdit());
    if (this._tab === "editor" && !this._canEdit()) this._tab = "yard";
    const vo = this.shadowRoot.getElementById("viewonly"); if (vo) vo.hidden = this._canEdit();
    if (this._tab === "schedule" || this._tab === "profiles") this._tab = this._tab === "profiles" ? "editor" : "settings";
    const keep = nav.scrollLeft;
    nav.innerHTML = tabs.map(([k, l]) => `<button data-t="${k}" class="${this._tab === k ? "on" : ""}" ${this._tab === k ? 'aria-current="page"' : ""}>${l}</button>`).join("");
    nav.scrollLeft = keep;
    // On a phone the tabs scroll sideways: keep the open one in view, and fade the
    // edge only while there are more tabs off to the right.
    const on = nav.querySelector(".on");
    if (on && (on.offsetLeft < nav.scrollLeft || on.offsetLeft + on.offsetWidth > nav.scrollLeft + nav.clientWidth)) nav.scrollLeft = on.offsetLeft - 8;
    const wrap = nav.parentElement;
    const edge = () => { const more = nav.scrollLeft + nav.clientWidth < nav.scrollWidth - 4, less = nav.scrollLeft > 4;
      nav.classList.toggle("more", more); wrap.classList.toggle("more", more); wrap.classList.toggle("less", less); };
    if (!nav._edge) {
      nav._edge = true; nav.addEventListener("scroll", edge, { passive: true }); window.addEventListener("resize", edge, { passive: true });
      const by = (d) => nav.scrollBy({ left: d * Math.max(120, nav.clientWidth * 0.6), behavior: "smooth" });
      this.shadowRoot.getElementById("navl").addEventListener("click", () => by(-1));
      this.shadowRoot.getElementById("navr").addEventListener("click", () => by(1));
    }
    edge();
  }

  _updateHeader() {
    const st = this.shadowRoot.getElementById("state"); if (!st) return;
    const d = this._data;
    const stop = this.shadowRoot.getElementById("stopall"), tc = this.shadowRoot.getElementById("tierchip");
    if (this._error) { st.textContent = "Offline"; st.className = "xchip state c-err"; return; }
    if (!d) return;
    const run = !!(d.running || d.active_run);
    st.textContent = run ? "● Watering" : (d.idle ? "Idle" : "Busy"); st.className = "xchip state " + (run ? "c-live" : "c-idle");
    if (stop) stop.disabled = !(run && this._control().enabled);
    const r = d.restrictions || {};
    if (tc) tc.innerHTML = r.name ? `<span class="xchip c-tier" title="Restrictions">${this._esc(r.name)}${r.in_season ? "" : " · off season"}</span>` : "";
    const hc = this.shadowRoot.getElementById("heldchip"), ce = d.conditions || {};
    if (hc) hc.innerHTML = (ce.hold_all || []).length ? `<span class="xchip c-hold" title="Conditions">Held · ${this._esc(ce.hold_all.join(", "))}</span>`
      : (ce.skip_all || []).length ? `<span class="xchip c-skip" style="cursor:pointer" title="Conditions">Skipping today · ${this._esc(ce.skip_all.join(", "))}</span>` : "";
  }

  _renderBody() {
    const body = this.shadowRoot.getElementById("body"); if (!body) return;
    if (this._tab !== "yard") this._tickLive(false);
    if (this._tab !== "zones") this._zonesTimer(false);
    this._updateHeader();
    if (this._tab === "yard") { this._edit = false; return this._renderMap(body); }
    if (this._tab === "editor") {
      this._edit = true;
      if (this._tbHelp === undefined) { let seen = false; try { seen = localStorage.getItem("watershed_editor_help") === "1"; localStorage.setItem("watershed_editor_help", "1"); } catch (e) { /* storage off */ } this._tbHelp = !seen; }
      return this._renderMap(body);
    }
    if (this._error && this._tab === "zones" && !this._data) { body.innerHTML = `<div class="err">${this._esc(this._error)}</div>`; return; }
    if (this._tab === "zones") { this._loadPlanData(); body.innerHTML = this._zonePage != null ? this._zoneDetail(this._zonePage) : this._zonesList(); this._wireZones(); this._zonesLive(false); }
    else if (this._tab === "plan") { this._loadPlanData(); body.innerHTML = this._planPage(); this._wirePlan(); }
    else if (this._tab === "restrictions") { body.innerHTML = this._restrictionsPage(); this._wireRestrictions(); }
    else if (this._tab === "conditions") { body.innerHTML = this._conditionsPage(); this._wireConditions(); }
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
  // Longest stored throw for a zone. No Irrigreen head throws past ~35 ft (80 PSI), so
  // anything beyond that means the controller's distance units are being read wrong;
  // past this head's own throw (Settings, or its Reach) is worth a look too.
  _throwNote(s) {
    if (!s || !s.points || s.points.length < 3) return "";
    const far = Math.max(...s.points.map((q) => q.dist_ft));
    const r = this._reachForZone(s.zone), max = r.ft;
    if (far > 35.5) return `<div class="warn" style="margin:8px 0 0">The longest throw here is ${far.toFixed(1)} ft \u2014 more than any Irrigreen head can reach (35 ft at 80 PSI), so Watershed may be reading the controller's distance units wrong.</div>`;
    if (far > max + 0.5) return `<div class="warn" style="margin:8px 0 0">The longest throw here is ${far.toFixed(1)} ft, past ${r.from === "set" ? "the " + max.toFixed(1) + " ft Reach set for this head" : "this system's " + max.toFixed(1) + " ft maximum throw"}. If that's right, raise ${r.from === "set" ? "its Reach in the map editor" : "the maximum throw in Settings"}.</div>`;
    return "";
  }
  _shapeSvg(s, size) {
    // the controller's outline in head-relative feet; head at centre, max-throw ring.
    // The view grows if a stored point lies past the ring, so an out-of-spec throw shows.
    const far = s && s.points && s.points.length ? Math.max(...s.points.map((q) => q.dist_ft)) : 0;
    const max = this._reachForZone(s && s.zone).ft, R = Math.max(max, far) + 1, k = (size / 2 - 4) / R, c = size / 2;
    const ring = `<circle cx="${c}" cy="${c}" r="${max * k}" fill="none" stroke="#5a4520" stroke-dasharray="3 4"/>`;
    if (!s || !s.points || s.points.length < 3) return `<svg viewBox="0 0 ${size} ${size}" width="${size}" height="${size}">${ring}<circle cx="${c}" cy="${c}" r="4" fill="#E0A33C"/>${size >= 150 ? `<text x="${c}" y="${c + 22}" fill="#8CA0AD" font-size="11" text-anchor="middle">no shape from controller yet</text>` : ""}</svg>`;
    const sd = this._sysDir(), pts = s.points.map((q) => { const a = q.angle_deg * Math.PI / 180; return `${(c + sd * Math.sin(a) * q.dist_ft * k).toFixed(1)},${(c - Math.cos(a) * q.dist_ft * k).toFixed(1)}`; }).join(" ");
    return `<svg viewBox="0 0 ${size} ${size}" width="${size}" height="${size}">${ring}<polygon points="${pts}" fill="#35D0A522" stroke="#35D0A5" stroke-width="1.5"/><line x1="${c}" y1="${c}" x2="${c}" y2="${c - max * k}" stroke="#E0A33C" stroke-width="1" stroke-dasharray="2 3"/><circle cx="${c}" cy="${c}" r="4" fill="#E0A33C"/></svg>`;
  }
  /* ---------- zones: tiles that print their shape; updated in place ---------- */
  _pfShape(n) { const s = ((this._data || {}).zone_shapes || {})[String(n)]; return s ? PF.fromPolar(s.points, this._sysDir()) : null; }
  _passSecs(n) {
    const pz = ((this._sched || {}).zones || {})[String(n)];
    if (pz && pz.pass_seconds > 0) return pz.pass_seconds;
    const z = ((((this._data || {}).run_log || {}).zones) || {})[String(n)], zz = ((this._data || {}).zones || []).find((x) => x.zone === n);
    const revs = Math.max(0, ...((zz && zz.schedule_revs) || [0]));
    if (z && z.typical_secs && revs) return z.typical_secs / revs;
    return 300;
  }
  _weekDays(n) {
    const on = new Set(); for (const [i, d] of ((this._week || {}).days || []).entries()) if (d.runs.some((r) => r.zone === n)) on.add(i);
    return on;
  }
  _nextRun(n) {
    const now = Date.now();
    for (const d of ((this._week || {}).days || [])) for (const r of d.runs) if (r.zone === n && Date.parse(r.start) + r.seconds * 1000 > now) return r;
    return null;
  }
  _clock(ms) { return new Date(ms).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }); }
  _whenText(iso) {
    const t = new Date(iso), today = new Date(); const same = t.toDateString() === today.toDateString();
    return (same ? "today " : t.toLocaleDateString(undefined, { weekday: "short" }) + " ") + this._clock(t.getTime());
  }
  _mmss(sec) { sec = Math.max(0, Math.round(sec)); return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`; }
  // How far along zone n is: exact for runs Watershed started, estimated for the controller's own.
  _runState(n) {
    const d = this._data || {}, ar = d.active_run;
    if (ar && ar.zone === n) {
      const el = Date.now() / 1000 - ar.started, t = Math.min(0.999, Math.max(0.001, el / ar.seconds));
      return { t, passes: Math.max(1, ar.passes || Math.round(ar.seconds / this._passSecs(n)) || 1), left: ar.seconds - el, finish: (ar.started + ar.seconds) * 1000, exact: true };
    }
    const zz = (d.zones || []).find((x) => x.zone === n);
    if (!zz || !zz.is_running) return null;
    const e = this._runEstimate(n), revs = Math.max(1, ...((zz.schedule_revs) || [1]));
    return { t: e.pct == null ? 0.02 : Math.max(0.001, e.pct), passes: revs, left: e.tot ? e.tot - e.el : null, finish: e.tot ? Date.now() + (e.tot - e.el) * 1000 : null, exact: false };
  }
  _zonesList() {
    const d = this._data; if (!d) return `<div class="tiles">${[1, 2].map(() => `<div class="tile" style="cursor:default"></div>`).join("")}</div>`;
    const c = this._control();
    const note = !c.enabled ? `<span class="xchip c-off">Control off · turn it on in the integration's options</span>` : c.dry_run ? `<span class="xchip c-tier" style="cursor:default">Dry run · commands are logged, not sent</span>` : "";
    const r = d.restrictions || {};
    const rnote = r.in_force ? (r.today_allowed ? `${this._esc(r.name)} allows watering today` : `${this._esc(r.name)}: no watering today`) : "";
    return `<div class="ph"><div><h2>Zones</h2><div class="sub">Each head prints its zone shape, pass by pass. Squares show the days it waters this week.</div></div>
        <div class="row" style="display:flex;gap:6px 10px;align-items:center;flex-wrap:wrap"><span class="sub" style="color:var(--sub);font-size:13px">${rnote}</span>${note}</div></div>
      <div class="tiles">${d.zones.map((z) => `<div class="tile" data-zone="${z.zone}" id="tile${z.zone}"></div>`).join("")}</div>${this._ctlMsgHtml()}`;
  }
  _ctlMsgHtml() { return `<div id="ctlmsg">${this._ctlMsg ? `<div class="${this._ctlMsg.ok ? "note" : "warn"}" style="margin-top:12px">${this._esc(this._ctlMsg.text)}</div>` : ""}</div>`; }
  _condFor(n) {
    const c = (this._data || {}).conditions || {};
    return { hold: [...(c.hold_all || []), ...((c.hold_zones || {})[String(n)] || [])], skip: [...(c.skip_all || []), ...((c.skip_zones || {})[String(n)] || [])] };
  }
  _condLine(n) {
    const c = this._condFor(n);
    return c.hold.length ? `<div class="meta" style="color:var(--held)">Held · ${this._esc(c.hold.join(", "))}</div>`
      : c.skip.length ? `<div class="meta" style="color:var(--skipc)">Skipped today · ${this._esc(c.skip.join(", "))}</div>` : "";
  }
  _tileState(n) {
    const rs = this._runState(n), m = this._zoneMeta(n), nx = this._nextRun(n);
    return { rs, m, nx, key: JSON.stringify([!!rs, m.name, m.z.status, nx && nx.start, [...this._weekDays(n)], this._control().enabled, this._sheet ? 1 : 0, this._condFor(n)]) };
  }
  _tileInner(n, st) {
    const { rs, m, nx } = st, sh = this._pfShape(n), ctl = this._control().enabled;
    const art = `<div class="art" data-art="${n}">${sh ? PF.svg(sh, rs ? rs.t : 0, rs ? rs.passes : 1, { id: "t" + n }) : `<svg viewBox="0 0 170 170" width="170" height="170"><rect width="170" height="170" rx="12" fill="#111920"/><text x="85" y="90" text-anchor="middle" font-size="11" fill="#5d6f7c">no shape yet</text></svg>`}</div>`;
    const days = DAYS(this._weekDays(n));
    if (rs) return `${days}${art}<div class="tbody"><div class="zname">${n} · ${this._esc(m.name)}</div>
        <div class="meta" style="color:var(--green);font-weight:600">Printing · pass <span class="num" data-pn="${n}"></span> of ${rs.passes}</div>
        <div class="big"><span data-left="${n}">—</span> <small>left</small></div><div class="passes" data-pb="${n}"></div>
        <div class="meta" data-fin="${n}"></div>
        <div class="act"><button class="xbtn stop" style="flex:1" data-stop="1" ${ctl ? "" : "disabled"}>■ Stop</button></div></div>`;
    const last = this._lastZoneRun(n);
    return `${days}${art}<div class="tbody"><div class="zname">${n} · ${this._esc(m.name)}</div>
        <div class="meta">${last ? "Idle · last ran " + last : "Idle"}${this._seedChip(n)}<br>Typical pass ${this._mmss(this._passSecs(n))}${sh && !PF.full(sh) ? ` · ${Math.round(sh.span[1] - sh.span[0])}° arc` : ""}</div>
        ${this._condLine(n) || (nx ? `<div class="meta" style="color:var(--blue)">Next ${this._whenText(nx.start)} (plan)</div>` : "")}
        <div class="act"><button class="xbtn run" style="flex:1" data-run="${n}" ${ctl ? "" : "disabled title=\"Turn on watering control in the integration's options\""}>▶ Run…</button></div></div>`;
  }
  _seedChip(n) {
    const p = ((this._data || {}).zone_prefs || {})[String(n)]; if (!p) return "";
    const seed = p.seed_until && p.seed_until * 1000 > Date.now();
    return (seed ? ` \u00b7 <span style="color:var(--amber)">seeding</span>` : "") + (p.double_coverage ? ` \u00b7 double coverage` : "");
  }
  _lastZoneRun(n) {
    const z = ((((this._data || {}).run_log || {}).zones) || {})[String(n)]; const r = z && z.recent && z.recent[0];
    if (!r) return ""; const t = new Date(r.start); return isNaN(t) ? "" : t.toLocaleDateString(undefined, { month: "short", day: "numeric" });
  }
  // Fill/patch every tile. full=false: only the moving parts (art, countdown, pass bars).
  _zonesLive(full) {
    const root = this.shadowRoot, d = this._data; if (!d || this._tab !== "zones") return;
    if (this._zonePage != null) { this._zoneDetailLive(); return; }
    if (!root.getElementById("tile" + ((d.zones[0] || {}).zone))) { if (d.zones.length) this._renderBody(); return; }
    this._tileKeys = this._tileKeys || {};
    let any = false;
    for (const z of d.zones) {
      const el = root.getElementById("tile" + z.zone); if (!el) continue;
      const st = this._tileState(z.zone);
      if (this._tileKeys[z.zone] !== st.key) { el.innerHTML = this._tileInner(z.zone, st); this._tileKeys[z.zone] = st.key; this._wireTile(el); }
      el.classList.toggle("running", !!st.rs);
      if (st.rs) { any = true; this._patchRun(el, z.zone, st.rs); }
    }
    this._zonesTimer(any);
  }
  _patchRun(el, n, rs) {
    const sh = this._pfShape(n), art = el.querySelector(`[data-art="${n}"]`);
    if (sh && art) art.innerHTML = PF.svg(sh, rs.t, rs.passes, { id: "t" + n });
    const done = Math.min(Math.floor(rs.t * rs.passes), rs.passes - 1), frac = rs.t * rs.passes - done;
    const set = (sel, v, html) => { const x = el.querySelector(sel); if (x) x[html ? "innerHTML" : "textContent"] = v; };
    set(`[data-pn="${n}"]`, done + 1);
    set(`[data-left="${n}"]`, rs.left != null ? this._mmss(rs.left) : "—");
    set(`[data-pb="${n}"]`, Array.from({ length: Math.min(rs.passes, 8) }, (_, i) => i < done ? '<i class="done"></i>' : i === done ? `<i class="cur" style="--f:${(frac * 100).toFixed(0)}%"></i>` : "<i></i>").join(""), true);
    set(`[data-fin="${n}"]`, rs.finish ? `Finishes ${this._clock(rs.finish)}${rs.exact ? "" : " (estimate)"}` : "Estimating…");
  }
  _zonesTimer(on) {
    if (on && !this._zTimer) this._zTimer = setInterval(() => this._zonesLive(false), 1000);
    if (!on && this._zTimer) { clearInterval(this._zTimer); this._zTimer = null; }
  }
  _wireTile(el) {
    el.querySelectorAll("[data-run]").forEach((b) => b.addEventListener("click", (ev) => { ev.stopPropagation(); this._openRunSheet(+b.dataset.run); }));
    el.querySelectorAll("[data-stop]").forEach((b) => b.addEventListener("click", (ev) => { ev.stopPropagation(); this._stopAll(); }));
  }
  _wireZones() {
    const body = this.shadowRoot.getElementById("body"); if (!body) return;
    this._tileKeys = {};
    body.querySelectorAll(".tile[data-zone], [data-zlink]").forEach((el) => el.addEventListener("click", () => { this._zonePage = parseInt(el.dataset.zone || el.dataset.zlink, 10); this._renderBody(); }));
    const b = body.querySelector("[data-zback]"); if (b) b.addEventListener("click", () => { this._zonePage = null; this._renderBody(); });
    body.querySelectorAll(".zhead [data-run]").forEach((el) => el.addEventListener("click", () => this._openRunSheet(+el.dataset.run)));
    body.querySelectorAll(".zhead [data-stop]").forEach((el) => el.addEventListener("click", () => this._stopAll()));
    if (this._zonePage != null) this._wireZonePrefs(this._zonePage);
  }
  _zoneDetail(n) {
    if (!this._data) return `<div class="muted">Loading…</div>`;
    const { z, p, s, name } = this._zoneMeta(n);
    const row = (k, v) => `<div class="xkv"><span>${k}</span><span>${v}</span></div>`;
    const pts = s && s.points ? s.points.length : 0, sh = this._pfShape(n);
    const maxR = pts ? Math.max(...s.points.map((q) => q.dist_ft)).toFixed(1) + " ft" : "—";
    const zones = this._data.zones.map((x) => x.zone);
    const i = zones.indexOf(n), prev = i > 0 ? zones[i - 1] : null, next = i >= 0 && i < zones.length - 1 ? zones[i + 1] : null;
    const pz = ((this._sched || {}).zones || {})[String(n)], nx = this._nextRun(n), wk = (this._week || {}).zones || [];
    const g = wk.find((x) => x.zone === n);
    return `<div style="display:flex;align-items:center;gap:12px;margin-bottom:10px"><button class="back" data-zback="1">← All zones</button><span style="flex:1"></span>
        ${prev != null ? `<button class="back" data-zlink="${prev}">‹ Zone ${prev}</button>` : ""}${next != null ? `<button class="back" data-zlink="${next}">Zone ${next} ›</button>` : ""}</div>
      <div class="ph zhead"><div style="display:flex;align-items:center;gap:12px;flex-wrap:wrap"><h2>${n} · ${this._esc(name)}</h2><span class="xchip state" id="zdstate"></span>${DAYS(this._weekDays(n))}</div>
        <span id="zdbtn"></span></div>
      <div class="zpage">
        <div class="card"><h3>Shape</h3><div class="sub">Stored on the controller · north is up. If it looks mirrored next to the Irrigreen app, switch <b>Zone shapes</b> in Settings.</div>
          <div style="display:flex;justify-content:center;margin:10px 0" id="zdart">${sh ? PF.svg(sh, 0, 1, { W: 320, H: 280, id: "zd" }) : this._shapeSvg(s, 280)}</div>
          ${row("Points", pts ? pts + " / " + MAX_POINTS : "—")}${row("Longest throw", maxR)}${row("Start angle", p && p.start_angle_deg != null ? p.start_angle_deg + "°" : "—")}${row("Pattern", sh ? (PF.full(sh) ? "Full circle" : Math.round(sh.span[1] - sh.span[0]) + "° arc") : "—")}${this._throwNote(s)}</div>
        <div style="display:flex;flex-direction:column;gap:14px">
          <div class="card"><h3>In the plan</h3>
            ${pz && pz.passes ? row("Passes", `${g ? g.delivered + " of " : ""}${pz.passes} per ${(this._sched.period || "week")} · each ${this._mmss(pz.pass_seconds)}`) + row("Waters on", DAYS(this._weekDays(n))) + row("Next", nx ? this._whenText(nx.start) : "—")
              : `<div class="sub" style="margin-top:6px">Not in the plan yet. Add passes for it on the Plan tab.</div>`}</div>
          ${this._runHistoryCard(n)}
          <div class="card" id="zprefs">${this._zonePrefsInner(n)}</div>
        </div>
      </div>${this._ctlMsgHtml()}`;
  }
  /* Zone settings the controller accepts from Watershed: Double coverage and Seeding
     (the same write the Irrigreen app makes). The rest are read-only for now. */
  _zonePrefsInner(n) {
    const p = ((this._data || {}).zone_prefs || {})[String(n)];
    if (!p) return `<h3>Zone settings</h3><div class="sub" style="margin-top:6px">Not read from the controller yet (zone settings refresh every 15 minutes).</div>`;
    const row = (k, v) => `<div class="xkv"><span>${k}</span><span>${v}</span></div>`, c = this._control(), dis = !c.enabled || this._zpBusy;
    const seedOn = p.seed_until && p.seed_until * 1000 > Date.now();
    const seg = (key, on) => `<div class="xseg"><button class="${on ? "" : "on"}" data-zp="${key}" data-v="0" ${dis ? "disabled" : ""}>Off</button><button class="${on ? "on" : ""}" data-zp="${key}" data-v="1" ${dis ? "disabled" : ""}>On</button></div>`;
    const until = seedOn ? new Date((p.seed_until - 1) * 1000) : null;   // seedUntil = midnight after the last day
    const msg = this._zpMsg && this._zpMsg.n === n ? `<div class="${this._zpMsg.ok ? "note" : "warn"}" style="margin-top:8px">${this._esc(this._zpMsg.text)}</div>` : "";
    return `<h3>Zone settings</h3><div class="sub">${c.enabled ? (c.dry_run ? "Dry run: changes are logged, not sent to the controller." : "Changes are saved to the controller, the same way the Irrigreen app does.") : "Turn on watering control in the integration's options to change these."}</div>
      <div class="opt" style="margin-top:4px"><div><b>Double coverage</b><div class="sub">Two passes over every spot each time the zone runs</div></div>${seg("dc", p.double_coverage)}</div>
      <div class="opt"><div><b>Seeding</b><div class="sub">${seedOn ? `Faster sweep so new seed isn't washed out \u00b7 until <input type="date" id="zpseed" value="${this._localDate(until)}" ${dis ? "disabled" : ""} style="padding:2px 6px">` : "Faster sweep so new seed isn't washed out (30 days when turned on)"}</div></div>${seg("seed", seedOn)}</div>
      <div class="opt"><div><b>Flow restrictor</b><div class="sub">Whether this head has a flow restrictor fitted</div></div>${seg("flow", p.has_flow_restrictor)}</div>
      ${msg}
      <div class="sub" style="margin:14px 0 2px;font-weight:600">Set in the Irrigreen app</div>
      <div class="sub" style="margin-bottom:4px">Water adjust goes through Irrigreen's cloud, and plant, soil and sun are only written when a head is set up, so Watershed can't change these locally.</div>
      <div class="grid2" style="gap:0 28px"><div>${row("Plant", this._esc(this._pretty(p.plant)))}${row("Soil", this._esc(this._pretty(p.soil, "soil")))}</div>
        <div>${row("Sun", this._esc(this._pretty(p.sun, "sun")))}${row("Water adjust", p.water_adjust != null ? Math.round(p.water_adjust * 100) + "%" : "\u2014")}</div></div>`;
  }
  _wireZonePrefs(n) {
    const box = this.shadowRoot.getElementById("zprefs"); if (!box) return;
    const midnight = (d) => { const x = new Date(d); x.setHours(0, 0, 0, 0); return Math.round(x.getTime() / 1000); };
    box.querySelectorAll("[data-zp]").forEach((b) => b.addEventListener("click", () => {
      const on = b.dataset.v === "1";
      if (b.dataset.zp === "dc") this._setZonePref(n, { double_coverage: on });
      else if (b.dataset.zp === "flow") {
        const p = ((this._data || {}).zone_prefs || {})[String(n)];
        if (p && !!p.has_flow_restrictor !== on && confirm(`Mark this head as ${on ? "having" : "not having"} a flow restrictor? Watershed sends the same change the Irrigreen app does, including its empty calibration value, so only change it if the hardware changed.`)) this._setZonePref(n, { flow_restrictor: on });
      }
      else { const d = new Date(); d.setDate(d.getDate() + 29); /* ends at midnight 30 days out, like the app */ this._setZonePref(n, { seed_until: on ? midnight(d) + 86400 : 0 }); }
    }));
    const sd = box.querySelector("#zpseed");
    if (sd) sd.addEventListener("change", () => { if (sd.value) this._setZonePref(n, { seed_until: midnight(sd.value + "T12:00") + 86400 }); });
  }
  async _setZonePref(n, patch) {
    const p = ((this._data || {}).zone_prefs || {})[String(n)]; if (!p || this._zpBusy) return;
    const cur = { double_coverage: !!p.double_coverage, seed_until: p.seed_until && p.seed_until * 1000 > Date.now() ? p.seed_until : 0 };
    const flowOnly = patch.flow_restrictor != null;
    const next = flowOnly ? { flow_restrictor: patch.flow_restrictor } : Object.assign({}, cur, patch);
    if (!flowOnly && next.double_coverage === cur.double_coverage && next.seed_until === cur.seed_until) return;
    this._zpBusy = true; this._zpMsg = { n, ok: true, text: "Saving\u2026" }; this._redrawZonePrefs(n);
    try {
      const r = await this._hass.connection.sendMessagePromise(Object.assign({ type: "watershed/set_zone_pref", zone: n }, next));
      const what = flowOnly ? `Flow restrictor ${next.flow_restrictor ? "on" : "off"}` : patch.double_coverage != null ? `Double coverage ${next.double_coverage ? "on" : "off"}` : next.seed_until ? `Seeding until ${new Date((next.seed_until - 86400) * 1000).toLocaleDateString(undefined, { month: "short", day: "numeric" })}` : "Seeding off";
      this._zpMsg = { n, ok: r.accepted || r.dry_run, text: r.dry_run ? `${what}: logged (dry run), the controller is unchanged.` : r.accepted ? `${what}: saved to the controller.` : `${what}: not accepted${r.detail ? " \u2014 " + r.detail : ""}.` };
      if (r.accepted) { if (flowOnly) p.has_flow_restrictor = next.flow_restrictor; else Object.assign(p, next); setTimeout(() => this._refresh(), 1500); }
    } catch (e) { this._zpMsg = { n, ok: false, text: e && e.code === "unauthorized" ? "Only Home Assistant admins can change zone settings." : this._wsErr(e) }; }
    this._zpBusy = false; this._redrawZonePrefs(n);
  }
  _redrawZonePrefs(n) { const box = this.shadowRoot.getElementById("zprefs"); if (box) { box.innerHTML = this._zonePrefsInner(n); this._wireZonePrefs(n); } }
  _zoneDetailLive() {
    const n = this._zonePage, r = this.shadowRoot, rs = this._runState(n), ctl = this._control().enabled;
    const zp = r.getElementById("zprefs"), p = ((this._data || {}).zone_prefs || {})[String(n)];
    const zk = JSON.stringify([p && p.double_coverage, p && p.seed_until, p && p.has_flow_restrictor, this._control().status]);
    if (zp && !this._zpBusy && zp.dataset.k !== zk && !(r.activeElement && r.activeElement.id === "zpseed")) { zp.dataset.k = zk; zp.innerHTML = this._zonePrefsInner(n); this._wireZonePrefs(n); }
    const st = r.getElementById("zdstate"), btn = r.getElementById("zdbtn"); if (!st) return;
    st.textContent = rs ? "● Printing" : "Idle"; st.className = "xchip state " + (rs ? "c-live" : "c-idle");
    const want = rs ? "stop" : "run";
    if (btn.dataset.k !== want + ctl) {
      btn.dataset.k = want + ctl;
      btn.innerHTML = rs ? `<button class="xbtn stop" data-stop="1" ${ctl ? "" : "disabled"}>■ Stop</button>` : `<button class="xbtn run" data-run="${n}" ${ctl ? "" : "disabled title=\"Turn on watering control in the integration's options\""}>▶ Run…</button>`;
      this._wireTile(btn);
    }
    const sh = this._pfShape(n), art = r.getElementById("zdart");
    if (sh && art && (rs || art.dataset.run === "1")) { art.innerHTML = PF.svg(sh, rs ? rs.t : 0, rs ? rs.passes : 1, { W: 320, H: 280, id: "zd" }); art.dataset.run = rs ? "1" : "0"; }
    this._zonesTimer(!!rs);
  }

  /* ---------- plan data shared by Zones and Plan ---------- */
  async _loadPlanData(force) {
    if (!this._hass) return;
    if (!force && this._planAt && Date.now() - this._planAt < 60000) return;
    this._planAt = Date.now();
    const ws = (type, extra) => this._hass.connection.sendMessagePromise(Object.assign({ type }, extra || {}));
    if (!this._planDirty) {        // never overwrite edits the user hasn't saved yet
      try { this._sched = (await ws("watershed/get_schedule")).schedule; } catch (e) { this._sched = this._sched || JSON.parse(JSON.stringify(DEFAULT_SCHED)); }
    }
    try { this._week = await ws("watershed/schedule_week"); } catch (e) { this._week = null; }
    try { this._preview = await ws("watershed/schedule_preview"); } catch (e) { this._preview = null; }
    try { this._restr = await ws("watershed/get_restrictions"); } catch (e) { this._restr = this._restr || null; }
    if (this._tab === "zones") { if (this._zonePage != null) this._renderBody(); else { this._tileKeys = {}; this._zonesLive(true); } }
    else if (this._tab === "plan") this._renderBody();
  }

  /* ---------- watering control (gated; see control.py) ---------- */
  _control() { return (this._data && this._data.control) || { status: "disabled", enabled: false, dry_run: true }; }

  /* Run sheet: choose how long (passes or minutes), see when it finishes, whether the
     active restriction allows it, and how it counts toward the plan. */
  _openRunSheet(n) {
    const ps = this._passSecs(n), pz = ((this._sched || {}).zones || {})[String(n)];
    this._sheet = { n, mode: "passes", passes: Math.max(1, Math.min(3, (pz && pz.passes) || 2)), minutes: Math.round(ps * 2 / 60), check: null, err: null, busy: false };
    this._renderSheet(); this._checkSheet();
  }
  _sheetSeconds() { const s = this._sheet; return s.mode === "passes" ? s.passes * this._passSecs(s.n) : s.minutes * 60; }
  _sheetPasses() { const s = this._sheet; return s.mode === "passes" ? s.passes : Math.floor(s.minutes * 60 / this._passSecs(s.n)); }
  async _checkSheet() {
    const s = this._sheet; if (!s) return;
    try { s.check = await this._hass.connection.sendMessagePromise({ type: "watershed/check_manual", seconds: this._sheetSeconds() }); } catch (e) { s.check = null; }
    if (this._sheet === s) this._renderSheet();
  }
  _renderSheet() {
    const r = this.shadowRoot; let m = r.getElementById("sheet");
    const s = this._sheet; if (!s) { if (m) m.remove(); return; }
    if (!m) { m = document.createElement("div"); m.id = "sheet"; m.className = "modal"; r.appendChild(m); }
    const n = s.n, name = this._zoneMeta(n).name, ps = this._passSecs(n), sh = this._pfShape(n), secs = this._sheetSeconds();
    const fin = Date.now() + secs * 1000, typ = ((this._sched || {}).zones || {})[String(n)];
    const opts = s.mode === "passes" ? [1, 2, 3].map((k) => `<button class="pc ${s.passes === k ? "on" : ""}" data-pp="${k}"><b>${k}</b><span>${this._mmss(k * ps)}${typ && typ.passes === k ? " · plan" : ""}</span></button>`).join("")
        + `<div class="pc ${s.passes > 3 ? "on" : ""}" style="cursor:default"><div class="step" style="border:0"><button data-pd="-1">−</button><span>${s.passes}</span><button data-pd="1">+</button></div><span>custom</span></div>`
      : [5, 10, 15, 20].map((k) => `<button class="pc ${s.minutes === k ? "on" : ""}" data-pm="${k}"><b>${k}</b><span>min</span></button>`).join("");
    const c = s.check, held = this._condFor(n).hold, tierOk = (!c || c.allowed) && !held.length;
    const chk = !c ? `<span class="sub">Checking…</span>` : c.tier ? (c.allowed ? `<span class="ok">✓ Allowed by ${this._esc(c.tier)}</span>` : `<span class="bad">${this._esc(c.reason)}</span>`) : `<span class="ok">✓ No restriction in force</span>`;
    const g = (((this._week || {}).zones) || []).find((x) => x.zone === n), np = this._sheetPasses();
    const effect = typ && typ.passes ? `Counts ${np} pass${np === 1 ? "" : "es"} toward this ${(this._sched.period || "week")}'s ${typ.passes}${g ? ` (${g.delivered} done)` : ""}; the plan waters less to match.` : "Not in the plan, so the plan is unchanged.";
    // a day bar from midnight to midnight: allowed hours (if a tier is in force) and this run
    const prog = this._restr && this._restr.program, tier = prog && (this._data.restrictions || {}).in_force && prog.tiers.find((t) => t.id === prog.active);
    const now = new Date(), pct = (h) => (h / 24 * 100).toFixed(2) + "%", hNow = now.getHours() + now.getMinutes() / 60;
    const wins = tier ? tier.windows.map((w) => { const a = this._hrs(w.start), b = this._hrs(w.end); return `<div class="win" style="left:${pct(a)};width:${pct(b - a)}"></div>`; }).join("") : "";
    m.innerHTML = `<div class="sheet" role="dialog" aria-label="Run ${this._esc(name)}">
      <div style="display:flex;justify-content:space-between;align-items:flex-start"><div><div style="font-size:18px;font-weight:700">Run ${this._esc(name)}</div>
        <div class="sub" style="color:var(--sub);font-size:13px;margin-top:2px">Zone ${n}${sh && !PF.full(sh) ? ` · ${Math.round(sh.span[1] - sh.span[0])}° arc` : ""} · stored shape</div></div><button class="xbtn ghost sm" data-x="1">✕</button></div>
      <div class="sgrid">
        <div style="text-align:center">${sh ? PF.svg(sh, 0, 1, { W: 240, H: 240, id: "rs" }) : ""}<div class="sub" style="color:var(--sub);margin-top:6px">${s.mode === "passes" ? `Prints this shape <b style="color:var(--ink)">${s.passes}×</b>` : `About ${(secs / ps).toFixed(1)} prints`}</div></div>
        <div><div class="xseg"><button class="${s.mode === "passes" ? "on" : ""}" data-mode="passes">Passes</button><button class="${s.mode === "minutes" ? "on" : ""}" data-mode="minutes">Minutes</button></div>
          <div style="display:flex;gap:10px;margin-top:12px">${opts}</div>
          <div class="well" style="margin-top:16px">
            <div class="xkv"><span>Duration</span><span class="num"><b>${this._mmss(secs)}</b>${s.mode === "passes" ? ` (${s.passes} × ${this._mmss(ps)})` : ""}</span></div>
            <div class="xkv"><span>Finishes</span><span class="num">${this._clock(fin)}</span></div>
            <div class="xkv"><span>Restrictions</span>${chk}</div>
            ${held.length ? `<div class="xkv"><span>Conditions</span><span style="color:var(--held);text-align:right">Held · ${this._esc(held.join(", "))}</span></div>` : ""}
            <div class="tl">${wins}<div class="blk" style="left:${pct(hNow)};width:max(6px,${pct(secs / 3600)})"></div><div class="now" style="left:${pct(hNow)}"></div></div>
            <div class="ax"><span style="left:0;transform:none">12a</span><span style="left:25%">6a</span><span style="left:50%">noon</span><span style="left:75%">6p</span><span style="left:100%;transform:translateX(-100%)">12a</span></div>
            <div class="xkv" style="margin-top:6px"><span>Plan effect</span><span style="text-align:right">${effect}</span></div>
          </div>
          ${s.err ? `<div class="warn" style="margin-top:12px">${this._esc(s.err)}</div>` : ""}
          <div class="mfoot" style="display:flex;justify-content:flex-end;gap:10px;margin-top:16px">
            <button class="xbtn" data-x="1">Cancel</button>
            ${tierOk ? `<button class="xbtn go" data-go="0" ${s.busy ? "disabled" : ""}>▶ Start · ${this._mmss(secs)}</button>`
              : `<button class="xbtn stop" data-go="1" ${s.busy ? "disabled" : ""}>Run anyway</button>`}</div>
        </div></div></div>`;
    m.onclick = (e) => { if (e.target === m) this._closeSheet(); };
    m.querySelectorAll("[data-x]").forEach((b) => b.addEventListener("click", () => this._closeSheet()));
    m.querySelectorAll("[data-mode]").forEach((b) => b.addEventListener("click", () => { s.mode = b.dataset.mode; this._renderSheet(); this._checkSheet(); }));
    m.querySelectorAll("[data-pp]").forEach((b) => b.addEventListener("click", () => { s.passes = +b.dataset.pp; this._renderSheet(); this._checkSheet(); }));
    m.querySelectorAll("[data-pd]").forEach((b) => b.addEventListener("click", () => { s.passes = Math.max(1, Math.min(12, s.passes + +b.dataset.pd)); this._renderSheet(); this._checkSheet(); }));
    m.querySelectorAll("[data-pm]").forEach((b) => b.addEventListener("click", () => { s.minutes = +b.dataset.pm; this._renderSheet(); this._checkSheet(); }));
    m.querySelectorAll("[data-go]").forEach((b) => b.addEventListener("click", () => this._startSheet(b.dataset.go === "1")));
  }
  _hrs(t) { const [h, mm] = String(t).split(":").map(Number); return h + mm / 60; }
  _closeSheet() { this._sheet = null; this._renderSheet(); this._tileKeys = {}; this._zonesLive(true); }
  async _startSheet(override) {
    const s = this._sheet; if (!s || s.busy) return;
    s.busy = true; s.err = null; this._renderSheet();
    try {
      const r = await this._hass.connection.sendMessagePromise({ type: "watershed/run_zone", zone: s.n, seconds: Math.round(this._sheetSeconds()), passes: this._sheetPasses(), override: !!override });
      this._ctlMsg = { ok: true, text: `${this._zoneMeta(s.n).name}: started for ${this._mmss(r.seconds)}${r.dry_run ? " (dry run: logged, not sent)" : ""}.` };
      this._sheet = null; this._renderSheet();
      setTimeout(() => this._refresh(), 800); this._loadPlanData(true);
    } catch (e) { s.busy = false; s.err = this._wsErr(e); this._renderSheet(); }
    const cm = this.shadowRoot.getElementById("ctlmsg"); if (cm) cm.outerHTML = this._ctlMsgHtml();
  }
  async _stopAll() {
    const btn = this.shadowRoot.getElementById("stopall"); if (btn) btn.disabled = true;
    try {
      const r = await this._hass.connection.sendMessagePromise({ type: "watershed/stop" });
      this._ctlMsg = { ok: !!(r.accepted || r.detail === "dry-run"),
        text: r.detail === "dry-run" ? "Stop logged (dry run)." : (r.accepted ? "Stop sent to the controller." : "Stop not accepted" + (r.detail ? " — " + r.detail : "")) };
    } catch (e) { this._ctlMsg = { ok: false, text: this._wsErr(e) }; }
    const cm = this.shadowRoot.getElementById("ctlmsg"); if (cm) cm.outerHTML = this._ctlMsgHtml();
    setTimeout(() => this._refresh(), 800);
  }
  _wsErr(e) {
    if (e && e.code === "unauthorized") return "This user can't make changes. An administrator can allow it in Watershed's options (Configure).";
    if (e && e.code === "control_disabled") return e.message || "Watering control is off — enable it in the integration's options.";
    return (e && e.message) ? e.message : "Command failed.";
  }

  /* ---------- watering plan (scheduling config; see plan.py) ---------- */
  async _loadPreview() {
    try { this._preview = await this._hass.connection.sendMessagePromise({ type: "watershed/schedule_preview" }); }
    catch (e) { this._preview = null; }
  }
  _sec(s) { s = Math.max(0, Math.round(s)); const m = Math.floor(s / 60); return m + ":" + String(s % 60).padStart(2, "0"); }
  _hm(iso) { return iso && iso.length >= 16 ? iso.slice(11, 16) : (iso || ""); }
  _fmt12(hhmm) { const [h, m] = String(hhmm).split(":").map(Number); return `${h % 12 || 12}${m ? ":" + String(m).padStart(2, "0") : ""} ${h < 12 ? "AM" : "PM"}`; }
  _winText(ws) { return (ws || []).map((w) => `${this._fmt12(w.start)}–${this._fmt12(w.end)}`).join(" · ") || "none"; }
  _planPage() {
    if (!this._data || !this._sched) return `<div class="ph"><div><h2>Plan</h2><div class="sub">Loading…</div></div></div><div class="card" style="height:300px"></div>`;
    const s = this._sched, r = this._data.restrictions || {}, f = (this._preview || {}).forecast;
    const week = (this._week || {}).days || [];
    const DC = ["--mon", "--tue", "--wed", "--thu", "--fri", "--sat", "--sun"], short = (nm) => this._esc(String(nm || "").split(" ")[0]);
    const days = week.map((d, i) => {
      const dt = new Date(d.date + "T12:00"), nm = dt.toLocaleDateString(undefined, { weekday: "short" }), dn = dt.getDate();
      const isT = d.date === this._localDate(), mins = d.runs.reduce((a, x) => a + x.seconds / 60, 0);
      if (!d.allowed) return `<div class="day off"><div class="dname">${nm}</div><div class="dnum">${dn}</div><div class="stack"><div class="noh">no watering</div></div><div class="dpill">${r.in_force ? "not allowed" : "no windows"}</div></div>`;
      const per = {}; for (const x of d.runs) per[x.zone] = (per[x.zone] || 0) + x.seconds;
      const bars = Object.entries(per).map(([z, sec]) => `<div class="zbar" style="height:${Math.max(14, Math.min(120, sec / 60 * 2.4)).toFixed(0)}px">${short(this._zoneMeta(+z).name)} ${this._sec(sec)}</div>`).join("");
      return `<div class="day ${isT ? "today" : ""} ${d.past ? "off" : ""}" style="--dc:var(${DC[i]})"><div class="dname">${nm}</div><div class="dnum">${dn}</div>
        <div class="stack">${bars || `<div class="noh">${d.past ? "" : "nothing owed"}</div>`}</div><div class="dpill">${isT ? "today · " : ""}${d.past ? "past" : Math.round(mins) + " min"}</div></div>`;
    }).join("");
    const td = week.find((d) => d.date === this._localDate());
    const ce = (this._data || {}).conditions || {}, cn = [];
    if ((ce.hold_all || []).length) cn.push(`Holding while ${ce.hold_all.join(", ").toLowerCase()}; runs start when it clears.`);
    if ((ce.skip_all || []).length) cn.push(`All zones skipped today (${ce.skip_all.join(", ")}).`);
    for (const [z, rs] of Object.entries(ce.skip_zones || {})) cn.push(`${this._zoneMeta(+z).name} skipped today (${rs.join(", ")}).`);
    for (const [z, rs] of Object.entries(ce.hold_zones || {})) cn.push(`${this._zoneMeta(+z).name} held (${rs.join(", ")}).`);
    if (ce.scale && ce.scale !== 1) cn.push(`${ce.scale > 1 ? "+" : ""}${Math.round((ce.scale - 1) * 100)}% passes this ${s.period || "week"} (${(ce.scale_reasons || []).join(", ")}).`);
    const cnote = cn.length ? `<div class="note" style="margin-top:10px;cursor:pointer" data-gocond>Conditions: ${this._esc(cn.join(" "))}</div>` : "";
    const tonight = (td && td.allowed ? this._dayTimeline(td) : `<div class="sub" style="color:var(--sub);margin-top:8px">${td ? "No watering allowed today." : "No plan yet."}</div>`) + cnote;
    const zrows = this._data.zones.map((z) => { const zc = (s.zones || {})[String(z.zone)] || {};
      const pri = zc.priority || 0;
      return `<div class="zl" data-zrow="${z.zone}"><span>${z.zone} · ${this._esc(zc.name || this._zoneMeta(z.zone).name)}</span>
        <span class="step"><button data-zstep="-1">−</button><span data-zp>${zc.passes || 0}</span><button data-zstep="1">+</button></span>
        <span><input type="number" min="0.5" max="60" step="0.5" data-zmin value="${zc.pass_seconds ? +(zc.pass_seconds / 60).toFixed(2) : 5}" style="width:64px"> min</span>
        <span><select data-zpri><option value="-1" ${pri < 0 ? "selected" : ""}>High</option><option value="0" ${pri === 0 ? "selected" : ""}>Normal</option><option value="1" ${pri > 0 ? "selected" : ""}>Low</option></select></span></div>`; }).join("");
    const a = s.allowed || {};
    const ruleOpts = RULE_LABELS.map(([v, l]) => `<option value="${v}" ${a.rule === v ? "selected" : ""}>${l}</option>`).join("");
    const wdOn = new Set(a.weekdays || []);
    const wdPick = a.rule === "weekdays" ? `<div class="days" style="margin-top:8px;gap:5px">${DAY_KEYS.map((k, i) => `<i class="${wdOn.has(i) ? "y " + k : ""}" data-wdt="${i}" style="width:26px;height:26px;font-size:11px;cursor:pointer">${"MTWTFSS"[i]}</i>`).join("")}</div>` : "";
    const ivPick = a.rule === "interval" ? `<div style="margin-top:8px;font-size:13px">Every <input type="number" id="interval" min="1" value="${a.interval || 1}" style="width:56px"> days from <input type="date" id="anchor" value="${a.anchor || ""}"></div>` : "";
    const wins = (s.windows || []).map((w, i) => `<div class="wrow"><input type="time" data-ws="${i}" value="${w.start}"><span class="muted">to</span><input type="time" data-we="${i}" value="${w.end}"><button class="xbtn ghost sm" data-wdel="${i}" aria-label="Remove window">✕</button></div>`).join("");
    const ctl = this._control();
    const gate = ctl.enabled ? "" : `<div class="warn" style="margin-bottom:14px">The plan is saved and previewed, but it only waters once watering control is on in the integration's options.</div>`;
    const tierNote = r.in_force ? `<div class="warn" style="margin:8px 0 0">${this._esc(r.name)} is in force, so it sets the days and hours. These apply whenever no restriction is.</div>` : "";
    return `<div class="ph"><div><h2>Plan</h2><div class="sub">${week.length ? "Week of " + new Date(week[0].date + "T12:00").toLocaleDateString(undefined, { month: "short", day: "numeric" }) + " · " : ""}${r.in_force ? this._esc(r.name) + " decides the days and hours" : "Your own days and hours"}</div></div>
        ${f ? `<span class="xchip ${f.on_track ? "c-live" : "c-tier"}" style="cursor:default">${f.on_track ? "✓ On track" : "Short " + this._sec(f.short_seconds) + " this " + s.period}</span>` : ""}</div>
      ${gate}
      <div class="card"><div class="chead"><h3>This week</h3><span class="sub">Bar height = minutes that day</span></div><div class="week">${days || ""}</div></div>
      <div class="card" style="margin-top:14px"><div class="chead"><h3>Today</h3><span class="sub">Runs are packed to finish at the end of each window</span></div>${tonight}</div>
      <div class="grid2" style="margin-top:14px">
        <div class="card"><h3>Zones</h3><div class="sub">Passes per ${s.period}. The plan spreads them across allowed days; high priority goes first.</div>
          <div style="margin-top:8px"><div class="zl h"><span>Zone</span><span>Passes</span><span>Pass length</span><span>Priority</span></div>${zrows}</div></div>
        <div class="card"><h3>Your own limits</h3><div class="sub">Used when no restriction tier is in force.</div>${tierNote}
          <div class="opt" style="margin-top:6px"><div><b>Watering windows</b><div class="sub">${this._winText(s.windows)}</div></div><button class="xbtn sm" id="winadd">＋ Add</button></div>
          <div class="wlist">${wins}</div>
          <div class="opt"><div><b>Allowed days</b>${wdPick}${ivPick}</div><select id="rule">${ruleOpts}</select></div>
          <div class="opt"><div><b>Goal period</b><div class="sub">Passes are counted per period; unfinished ones carry forward within it</div></div>
            <div class="xseg">${["day", "week", "month"].map((p) => `<button class="${s.period === p ? "on" : ""}" data-per="${p}">${p[0].toUpperCase() + p.slice(1)}</button>`).join("")}</div></div>
          <div style="display:flex;justify-content:flex-end;align-items:center;gap:10px;margin-top:8px"><span class="sub" id="planmsg">${this._planMsg || (this._planDirty ? "Unsaved changes" : "")}</span><button class="xbtn go" id="plansave">Save plan</button></div></div>
      </div>`;
  }
  _localDate(d) { d = d || new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; }
  // One mini timeline per window (widths proportional), runs placed inside, "now" marked.
  _dayTimeline(day) {
    const now = new Date(), nowH = now.getHours() + now.getMinutes() / 60, DC = ["--mon", "--tue", "--wed", "--thu", "--fri", "--sat", "--sun"];
    const dc = DC[(new Date(day.date + "T12:00").getDay() + 6) % 7];
    const tot = day.windows.reduce((a, w) => a + (this._hrs(w.end) - this._hrs(w.start)), 0) || 1;
    const blocks = day.windows.map((w) => {
      const a = this._hrs(w.start), b = this._hrs(w.end), len = b - a, X = (h) => ((h - a) / len * 100).toFixed(2) + "%";
      // back-to-back passes of the same zone read as one block
      const runs = [];
      for (const x of day.runs) { const h = this._hrs(this._hm(x.start)); if (!(h >= a - 1e-6 && h < b)) continue;
        const last = runs[runs.length - 1];
        if (last && last.zone === x.zone && Math.abs(this._hrs(this._hm(last.start)) + last.seconds / 3600 - h) < 1 / 120) { last.seconds += x.seconds; last.n++; }
        else runs.push({ zone: x.zone, start: x.start, seconds: x.seconds, n: 1 }); }
      const ticks = []; for (let h = Math.ceil(a); h <= Math.floor(b); h++) ticks.push(h);
      return `<div style="flex:${len / tot} 1 0;min-width:140px"><div class="tl tall"><div class="win" style="left:0;width:100%"><span>Allowed ${this._fmt12(w.start)}–${this._fmt12(w.end)}</span></div>
          ${runs.map((x) => { const h = this._hrs(this._hm(x.start)); return `<div class="run" style="left:${X(h)};width:calc(${(x.seconds / 3600 / len * 100).toFixed(2)}% - 2px);background:var(${dc})" title="${this._esc(this._zoneMeta(x.zone).name)} \u00b7 ${x.n} pass${x.n > 1 ? "es" : ""} \u00b7 ${this._sec(x.seconds)}">${this._esc(String(this._zoneMeta(x.zone).name).split(" ")[0])}${x.n > 1 ? " \u00d7" + x.n : ""}</div>`; }).join("")}
          ${nowH >= a && nowH <= b ? `<div class="now" style="left:${X(nowH)}"></div>` : ""}</div>
        <div class="ax">${ticks.map((h) => `<span style="left:${X(h)}">${this._fmt12(`${h}:00`)}</span>`).join("")}</div></div>`;
    }).join("");
    const grp = []; for (const x of day.runs) { const g = grp[grp.length - 1]; if (g && g.zone === x.zone) g.n++; else grp.push({ zone: x.zone, start: x.start, n: 1 }); }
    const list = grp.length ? grp.map((x) => `${this._fmt12(this._hm(x.start))} ${this._esc(this._zoneMeta(x.zone).name)}${x.n > 1 ? " \u00d7" + x.n : ""}`).join(" \u00b7 ") : "Nothing left to run today.";
    return `<div style="display:flex;flex-wrap:wrap;gap:14px;margin-top:12px">${blocks}</div><div class="sub" style="color:var(--sub);font-size:12px;margin-top:4px">${list}</div>`;
  }
  _wirePlan() {
    const body = this.shadowRoot.getElementById("body"); if (!body || !this._sched) return;
    const gc = body.querySelector("[data-gocond]"); if (gc) gc.addEventListener("click", () => this._goTab("conditions"));
    const s = this._sched, dirty = () => { this._planDirty = true; this._planMsg = ""; const m = body.querySelector("#planmsg"); if (m) m.textContent = "Unsaved changes"; };
    s.zones = s.zones || {};
    const zc = (z) => (s.zones[z] = s.zones[z] || { name: this._zoneMeta(+z).name, passes: 0, pass_seconds: 300, priority: 0 });
    body.querySelectorAll("[data-zrow]").forEach((row) => {
      const z = row.dataset.zrow;
      row.querySelectorAll("[data-zstep]").forEach((b) => b.addEventListener("click", () => { const c = zc(z); c.passes = Math.max(0, Math.min(30, (c.passes || 0) + +b.dataset.zstep)); row.querySelector("[data-zp]").textContent = c.passes; dirty(); }));
      row.querySelector("[data-zmin]").addEventListener("input", (e) => { const v = parseFloat(e.target.value); if (v > 0) { zc(z).pass_seconds = Math.round(v * 60); dirty(); } });
      row.querySelector("[data-zpri]").addEventListener("change", (e) => { zc(z).priority = +e.target.value; dirty(); });
    });
    body.querySelectorAll("[data-ws],[data-we]").forEach((inp) => inp.addEventListener("change", () => {
      const i = +(inp.dataset.ws ?? inp.dataset.we); s.windows[i][inp.dataset.ws != null ? "start" : "end"] = inp.value; dirty(); }));
    const rerender = () => { this._planDirty = true; this._planMsg = ""; this._renderBody(); };
    body.querySelector("#winadd").addEventListener("click", () => { (s.windows = s.windows || []).push({ start: "20:00", end: "21:00" }); rerender(); });
    body.querySelectorAll("[data-wdel]").forEach((b) => b.addEventListener("click", () => { s.windows.splice(+b.dataset.wdel, 1); rerender(); }));
    body.querySelector("#rule").addEventListener("change", (e) => { s.allowed = Object.assign({ weekdays: [], interval: 1, anchor: null }, s.allowed, { rule: e.target.value }); rerender(); });
    body.querySelectorAll("[data-wdt]").forEach((b) => b.addEventListener("click", () => { const i = +b.dataset.wdt, w = new Set(s.allowed.weekdays || []); w.has(i) ? w.delete(i) : w.add(i); s.allowed.weekdays = [...w].sort(); rerender(); }));
    const iv = body.querySelector("#interval"); if (iv) iv.addEventListener("change", () => { s.allowed.interval = Math.max(1, parseInt(iv.value, 10) || 1); dirty(); });
    const an = body.querySelector("#anchor"); if (an) an.addEventListener("change", () => { s.allowed.anchor = an.value || null; dirty(); });
    body.querySelectorAll("[data-per]").forEach((b) => b.addEventListener("click", () => { s.period = b.dataset.per; rerender(); }));
    body.querySelector("#plansave").addEventListener("click", () => this._savePlan());
  }
  async _savePlan() {
    const m = () => this.shadowRoot.getElementById("planmsg");
    this._planMsg = "Saving…"; if (m()) m().textContent = this._planMsg;
    try {
      const r = await this._hass.connection.sendMessagePromise({ type: "watershed/save_schedule", schedule: this._sched });
      this._sched = r.schedule; this._planMsg = "Saved"; this._planDirty = false;
      await this._loadPlanData(true);
    } catch (e) { this._planMsg = (e && e.code === "unauthorized") ? "Only admins can save the plan" : "Save failed"; if (m()) m().textContent = this._planMsg; return; }
    setTimeout(() => { this._planMsg = ""; const x = m(); if (x && x.textContent === "Saved") x.textContent = ""; }, 2500);
  }

  /* ---------- restrictions: the user's town tiers (see restrictions.py) ---------- */
  async _loadRestrictions() {
    try { this._restr = await this._hass.connection.sendMessagePromise({ type: "watershed/get_restrictions" }); } catch (e) { this._restr = null; this._restrErr = this._wsErr(e); }
    if (!this._rSel || !(this._restr && this._restr.program.tiers.some((t) => t.id === this._rSel))) this._rSel = this._restr && (this._restr.program.active || (this._restr.program.tiers[0] || {}).id) || null;
    if (this._tab === "restrictions") { this._renderBody(); this._loadRPreview(); }
  }
  async _loadRPreview() {
    if (!this._rSel) { this._rPrev = null; return; }
    const sel = this._rSel;
    try { this._rPrev = await this._hass.connection.sendMessagePromise({ type: "watershed/restrictions_preview", tier: sel }); } catch (e) { this._rPrev = null; }
    const box = this.shadowRoot.getElementById("rprev"); if (box && this._rSel === sel) box.innerHTML = this._rPreviewInner();
  }
  _tierDaysThisWeek(t, prog) {
    const out = new Set(), now = new Date(), mon = new Date(now); mon.setDate(now.getDate() - ((now.getDay() + 6) % 7));
    for (let i = 0; i < 7; i++) {
      const d = new Date(mon); d.setDate(mon.getDate() + i); const dom = d.getDate();
      const ok = { any: true, none: false, odd: dom % 2 === 1, even: dom % 2 === 0, weekdays: (t.weekdays || []).includes(i),
        address: prog.address_parity ? (dom % 2 === 1) === (prog.address_parity === "odd") : false }[t.days];
      if (ok) out.add(i);
    }
    return out;
  }
  _tierRule(t, prog) {
    const D = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
    const days = { any: "Any day", none: "No automatic watering", odd: "Odd dates", even: "Even dates",
      weekdays: (t.weekdays || []).map((i) => D[i]).join(", ") || "No days picked",
      address: prog.address_parity ? `Odd/even by address (yours: ${prog.address_parity} dates)` : "Odd/even by address · set yours below" }[t.days];
    const hrs = t.days === "none" ? "" : t.windows.length ? " · " + this._winText(t.windows) : " · any time";
    const man = t.manual === "blocked" ? " · manual runs blocked" : t.manual === "any" ? " · manual runs always allowed" : "";
    const cap = t.max_passes_per_day ? ` · max ${t.max_passes_per_day} pass${t.max_passes_per_day > 1 ? "es" : ""}/day` : "";
    return days + hrs + cap + man;
  }
  _restrictionsPage() {
    if (!this._restr) { this._loadRestrictions(); return `<div class="ph"><div><h2>Restrictions</h2><div class="sub">${this._restrErr ? this._esc(this._restrErr) : "Loading…"}</div></div></div>`; }
    const prog = this._restr.program, st = this._restr.status || {}, tpl = this._restr.templates || [];
    const clock = (t) => t.days === "none" ? "" : `<div><div class="clock">${(t.windows.length ? t.windows : [{ start: "00:00", end: "23:59" }]).map((w) => `<b style="left:${(this._hrs(w.start) / 24 * 100).toFixed(1)}%;width:${((this._hrs(w.end) - this._hrs(w.start)) / 24 * 100).toFixed(1)}%"></b>`).join("")}</div><div class="cax"><span>12a</span><span>6a</span><span>noon</span><span>6p</span><span>12a</span></div></div>`;
    const tiers = prog.tiers.map((t) => `<div class="tier ${prog.active === t.id ? "on" : ""}" data-tier="${t.id}" style="--tc:${t.color}" tabindex="0">
        <span class="sw"></span><div style="flex:1;min-width:0"><div class="tname">${this._esc(t.name)}${prog.active === t.id ? ` <span class="dyn" style="--dyn:${t.color};font-size:11px;margin-left:6px">${st.in_force ? "IN FORCE" : "ACTIVE · OFF SEASON"}</span>` : ""}</div>
        <div class="trule">${this._esc(this._tierRule(t, prog))}</div>
        <div style="display:flex;gap:8px;align-items:center">${DAYS(this._tierDaysThisWeek(t, prog))}<span class="sub" style="font-size:11px;color:var(--faint)">this week</span></div>
        ${t.note ? `<div class="sub" style="font-size:11px;color:var(--faint);margin-top:6px">${this._esc(t.note)}</div>` : ""}</div>
        <span class="tclock">${clock(t)}</span><button class="xbtn ghost sm" data-tedit="${t.id}" aria-label="Edit ${this._esc(t.name)}">✎</button></div>`).join("");
    const none = `<div class="tier ${prog.active ? "" : "on"}" data-tier="" style="--tc:#35D0A5"><span class="sw"></span><div style="flex:1"><div class="tname">No restrictions${prog.active ? "" : ' <span style="color:var(--teal);font-size:11px;margin-left:6px">IN FORCE</span>'}</div><div class="trule" style="margin:2px 0 0">Your plan's own days and hours</div></div></div>`;
    const season = prog.season;
    const empty = prog.tiers.length ? "" : `<div class="well" style="margin-top:12px;font-size:13px">No tiers yet. Start from a template or add your town's levels one by one.</div>`;
    const sel = prog.tiers.find((t) => t.id === this._rSel);
    return `<div class="ph"><div><h2>Restrictions</h2><div class="sub">Your town's levels, set up once. Tap one when it's announced and the plan re-fits to its days and hours.</div></div>
        <div class="phact"><select id="rtpl"><option value="">Start from a template…</option>${tpl.map((x) => `<option value="${x.id}">${this._esc(x.label)}</option>`).join("")}</select>
        <button class="xbtn ghost sm" id="rimp">Import…</button><button class="xbtn ghost sm" id="rexp" ${prog.tiers.length ? "" : "disabled"}>Export</button>
        <button class="xbtn run" id="radd">＋ Add tier</button></div></div>
      <div class="rgrid">
        <div class="card"><h3>Tiers</h3><div class="sub">Only one is in force at a time. Manual runs are checked against it too.</div>
          ${none}${tiers}${empty}
          <div style="margin-top:16px">
            <div class="opt"><div><b>Your address</b><div class="sub">For odd/even rules. Only odd or even is stored, never the address.</div></div>
              <div class="xseg">${["odd", "even"].map((v) => `<button class="${prog.address_parity === v ? "on" : ""}" data-par="${v}">${v === "odd" ? "Odd number" : "Even number"}</button>`).join("")}</div></div>
            <div class="opt"><div><b>Season</b><div class="sub">${season ? `Tiers apply ${this._mdText(season.start)} – ${this._mdText(season.end)}; outside that, your own plan runs.` : "Tiers apply all year."}</div></div>
              <div style="display:flex;gap:6px;align-items:center">${season ? `<input type="text" id="sstart" value="${season.start}" size="5" aria-label="Season start, MM-DD"> <span class="muted">to</span> <input type="text" id="send" value="${season.end}" size="5" aria-label="Season end, MM-DD"> <button class="xbtn ghost sm" id="snone">All year</button>` : `<button class="xbtn sm" id="sset">Set a season</button>`}</div></div>
          </div></div>
        <div class="card" id="rprev">${this._rPreviewInner()}</div>
      </div>`;
  }
  _mdText(md) { const [m, d] = md.split("-").map(Number); return new Date(2001, m - 1, d).toLocaleDateString(undefined, { month: "short", day: "numeric" }); }
  _rPreviewInner() {
    const prog = (this._restr || {}).program || { tiers: [] }, t = prog.tiers.find((x) => x.id === this._rSel);
    if (!t) return `<h3>What a tier does</h3><div class="sub" style="color:var(--sub);margin-top:6px">Pick a tier to see how this week's plan would look under it.</div>`;
    const pv = this._rPrev, DC = ["--mon", "--tue", "--wed", "--thu", "--fri", "--sat", "--sun"], L = "MTWTFSS";
    if (!pv) return `<h3>What ${this._esc(t.name)} does to your plan</h3><div class="sub" style="color:var(--sub);margin-top:6px">Working it out…</div>`;
    const mins = pv.days.map((d) => d.runs.reduce((a, r) => a + r.seconds / 60, 0)), mx = Math.max(10, ...mins);
    const bars = pv.days.map((d, i) => d.allowed && !d.past ? `<div style="--dc:var(${DC[i]})"><div class="col"><div class="seg2" style="height:${Math.max(4, mins[i] / mx * 110).toFixed(0)}px"></div></div><div class="lb">${L[i]}</div></div>`
      : `<div><div class="col"><div class="seg2" style="height:4px;background:var(--track)"></div></div><div class="lb" style="opacity:.5">${L[i]}</div></div>`).join("");
    const rows = pv.zones.filter((z) => z.target > 0).map((z) => { const got = z.delivered + z.planned, ok = got >= z.target;
      return `<div class="xkv"><span style="color:var(--ink)">${this._esc(z.name || this._zoneMeta(z.zone).name)}</span><span class="${ok ? "ok" : "bad"}">${Math.min(got, z.target)} of ${z.target} passes${ok ? " ✓" : " · " + (z.target - got) + " short"}</span></div>`; }).join("");
    const shortN = pv.zones.reduce((a, z) => a + Math.max(0, z.target - z.delivered - z.planned), 0);
    return `<div style="display:flex;justify-content:space-between;align-items:baseline"><h3>What ${this._esc(t.name)} does to your plan</h3>${rows ? `<span class="${shortN ? "bad" : "ok"}" style="font-size:12px;font-weight:700">${shortN ? shortN + " pass" + (shortN > 1 ? "es" : "") + " short" : "Fits"}</span>` : ""}</div>
      <div class="sub" style="color:var(--sub)">This week, re-fit to its days and hours${pv.in_season ? "" : " (it's off season now, so this is what it would do)"}</div>
      <div class="wk">${bars}</div>
      <div style="margin-top:12px">${rows || `<div class="sub" style="color:var(--sub)">Add passes for your zones on the Plan tab to see the effect.</div>`}</div>
      <div class="sub" style="margin-top:10px;font-size:12px;color:var(--sub)">Lower-priority zones give up passes first. Tap “No restrictions” to go back to your own plan.</div>`;
  }
  async _saveProgram(program, template) {
    try {
      const r = await this._hass.connection.sendMessagePromise(Object.assign({ type: "watershed/save_restrictions" }, program ? { program } : {}, template ? { template } : {}));
      this._restr = Object.assign({}, this._restr, r);
    } catch (e) { alert(e && e.code === "unauthorized" ? "Only Home Assistant admins can change restrictions." : this._wsErr(e)); }
    this._renderBody(); this._loadRPreview(); this._refresh(); this._planAt = 0;
  }
  _wireRestrictions() {
    const body = this.shadowRoot.getElementById("body"); if (!body || !this._restr) return;
    const prog = this._restr.program;
    body.querySelectorAll("[data-tier]").forEach((el) => {
      const act = async () => {
        const id = el.dataset.tier || null; this._rSel = id || this._rSel;
        try { const r = await this._hass.connection.sendMessagePromise({ type: "watershed/set_tier", tier: id }); this._restr = Object.assign({}, this._restr, r); }
        catch (e) { alert(e && e.code === "unauthorized" ? "Only Home Assistant admins can change restrictions." : this._wsErr(e)); }
        this._renderBody(); this._loadRPreview(); this._refresh(); this._planAt = 0;
      };
      el.addEventListener("click", (e) => { if (!e.target.closest("[data-tedit]")) act(); });
      el.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); act(); } });
      el.addEventListener("mouseenter", () => { const id = el.dataset.tier; if (id && id !== this._rSel) { this._rSel = id; this._rPrev = null; const b = this.shadowRoot.getElementById("rprev"); if (b) b.innerHTML = this._rPreviewInner(); this._loadRPreview(); } });
    });
    body.querySelectorAll("[data-tedit]").forEach((b) => b.addEventListener("click", (e) => { e.stopPropagation(); this._openTierEditor(b.dataset.tedit); }));
    body.querySelector("#radd").addEventListener("click", () => this._openTierEditor(null));
    body.querySelector("#rexp").addEventListener("click", () => this._exportTiers());
    body.querySelector("#rimp").addEventListener("click", () => this._importTiers());
    body.querySelector("#rtpl").addEventListener("change", (e) => {
      const id = e.target.value; if (!id) return;
      if (prog.tiers.length && !confirm("Replace your current tiers with this template? You can edit them afterwards.")) { e.target.value = ""; return; }
      this._saveProgram(null, id);
    });
    body.querySelectorAll("[data-par]").forEach((b) => b.addEventListener("click", () => this._saveProgram(Object.assign({}, prog, { address_parity: b.dataset.par }))));
    const sset = body.querySelector("#sset"); if (sset) sset.addEventListener("click", () => this._saveProgram(Object.assign({}, prog, { season: { start: "05-01", end: "09-30" } })));
    const snone = body.querySelector("#snone"); if (snone) snone.addEventListener("click", () => this._saveProgram(Object.assign({}, prog, { season: null })));
    ["sstart", "send"].forEach((id) => { const x = body.querySelector("#" + id); if (x) x.addEventListener("change", () => {
      const a = body.querySelector("#sstart").value.trim(), z = body.querySelector("#send").value.trim();
      if (!/^\d{1,2}-\d{1,2}$/.test(a) || !/^\d{1,2}-\d{1,2}$/.test(z)) { alert("Use month-day, like 05-01."); return; }
      this._saveProgram(Object.assign({}, prog, { season: { start: a, end: z } }));
    }); });
  }
  /* Tier editor: everything a town's level can say, in plain controls. */
  _openTierEditor(id) {
    const prog = this._restr.program, t = prog.tiers.find((x) => x.id === id);
    this._tedit = t ? JSON.parse(JSON.stringify(t)) : { id: null, name: `Level ${prog.tiers.length + 1}`, color: ["#5fbf2f", "#E9D45B", "#E0A33C", "#F07C82"][prog.tiers.length % 4], note: "", days: "address", weekdays: [], windows: [{ start: "18:00", end: "21:00" }], manual: "follow", max_passes_per_day: null };
    this._renderTierEditor();
  }
  _renderTierEditor() {
    const r = this.shadowRoot; let m = r.getElementById("tedit"); const t = this._tedit;
    if (!t) { if (m) m.remove(); return; }
    if (!m) { m = document.createElement("div"); m.id = "tedit"; m.className = "modal"; r.appendChild(m); }
    const COLORS = ["#5fbf2f", "#35D0A5", "#4FA8E8", "#E9D45B", "#E0A33C", "#F07C82", "#B98CF0"];
    const DAYSOPT = [["any", "Any day"], ["address", "By address"], ["odd", "Odd dates"], ["even", "Even dates"], ["weekdays", "Weekdays"], ["none", "No watering"]];
    const wdOn = new Set(t.weekdays);
    m.innerHTML = `<div class="sheet" style="width:min(640px,100%)" role="dialog" aria-label="Edit tier">
      <div style="display:flex;justify-content:space-between;align-items:center"><div style="font-size:18px;font-weight:700">${t.id ? "Edit tier" : "New tier"}</div><button class="xbtn ghost sm" data-x>✕</button></div>
      <div class="field"><span class="lbl">Name</span><input id="te_name" value="${this._esc(t.name)}" maxlength="60"></div>
      <div class="field"><span class="lbl">Colour</span><div style="display:flex;gap:8px">${COLORS.map((c) => `<button data-col="${c}" aria-label="${c}" style="width:26px;height:26px;border-radius:7px;background:${c};border:2px solid ${t.color.toLowerCase() === c.toLowerCase() ? "#E8EEF2" : "transparent"};cursor:pointer"></button>`).join("")}</div></div>
      <div class="field"><span class="lbl">Days sprinklers may run</span><div class="xseg" style="flex-wrap:wrap">${DAYSOPT.map(([v, l]) => `<button class="${t.days === v ? "on" : ""}" data-days="${v}">${l}</button>`).join("")}</div>
        ${t.days === "weekdays" ? `<div class="days" style="margin-top:8px;gap:5px">${DAY_KEYS.map((k, i) => `<i class="${wdOn.has(i) ? "y " + k : ""}" data-twd="${i}" style="width:28px;height:28px;font-size:11px;cursor:pointer">${"MTWTFSS"[i]}</i>`).join("")}</div>` : ""}
        ${t.days === "address" ? `<div class="sub" style="margin-top:6px">Odd-numbered addresses on odd dates, even on even. Set yours on the Restrictions page.</div>` : ""}</div>
      ${t.days === "none" ? "" : `<div class="field"><span class="lbl">Hours</span><div class="wlist">${t.windows.map((w, i) => `<div class="wrow"><input type="time" data-tws="${i}" value="${w.start}"><span class="muted">to</span><input type="time" data-twe="${i}" value="${w.end}"><button class="xbtn ghost sm" data-twdel="${i}" aria-label="Remove">✕</button></div>`).join("") || `<div class="sub">Any time (your plan's own windows)</div>`}</div>
        <button class="xbtn sm" data-twadd style="margin-top:6px;align-self:flex-start">＋ Add hours</button></div>
      <div class="field"><span class="lbl">Most passes per zone per day (optional)</span><input type="number" id="te_cap" min="1" max="20" value="${t.max_passes_per_day || ""}" placeholder="no limit" style="width:110px"></div>`}
      <div class="field"><span class="lbl">Manual runs</span><div class="xseg">${[["follow", "Same rules"], ["blocked", "Not allowed"], ["any", "Always allowed"]].map(([v, l]) => `<button class="${t.manual === v ? "on" : ""}" data-man="${v}">${l}</button>`).join("")}</div></div>
      <div class="field"><span class="lbl">Note (from the notice, optional)</span><input id="te_note" value="${this._esc(t.note)}" maxlength="200"></div>
      <div class="mfoot" style="display:flex;justify-content:space-between;margin-top:16px">${t.id ? `<button class="xbtn stop" data-del>Delete tier</button>` : "<span></span>"}
        <div style="display:flex;gap:10px"><button class="xbtn" data-x>Cancel</button><button class="xbtn go" data-save>Save tier</button></div></div></div>`;
    const keep = () => { t.name = m.querySelector("#te_name").value; t.note = m.querySelector("#te_note").value; const c = m.querySelector("#te_cap"); if (c) t.max_passes_per_day = parseInt(c.value, 10) || null; };
    const re = () => { keep(); this._renderTierEditor(); };
    m.onclick = (e) => { if (e.target === m) { this._tedit = null; this._renderTierEditor(); } };
    m.querySelectorAll("[data-x]").forEach((b) => b.addEventListener("click", () => { this._tedit = null; this._renderTierEditor(); }));
    m.querySelectorAll("[data-col]").forEach((b) => b.addEventListener("click", () => { t.color = b.dataset.col; re(); }));
    m.querySelectorAll("[data-days]").forEach((b) => b.addEventListener("click", () => { t.days = b.dataset.days; re(); }));
    m.querySelectorAll("[data-twd]").forEach((b) => b.addEventListener("click", () => { const i = +b.dataset.twd; const w = new Set(t.weekdays); w.has(i) ? w.delete(i) : w.add(i); t.weekdays = [...w].sort(); re(); }));
    m.querySelectorAll("[data-man]").forEach((b) => b.addEventListener("click", () => { t.manual = b.dataset.man; re(); }));
    m.querySelectorAll("[data-tws],[data-twe]").forEach((inp) => inp.addEventListener("change", () => { const i = +(inp.dataset.tws ?? inp.dataset.twe); t.windows[i][inp.dataset.tws != null ? "start" : "end"] = inp.value; }));
    m.querySelectorAll("[data-twdel]").forEach((b) => b.addEventListener("click", () => { t.windows.splice(+b.dataset.twdel, 1); re(); }));
    const add = m.querySelector("[data-twadd]"); if (add) add.addEventListener("click", () => { t.windows.push({ start: "06:00", end: "09:00" }); re(); });
    const del = m.querySelector("[data-del]"); if (del) del.addEventListener("click", () => {
      if (!confirm(`Delete ${t.name}?`)) return;
      const prog = this._restr.program; this._tedit = null; this._renderTierEditor();
      this._saveProgram(Object.assign({}, prog, { tiers: prog.tiers.filter((x) => x.id !== t.id) }));
    });
    m.querySelector("[data-save]").addEventListener("click", () => {
      keep();
      if (t.days !== "none" && t.windows.some((w) => this._hrs(w.end) <= this._hrs(w.start))) { alert("Each set of hours must end after it starts. Split overnight hours into two."); return; }
      const prog = this._restr.program, tiers = prog.tiers.slice();
      if (!t.id) { t.id = "t" + Date.now().toString(36); tiers.push(t); } else tiers[tiers.findIndex((x) => x.id === t.id)] = t;
      this._rSel = t.id; this._tedit = null; this._renderTierEditor();
      this._saveProgram(Object.assign({}, prog, { tiers }));
    });
  }

  /* ---------- conditions: HA entities that hold, skip, stop or change watering (see conditions.py) ---------- */
  async _cws(type, extra) { return this._hass.connection.sendMessagePromise(Object.assign({ type: "watershed/" + type }, extra || {})); }
  async _loadConditions(quiet) {
    try { this._cond = await this._cws("get_conditions"); this._condErr = null; this._condAt = Date.now(); }
    catch (e) { this._condErr = this._wsErr(e); }
    if (this._tab !== "conditions") return;
    if (quiet) this._patchConditions(); else this._renderBody();
  }
  _condAdminErr(e) { return e && e.code === "unauthorized" ? "Only Home Assistant admins can change conditions." : this._wsErr(e); }
  async _saveRules(rules) {
    try { this._cond = Object.assign({}, this._cond, await this._cws("save_conditions", { rules })); }
    catch (e) { alert(this._condAdminErr(e)); }
    this._renderBody(); this._refresh(); this._planAt = 0;
  }
  _zoneList() { return ((this._data && this._data.zones) || []).map((z) => ({ n: z.zone, name: this._zoneMeta(z.zone).name })); }
  _zonesText(zs) {
    if (zs === "all") return "all zones";
    return zs.map((n) => `${n} · ${this._esc(this._zoneMeta(n).name)}`).join(", ");   // goes into HTML (rule sentences)
  }
  _metricLabel(m) { return { rain_forecast: "forecast rain", rain_chance: "rain chance", rain_fell: "rain that fell", temperature: "the temperature", forecast_high: "today's high", wind: "wind", condition: "the forecast" }[m] || m; }
  _metricUnit(m) { return { rain_forecast: "in", rain_fell: "in", rain_chance: "%", temperature: "°F", forecast_high: "°F", wind: "mph" }[m] || ""; }
  _entName(id) {
    if (!id) return "no entity";
    const st = this._hass && this._hass.states && this._hass.states[id];
    return (st && st.attributes && st.attributes.friendly_name) || id;
  }
  _ruleSentence(r) {
    const b = (s) => `<b>${this._esc(s)}</b>`, t = r.test;
    let unit = r.kind === "weather" && r.metric ? this._metricUnit(r.metric) : "";
    if (!unit) { const st = this._hass && this._hass.states && this._hass.states[r.entity]; unit = (st && st.attributes && st.attributes.unit_of_measurement) || ""; }
    const v = (x) => `${x}${unit ? (unit === "%" || unit === "°F" ? "" : " ") + unit : ""}`;
    const subj = r.kind === "weather" && r.metric ? this._metricLabel(r.metric) : b(this._entName(r.entity));
    let test;
    if (t.op === "is" || t.op === "is_not") test = `${t.op === "is" ? "is" : "is not"} ${t.values.map((x) => b(x)).join(" or ") || b("…")}`;
    else if (t.op === "between") test = `is between ${b(v(t.value))} and ${b(v(t.value2))}`;
    else test = `is ${b((t.op === ">=" ? "≥ " : "≤ ") + v(t.value))}`;
    let when = `When ${subj} ${test}`;
    if (r.metric === "rain_forecast" || r.metric === "rain_chance") when += ` in the next ${b(r.window_h + " h")}${r.min_chance != null && r.metric === "rain_forecast" ? ` (chance ≥ ${r.min_chance}%)` : ""}`;
    if (r.metric === "rain_fell") when += ` in the last ${b(r.window_h + " h")}`;
    const zt = r.zones === "all" ? "all zones" : this._zonesText(r.zones);
    const act = { hold: `${b("Hold")} ${zt} while true`, skip_today: `${b("Skip today")} for ${zt}`, stop_now: `${b("Stop now")}, then hold ${b(r.hold_minutes + " min")} · ${zt}`,
      scale: `${b((r.amount >= 100 ? "+" : "") + Math.round(r.amount - 100) + "%")} watering for ${zt}`, add_passes: `${b("Add " + r.amount + " pass" + (r.amount === 1 ? "" : "es"))} for ${zt}` }[r.action];
    const cr = r.action === "skip_today" ? ` · ${{ carry: `passes ${b("carry forward")}`, watered: `rain ${b("counts as watered")}, up to ${r.credit.passes} pass${r.credit.passes === 1 ? "" : "es"}`, partly: `counts as ${b(r.credit.passes + " pass" + (r.credit.passes === 1 ? "" : "es"))}, the rest carries` }[r.credit.mode]}` : "";
    return `${when} → ${act}${cr}`;
  }
  _actionColor(a) { return { hold: "var(--blue)", stop_now: "var(--pink)", skip_today: "#B98CF0", scale: "var(--amber)", add_passes: "var(--amber)" }[a] || "var(--sub)"; }
  _nowChips(eff) {
    if (!eff) return "";
    const chips = [], j = (a) => a.map((x) => this._esc(x)).join(", ");
    if (eff.hold_all.length) chips.push(`<span class="xchip c-hold">Holding all zones · ${j(eff.hold_all)}</span>`);
    for (const [z, rs] of Object.entries(eff.hold_zones || {})) chips.push(`<span class="xchip c-hold">Holding ${this._esc(this._zoneMeta(+z).name)} · ${j(rs)}</span>`);
    if (eff.skip_all.length) chips.push(`<span class="xchip c-skip">All zones skipped today · ${j(eff.skip_all)}</span>`);
    for (const [z, rs] of Object.entries(eff.skip_zones || {})) chips.push(`<span class="xchip c-skip">${this._esc(this._zoneMeta(+z).name)} skipped today · ${j(rs)}</span>`);
    if (eff.scale !== 1) chips.push(`<span class="xchip c-tier" style="cursor:default">${eff.scale > 1 ? "+" : ""}${Math.round((eff.scale - 1) * 100)}% watering · ${j(eff.scale_reasons.map((x) => x.replace(/ \([^)]*\)$/, "")))}</span>`);
    for (const [z, n] of Object.entries(eff.add_passes || {})) chips.push(`<span class="xchip c-tier" style="cursor:default">+${n} pass${n === 1 ? "" : "es"} · ${z === "all" ? "all zones" : this._esc(this._zoneMeta(+z).name)}</span>`);
    return chips.join("") || `<span class="xchip c-idle" style="cursor:default">Nothing is changing watering</span>`;
  }
  _ruleCard(r) {
    const eff = (this._cond || {}).effect || {}, live = (eff.live || {})[r.id] || {}, rd = ((this._cond || {}).readings || {})[r.id] || {};
    const col = this._actionColor(r.action);
    return `<div class="rule ${live.active ? "active" : ""} ${r.enabled ? "" : "off"}" style="--k:${col}" data-rid="${r.id}"><span class="bar"></span>
      <div style="min-width:0"><div class="nm">${this._esc(r.name)}</div><div class="sent">${this._ruleSentence(r)}</div></div>
      <div class="live${live.active ? " dyn" : ""}" data-live="${r.id}" ${live.active ? `style="--dyn:${col}"` : ""}>${this._esc(live.text || "…")}<small>${this._esc(rd.note && live.active !== undefined ? rd.note + " · " + (live.why || "") : live.why || "")}</small></div>
      <span class="xseg mini"><button class="${r.enabled ? "" : "on"}" data-ron="0">Off</button><button class="${r.enabled ? "on" : ""}" data-ron="1">On</button></span>
      <button class="xbtn ghost sm" data-redit="${r.id}" aria-label="Edit ${this._esc(r.name)}">✎</button></div>`;
  }
  _conditionsPage() {
    if (!this._cond) { this._loadConditions(); return `<div class="ph"><div><h2>Conditions</h2><div class="sub">${this._condErr ? this._esc(this._condErr) : "Loading…"}</div></div></div>`; }
    const rules = this._cond.rules, by = (k) => rules.filter((r) => r.kind === k);
    const ents = (rs) => [...new Set(rs.map((r) => r.entity).filter(Boolean))].map((e) => `<b>${this._esc(this._entName(e))}</b> · ${this._esc(e)}`).join(" · ");
    const sec = (k, title, emptyText, emptyBtn, extra) => {
      const rs = by(k);
      return `<div class="card csec"><div class="sech"><div><h3>${title}</h3><div class="ent">${rs.length ? "Entity: " + ents(rs) : emptyText}</div></div>${emptyBtn}</div>
        ${rs.map((r) => this._ruleCard(r)).join("")}${extra || ""}</div>`;
    };
    const ctl = this._control();
    return `<div class="ph"><div><h2>Conditions</h2><div class="sub">Link what Home Assistant already knows to how Watershed waters. No automations or scripts.</div></div>
        <div class="phact"><button class="xbtn ghost sm" id="cimp">Import…</button><button class="xbtn ghost sm" id="cexp" ${rules.length ? "" : "disabled"}>Export</button>
        <button class="xbtn run" id="cadd">＋ Add sensor</button></div></div>
      ${ctl.enabled ? "" : `<div class="warn" style="margin-bottom:14px">Conditions are read and shown here, but they only change watering once watering control is on in the integration's options.</div>`}
      <div class="card cnow"><b style="font-size:13px">Right now</b><span id="cnow" style="display:contents">${this._nowChips(this._cond.effect)}</span>
        <span class="sub" style="flex:1;text-align:right">Restriction tiers always come first</span></div>
      ${sec("mower", "Mower", "No mower linked yet.", by("mower").length ? "" : `<button class="xbtn sm" data-pack="robot_mower">Link a mower</button>`,
        `<div class="future">Coming later: if the mower reports where it is, hold or reorder only the zones it's in.</div>`)}
      ${sec("weather", "Weather", "Uses your Home Assistant weather entity's forecast, and a rain gauge if you have one.", `<button class="xbtn sm" data-pack="weather_standard">${by("weather").length ? "Add standard rules" : "Load standard weather rules"}</button>`)}
      ${sec("sensor", "Sensors", "Any entity you add, linked only to Watershed actions.", `<div style="display:flex;gap:8px"><button class="xbtn sm" data-pack="moisture_probe">Moisture probe…</button><button class="xbtn sm" data-pack="yard_activity">Yard activity…</button></div>`,
        `<button class="cadd" id="cadd2"><b>＋ Add sensor</b> Pick any entity: a moisture probe, a door, a pool pump, a presence sensor…</button>`)}`;
  }
  _patchConditions() {
    const root = this.shadowRoot, c = this._cond; if (!c || this._tab !== "conditions") return;
    const now = root.getElementById("cnow"); if (now) now.innerHTML = this._nowChips(c.effect);
    for (const r of c.rules) {
      const card = root.querySelector(`[data-rid="${r.id}"]`); if (!card) continue;
      const fresh = document.createElement("div"); fresh.innerHTML = this._ruleCard(r);
      const nc = fresh.firstElementChild, ol = card.querySelector("[data-live]"), nl = nc.querySelector("[data-live]");
      card.className = nc.className; if (ol && nl) { ol.innerHTML = nl.innerHTML; ol.className = nl.className; ol.setAttribute("style", nl.getAttribute("style") || ""); }
    }
  }
  _wireConditions() {
    const body = this.shadowRoot.getElementById("body"); if (!body || !this._cond) return;
    const rules = this._cond.rules;
    body.querySelectorAll("[data-ron]").forEach((b) => b.addEventListener("click", () => {
      const id = b.closest("[data-rid]").dataset.rid, on = b.dataset.ron === "1";
      this._saveRules(rules.map((r) => r.id === id ? Object.assign({}, r, { enabled: on }) : r));
    }));
    body.querySelectorAll("[data-redit]").forEach((b) => b.addEventListener("click", () => this._openRuleEditor(rules.find((r) => r.id === b.dataset.redit))));
    ["cadd", "cadd2"].forEach((id) => { const b = body.querySelector("#" + id); if (b) b.addEventListener("click", () => this._openPicker("sensor", (ent) => this._newRuleFor(ent))); });
    body.querySelectorAll("[data-pack]").forEach((b) => b.addEventListener("click", () => this._openPack(b.dataset.pack)));
    body.querySelector("#cexp").addEventListener("click", async () => {
      try { this._download("watershed-conditions.json", await this._cws("export_conditions")); } catch (e) { alert(this._wsErr(e)); }
    });
    body.querySelector("#cimp").addEventListener("click", () => this._pickFile(async (text) => {
      try { const info = await this._cws("import_conditions", { doc: text }); this._openImport(text, info); } catch (e) { alert(this._condAdminErr(e)); }
    }));
  }
  _download(name, obj) {
    const blob = new Blob([JSON.stringify(obj, null, 2) + "\n"], { type: "application/json" });
    const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = name;
    this.shadowRoot.appendChild(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  }
  _pickFile(cb) {
    const inp = document.createElement("input"); inp.type = "file"; inp.accept = ".json,application/json"; inp.style.display = "none";
    inp.addEventListener("change", () => { const f = inp.files && inp.files[0]; if (f) f.text().then(cb); inp.remove(); });
    this.shadowRoot.appendChild(inp); inp.click();
  }
  _modal(id, html, onClose) {
    const r = this.shadowRoot; let m = r.getElementById(id);
    if (html == null) { if (m) { m.remove(); this._modalGone(m); } return null; }
    const fresh = !m;
    if (fresh) { m = document.createElement("div"); m.id = id; m.className = "modal"; m._back = r.activeElement || null; r.appendChild(m); }
    const close = () => { m.remove(); this._modalGone(m); if (onClose) onClose(); };
    m._close = close;
    m.innerHTML = html; m.onclick = (e) => { if (e.target === m) close(); };
    m.querySelectorAll("[data-x]").forEach((b) => b.addEventListener("click", close));
    // a dialog: screen readers treat the rest as inert; keyboard focus starts inside it
    const sh = m.querySelector("[role=dialog]"); if (sh) sh.setAttribute("aria-modal", "true");
    // (also after a re-render, which replaces the dialog's contents and drops focus)
    setTimeout(() => { if (!m.isConnected || m.contains(r.activeElement)) return;
      // on a touch screen, focus the dialog itself: focusing a text box would pop the keyboard over half of it
      if (window.matchMedia && matchMedia("(pointer:coarse)").matches && sh) { sh.tabIndex = -1; sh.focus({ preventScroll: true }); return; }
      const f = m.querySelector("input:not([type=hidden]):not([disabled]), select:not([disabled]), textarea, button:not([disabled]):not([data-x])") || m.querySelector("button"); if (f) f.focus({ preventScroll: true }); }, 0);
    return m;
  }
  // after a dialog closes, put keyboard focus back where it was
  _modalGone(m) { const b = m && m._back; if (b && b.isConnected && b.focus) b.focus({ preventScroll: true }); }

  /* --- entity picker: any entity, with the tests that fit it --- */
  async _openPicker(kind, onPick, onCancel) {
    this._pk = { kind, onPick, onCancel, q: "", list: null, sel: null };
    this._renderPicker(); this._pkSearch();
  }
  async _pkSearch() {
    const p = this._pk; if (!p) return;
    try { const r = await this._cws("find_entities", { kind: p.kind, query: p.q }); if (this._pk === p) { p.list = r.entities; if (!p.sel || !p.list.some((e) => e.entity_id === p.sel.entity_id)) p.sel = p.list[0] || null; } }
    catch (e) { p.list = []; p.err = this._wsErr(e); }
    if (this._pk === p) this._renderPicker(true);
  }
  _fitTests(e) {
    if (!e) return [];
    if (e.numeric) return ["is at least …", "is at most …", "is between … and …"];
    return ["is " + (e.states ? e.states.slice(0, 3).join(" / ") : "a state") + " …", "is not …"];
  }
  _renderPicker(keepSearch) {
    const p = this._pk; if (!p) { this._modal("cpick", null); return; }
    const tag = (e) => e.numeric ? "number" : e.states && e.states.length === 2 && e.states.includes("on") ? "on / off" : "states";
    const items = p.list == null ? `<div class="sub" style="padding:12px">Searching…</div>` : p.list.length ? p.list.map((e) => `<div class="it ${p.sel && p.sel.entity_id === e.entity_id ? "on" : ""}" data-pe="${this._esc(e.entity_id)}"><span class="t">${tag(e)}</span>
        <div style="min-width:0"><div style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${this._esc(e.name)}</div><span class="id">${this._esc(e.entity_id)}</span></div><span class="val">${this._esc(e.state)}${e.unit ? " " + this._esc(e.unit) : ""}</span></div>`).join("")
      : `<div class="sub" style="padding:12px">${p.err ? this._esc(p.err) : "No matching entities."}</div>`;
    const s = p.sel;
    const side = s ? `<div style="font-weight:700">${this._esc(s.name)}</div><div class="sub" style="margin-top:2px">${tag(s) === "number" ? "Number" : "State"}${s.unit ? " · unit " + this._esc(s.unit) : ""} · now ${this._esc(s.state)}</div>
        <div class="lbl">Tests that fit</div><ul class="fit">${this._fitTests(s).map((t) => `<li>${this._esc(t)}</li>`).join("")}</ul>
        <div class="mfoot"><button class="xbtn go" data-use style="margin-top:14px;width:100%">Use this entity</button></div>` : `<div class="sub">Pick an entity on the left.</div>`;
    const title = { sensor: "Add sensor", mower: "Pick the mower", weather: "Pick a weather entity", tracker: "Pick the RTK mower or receiver" }[p.kind];
    const m = this._modal("cpick", `<div class="sheet" style="width:min(820px,100%)" role="dialog" aria-label="${title}">
      <div style="display:flex;justify-content:space-between;align-items:flex-start"><div><div style="font-size:18px;font-weight:700">${title}</div><div class="sub" style="margin-top:2px">Pick any Home Assistant entity. Watershed offers only the tests that fit it.</div></div><button class="xbtn ghost sm" data-x>✕</button></div>
      <input id="pkq" class="search" placeholder="Search by name or entity id" value="${this._esc(p.q)}" autocomplete="off">
      <div class="cols"><div class="list">${items}</div><div>${side}</div></div></div>`, () => { this._pk = null; if (p.onCancel) p.onCancel(); });
    const q = m.querySelector("#pkq");
    if (keepSearch && this._pkFocus) { q.focus(); q.setSelectionRange(q.value.length, q.value.length); }
    q.addEventListener("input", () => { p.q = q.value; this._pkFocus = true; clearTimeout(this._pkT); this._pkT = setTimeout(() => this._pkSearch(), 250); });
    m.querySelectorAll("[data-pe]").forEach((el) => el.addEventListener("click", () => { p.sel = p.list.find((e) => e.entity_id === el.dataset.pe); this._pkFocus = false; this._renderPicker(); }));
    const use = m.querySelector("[data-use]"); if (use) use.addEventListener("click", () => { const sel = p.sel; this._pk = null; this._modal("cpick", null); p.onPick(sel); });
  }
  _newRuleFor(e) {
    const num = e.numeric, v = parseFloat(e.state);
    const kind = e.domain === "lawn_mower" ? "mower" : "sensor";
    const test = num ? { op: ">=", value: isNaN(v) ? 0 : v } : { op: "is", values: [e.domain === "lawn_mower" ? "mowing" : e.states && e.states.includes("on") ? "on" : e.state] };
    this._openRuleEditor({ id: "", name: e.name, kind, entity: e.entity_id, attribute: null, metric: null, window_h: 24, min_chance: null, test,
      action: kind === "mower" ? "hold" : num ? "skip_today" : "hold", amount: 1, hold_minutes: 10, zones: "all", credit: { mode: "carry", passes: 1 }, if_unavailable: "ignore", enabled: true }, e);
  }

  /* --- rule editor: one sentence, with a live check against current state --- */
  async _openRuleEditor(rule, info) {
    this._ced = { r: JSON.parse(JSON.stringify(rule)), isNew: !rule.id, info: info || null, check: null };
    this._renderRuleEditor();
    if (!info && rule.entity) { try { const r = await this._cws("find_entities", { entity: rule.entity }); if (this._ced) { this._ced.info = r.entities[0] || null; this._renderRuleEditor(); } } catch (e) { /* entity gone */ } }
    this._checkRule();
  }
  async _checkRule() {
    const c = this._ced; if (!c) return;
    clearTimeout(this._cedT);
    this._cedT = setTimeout(async () => {
      try { const r = await this._cws("check_rule", { rule: Object.assign({}, c.r, { id: c.r.id || "draft" }) }); if (this._ced === c) { c.check = r; const p = this.shadowRoot.getElementById("cprev"); if (p) p.innerHTML = this._cedPreview(); } }
      catch (e) { /* preview only */ }
    }, 300);
  }
  _cedPreview() {
    const c = this._ced, ch = c && c.check; if (!ch) return `Checking against what Home Assistant reports right now…`;
    const rd = ch.reading, lv = ch.live || {};
    if (!rd.available) return `Right now: <b>unavailable</b> → ${c.r.if_unavailable === "hold" ? "this rule would <b>hold watering</b>" : "this rule is ignored until it reports again"}.`;
    return `Right now: <b>${this._esc(lv.text)}</b>${rd.note ? ` (${this._esc(rd.note)})` : ""} → ${lv.active ? `this rule would be <b>${this._esc(lv.why)}</b>` : "this rule isn't active"}.`;
  }
  _renderRuleEditor() {
    const c = this._ced; if (!c) { this._modal("cedit", null); return; }
    const r = c.r, t = r.test, info = c.info, weather = r.kind === "weather";
    const seg = (key, opts, cur) => `<div class="xseg" style="flex-wrap:wrap">${opts.map(([v, l]) => `<button class="${String(cur) === String(v) ? "on" : ""}" data-${key}="${v}">${l}</button>`).join("")}</div>`;
    const numeric = weather ? r.metric !== "condition" : !!(info ? info.numeric : t.op !== "is" && t.op !== "is_not");
    const unit = weather ? this._metricUnit(r.metric) : (info && info.unit) || "";
    let when;
    if (numeric) {
      when = `<span>${weather ? this._metricLabel(r.metric) : this._esc(this._entName(r.entity))} is</span>
        <select id="ce_op">${[[">=", "at least"], ["<=", "at most"], ["between", "between"]].map(([v, l]) => `<option value="${v}" ${t.op === v ? "selected" : ""}>${l}</option>`).join("")}</select>
        <span class="in"><input type="number" step="any" id="ce_v" value="${t.value ?? 0}" style="width:70px"> ${this._esc(unit)}</span>
        ${t.op === "between" ? `<span>and</span><span class="in"><input type="number" step="any" id="ce_v2" value="${t.value2 ?? t.value ?? 0}" style="width:70px"> ${this._esc(unit)}</span>` : ""}
        ${r.metric === "rain_forecast" || r.metric === "rain_chance" ? `<span>within the next</span><span class="in"><input type="number" id="ce_win" min="1" max="168" value="${r.window_h}" style="width:56px"> h</span>` : ""}
        ${r.metric === "rain_fell" ? `<span>in the last</span><span class="in"><input type="number" id="ce_win" min="1" max="168" value="${r.window_h}" style="width:56px"> h</span>` : ""}
        ${r.metric === "rain_forecast" ? `<span>and the chance is at least</span><span class="in"><input type="number" id="ce_ch" min="0" max="100" value="${r.min_chance ?? 0}" style="width:56px"> %</span>` : ""}`;
    } else {
      const states = weather ? ["rainy", "pouring", "lightning-rainy", "snowy", "hail", "windy"] : (info && info.states) || [];
      const vals = new Set(t.values || []);
      when = `<span>${weather ? "the forecast" : this._esc(this._entName(r.entity))}</span>
        <select id="ce_op">${[["is", "is"], ["is_not", "is not"]].map(([v, l]) => `<option value="${v}" ${t.op === v ? "selected" : ""}>${l}</option>`).join("")}</select>
        ${states.length ? `<span class="zchips">${[...new Set([...states, ...vals])].map((s) => `<button class="${vals.has(s) ? "on" : ""}" data-cst="${this._esc(s)}">${this._esc(s)}</button>`).join("")}</span>`
          : `<span class="in"><input id="ce_vals" value="${this._esc((t.values || []).join(", "))}" placeholder="state, another state" style="width:200px"></span>`}`;
    }
    const zones = this._zoneList(), zon = r.zones === "all" ? null : new Set(r.zones);
    const zchips = `<span class="zchips"><button class="${r.zones === "all" ? "on" : ""}" data-czall>All zones</button>${zones.map((z) => `<button class="${zon && zon.has(z.n) ? "on" : ""}" data-cz="${z.n}">${z.n} · ${this._esc(z.name)}</button>`).join("")}</span>`;
    const ent = `<div class="ent"><span class="t">${this._esc(r.kind)}</span><div style="flex:1;min-width:0"><b>${this._esc(this._entName(r.entity))}</b> <span class="sub">${this._esc(r.entity || "none picked")}</span></div><button class="xbtn ghost sm" data-cent>Change ▾</button></div>`;
    const m = this._modal("cedit", `<div class="sheet" style="width:min(720px,100%)" role="dialog" aria-label="Edit rule">
      <div style="display:flex;justify-content:space-between;align-items:center"><div style="font-size:18px;font-weight:700">${c.isNew ? "New rule" : "Edit rule"}</div><button class="xbtn ghost sm" data-x>✕</button></div>
      <div class="lbl">Name</div><input id="ce_name" value="${this._esc(r.name)}" maxlength="60" style="width:100%;box-sizing:border-box">
      <div class="lbl">Entity</div>${ent}
      <div class="lbl">When</div>
      ${weather ? `<div style="margin-bottom:10px">${seg("cmet", [["rain_forecast", "Forecast rain"], ["rain_chance", "Rain chance"], ["rain_fell", "Rain fell"], ["temperature", "Temperature"], ["forecast_high", "Today's high"], ["wind", "Wind"], ["condition", "Condition"]], r.metric)}</div>` : ""}
      <div class="sentence">${when}</div>
      <div class="cprev" id="cprev">${this._cedPreview()}</div>
      <div class="lbl">Then</div>
      ${seg("cact", [["hold", "Hold"], ["skip_today", "Skip today"], ["stop_now", "Stop now"], ["scale", "Scale amount"], ["add_passes", "Add passes"]], r.action)}
      ${r.action === "scale" ? `<div class="sentence" style="margin-top:8px"><span>Water</span><span class="in"><input type="number" id="ce_amt" min="0" max="300" step="5" value="${r.amount}" style="width:64px"> %</span><span class="sub">of the plan's passes while true (70 = 30% less, 130 = 30% more)</span></div>` : ""}
      ${r.action === "add_passes" ? `<div class="sentence" style="margin-top:8px"><span>Add</span><span class="in"><input type="number" id="ce_amt" min="1" max="10" value="${r.amount}" style="width:56px"></span><span>pass(es) this period while true</span></div>` : ""}
      ${r.action === "stop_now" ? `<div class="sentence" style="margin-top:8px"><span>Stop whatever is running, then hold for</span><span class="in"><input type="number" id="ce_hold" min="0" max="240" value="${r.hold_minutes}" style="width:56px"> min</span></div>` : ""}
      <div class="lbl">Zones</div>${zchips}
      ${r.action === "skip_today" ? `<div class="lbl">Skipped watering</div>${seg("ccr", [["carry", "Carry forward"], ["watered", "Counts as watered"], ["partly", "Partly"]], r.credit.mode)}
        ${r.credit.mode === "carry" ? `<div class="sub" style="margin-top:6px">The skipped passes stay owed and the plan fits them into later allowed days.</div>`
          : `<div class="sentence" style="margin-top:8px"><span>${r.credit.mode === "watered" ? "Counts as up to" : "Counts as"}</span><span class="in"><input type="number" id="ce_crp" min="0" max="20" value="${r.credit.passes}" style="width:56px"></span><span>pass(es); anything more owed carries forward.</span></div>
          <div class="sub" style="margin-top:4px">After the spring catch-cup test, Watershed can work this out from the rain depth.</div>`}` : ""}
      <div class="row2"><div><div class="lbl">If the entity is unavailable</div>${seg("cun", [["ignore", "Ignore the rule"], ["hold", "Hold watering"]], r.if_unavailable)}</div>
        <div><div class="lbl">Rule</div>${seg("cen", [["0", "Off"], ["1", "On"]], r.enabled ? "1" : "0")}</div></div>
      <div class="mfoot" style="display:flex;justify-content:space-between;margin-top:18px">${c.isNew ? "<span></span>" : `<button class="xbtn stop" data-cdel>Delete rule</button>`}
        <div style="display:flex;gap:10px"><button class="xbtn" data-x>Cancel</button><button class="xbtn go" data-csave>Save rule</button></div></div></div>`, () => { this._ced = null; });
    const num = (id) => { const x = m.querySelector("#" + id); return x ? parseFloat(x.value) : null; };
    const keep = () => {
      r.name = m.querySelector("#ce_name").value || r.name;
      const op = m.querySelector("#ce_op"); if (op) t.op = op.value;
      if (t.op === "is" || t.op === "is_not") { const vs = m.querySelector("#ce_vals"); if (vs) t.values = vs.value.split(",").map((s) => s.trim()).filter(Boolean); t.values = t.values || []; }
      else { const v = num("ce_v"); if (v != null && !isNaN(v)) t.value = v; const v2 = num("ce_v2"); if (v2 != null && !isNaN(v2)) t.value2 = v2; }
      const w = num("ce_win"); if (w) r.window_h = Math.round(w);
      const ch = m.querySelector("#ce_ch"); if (ch) r.min_chance = ch.value === "" ? null : parseFloat(ch.value);
      const a = num("ce_amt"); if (a != null && !isNaN(a)) r.amount = a;
      const h = num("ce_hold"); if (h != null && !isNaN(h)) r.hold_minutes = Math.round(h);
      const cp = num("ce_crp"); if (cp != null && !isNaN(cp)) r.credit.passes = Math.round(cp);
    };
    const re = () => { keep(); this._renderRuleEditor(); this._checkRule(); };
    m.querySelectorAll("input,select").forEach((x) => x.addEventListener("change", () => { keep(); if (x.id === "ce_op") this._fixOp(); if (x.tagName === "SELECT") re(); else this._checkRule(); }));
    m.querySelectorAll("[data-cmet]").forEach((b) => b.addEventListener("click", () => {
      keep(); if (r.metric === b.dataset.cmet) return; r.metric = b.dataset.cmet;
      const D = { rain_forecast: [">=", 0.25], rain_chance: [">=", 70], rain_fell: [">=", 0.25], temperature: ["<=", 35], forecast_high: [">=", 86], wind: [">=", 15] }[r.metric];
      r.test = D ? { op: D[0], value: D[1] } : { op: "is", values: ["rainy", "pouring"] };
      if (r.metric === "rain_fell" || r.metric === "rain_forecast") r.window_h = r.window_h || 24;
      this._renderRuleEditor(); this._checkRule(); }));
    m.querySelectorAll("[data-cact]").forEach((b) => b.addEventListener("click", () => { keep(); r.action = b.dataset.cact; if (r.action === "scale" && (r.amount < 10 || r.amount > 300)) r.amount = 130; if (r.action === "add_passes" && (r.amount < 1 || r.amount > 10)) r.amount = 1; this._renderRuleEditor(); this._checkRule(); }));
    m.querySelectorAll("[data-ccr]").forEach((b) => b.addEventListener("click", () => { keep(); r.credit.mode = b.dataset.ccr; re(); }));
    m.querySelectorAll("[data-cun]").forEach((b) => b.addEventListener("click", () => { keep(); r.if_unavailable = b.dataset.cun; re(); }));
    m.querySelectorAll("[data-cen]").forEach((b) => b.addEventListener("click", () => { keep(); r.enabled = b.dataset.cen === "1"; re(); }));
    m.querySelectorAll("[data-cst]").forEach((b) => b.addEventListener("click", () => { keep(); const v = new Set(t.values || []); v.has(b.dataset.cst) ? v.delete(b.dataset.cst) : v.add(b.dataset.cst); t.values = [...v]; re(); }));
    m.querySelector("[data-czall]").addEventListener("click", () => { keep(); r.zones = "all"; re(); });
    m.querySelectorAll("[data-cz]").forEach((b) => b.addEventListener("click", () => { keep(); const n = +b.dataset.cz, s = new Set(r.zones === "all" ? [] : r.zones); s.has(n) ? s.delete(n) : s.add(n); r.zones = s.size ? [...s].sort((a, b) => a - b) : "all"; re(); }));
    m.querySelector("[data-cent]").addEventListener("click", () => {
      keep(); const saved = this._ced; this._modal("cedit", null);
      const back = () => { this._ced = saved; this._renderRuleEditor(); this._checkRule(); };
      this._openPicker(r.kind === "weather" ? "weather" : r.kind, (e) => { r.entity = e.entity_id; saved.info = e; if (r.kind !== "weather") r.test = this._newTestFor(e, r.test); back(); }, back);
    });
    const del = m.querySelector("[data-cdel]"); if (del) del.addEventListener("click", () => {
      if (!confirm(`Delete ${r.name}?`)) return;
      this._ced = null; this._modal("cedit", null); this._saveRules(this._cond.rules.filter((x) => x.id !== r.id));
    });
    m.querySelector("[data-csave]").addEventListener("click", () => {
      keep();
      if (!r.entity) { alert("Pick an entity for this rule."); return; }
      if ((t.op === "is" || t.op === "is_not") && !(t.values || []).length) { alert("Pick at least one state."); return; }
      const rules = this._cond.rules.slice();
      if (c.isNew) { r.id = "c" + Date.now().toString(36); rules.push(r); } else rules[rules.findIndex((x) => x.id === r.id)] = r;
      this._ced = null; this._modal("cedit", null); this._saveRules(rules);
    });
  }
  _fixOp() {
    const c = this._ced, r = c.r, t = r.test;
    const numeric = r.kind === "weather" ? r.metric !== "condition" : !!(c.info ? c.info.numeric : !(t.op === "is" || t.op === "is_not"));
    if (numeric && (t.op === "is" || t.op === "is_not")) r.test = { op: ">=", value: 0 };
    if (!numeric && !(t.op === "is" || t.op === "is_not")) r.test = { op: "is", values: [] };
  }
  _newTestFor(e, old) {
    if (e.numeric) return old.op === "is" || old.op === "is_not" ? { op: ">=", value: parseFloat(e.state) || 0 } : old;
    return old.op === "is" || old.op === "is_not" ? { op: old.op, values: [] } : { op: "is", values: [] };
  }

  /* --- starter packs: research-based defaults; map your entities, then edit --- */
  async _openPack(id) {
    const pack = ((this._cond || {}).packs || []).find((p) => p.id === id); if (!pack) return;
    this._pkl = { pack, map: {}, opt: { soil: "loam", zone: "" }, lists: {}, err: null };
    this._renderPack();
    const kindFor = (role) => role === "weather" ? "weather" : role === "mower" ? "mower" : "sensor";
    for (const role of Object.keys(pack.roles)) {
      try { const r = await this._cws("find_entities", { kind: kindFor(role) }); if (this._pkl) this._pkl.lists[role] = role === "weather" ? r.entities.filter((e) => e.domain === "weather") : r.entities; }
      catch (e) { if (this._pkl) this._pkl.lists[role] = []; }
      if (this._pkl) {
        const l = this._pkl.lists[role] || [], guess = { weather: (e) => e.domain === "weather", mower: (e) => e.domain === "lawn_mower",
          rain_gauge: (e) => /rain/i.test(e.entity_id + e.name) && /24|today|daily/i.test(e.entity_id + e.name), rain_week: (e) => /rain/i.test(e.entity_id + e.name) && /7|week/i.test(e.entity_id + e.name),
          moisture: (e) => e.device_class === "moisture" || /moist/i.test(e.entity_id), presence: (e) => ["motion", "occupancy", "presence"].includes(e.device_class) }[role];
        const g = guess && l.find(guess); if (g && !(role in this._pkl.map)) this._pkl.map[role] = g.entity_id;
      }
    }
    this._renderPack();
  }
  _renderPack() {
    const p = this._pkl; if (!p) { this._modal("cpack", null); return; }
    const soils = (this._cond || {}).soils || {}, SOILN = { loamy_sand: "Loamy sand", sandy_loam: "Sandy loam", loam: "Loam", silt_loam: "Silt loam", clay_loam: "Clay loam" };
    const roleRow = ([role, label]) => { const l = p.lists[role];
      return `<div class="field"><span class="lbl">${this._esc(label)}</span>${l == null ? `<span class="sub">Looking…</span>` : `<select data-prole="${role}"><option value="">${/optional/.test(label) ? "None (skip those rules)" : "Pick one…"}</option>${l.map((e) => `<option value="${this._esc(e.entity_id)}" ${p.map[role] === e.entity_id ? "selected" : ""}>${this._esc(e.name)} · ${this._esc(e.entity_id)}${e.unit ? " (" + this._esc(e.state) + " " + this._esc(e.unit) + ")" : ""}</option>`).join("")}</select>`}</div>`; };
    const desc = { weather_standard: "Seven rules from irrigation guidance: skip after ≥ 0.25 in of rain or ≥ 1 in in a week, skip when ≥ 0.25 in is forecast at ≥ 70% chance, hold at ≤ 35 °F or ≥ 15 mph wind, 30% less on days under 77 °F and 30% more over 86 °F.",
      moisture_probe: "Skip the probe's zone when the soil is at field capacity for your soil type; add a pass when it's down to 60% of that. Calibrate the wet line about a day after a deep soak.",
      robot_mower: "Hold all watering while the mower is mowing or heading back to its dock.",
      yard_activity: "Stop the running zone when someone's in the yard, then hold 10 minutes. Starts switched off; turn it on when you're happy with the sensor." }[p.pack.id] || "";
    const opts = p.pack.options || {};
    const m = this._modal("cpack", `<div class="sheet" style="width:min(640px,100%)" role="dialog" aria-label="${this._esc(p.pack.label)}">
      <div style="display:flex;justify-content:space-between;align-items:center"><div style="font-size:18px;font-weight:700">${this._esc(p.pack.label)}</div><button class="xbtn ghost sm" data-x>✕</button></div>
      <div class="sub" style="margin-top:4px;line-height:1.5">${this._esc(desc)}</div>
      ${Object.entries(p.pack.roles).map(roleRow).join("")}
      ${opts.zone ? `<div class="field"><span class="lbl">${this._esc(opts.zone)}</span><select data-popt="zone"><option value="">All zones</option>${this._zoneList().map((z) => `<option value="${z.n}" ${String(p.opt.zone) === String(z.n) ? "selected" : ""}>${z.n} · ${this._esc(z.name)}</option>`).join("")}</select></div>` : ""}
      ${opts.soil ? `<div class="field"><span class="lbl">${this._esc(opts.soil)} (sets the wet line: field capacity)</span><select data-popt="soil">${Object.entries(soils).map(([k, fc]) => `<option value="${k}" ${p.opt.soil === k ? "selected" : ""}>${SOILN[k] || k} · ${fc}%</option>`).join("")}</select></div>` : ""}
      ${p.err ? `<div class="warn" style="margin-top:12px">${this._esc(p.err)}</div>` : ""}
      <div class="sub" style="margin-top:12px">The rules are added to your list; edit or switch off any of them afterwards.</div>
      <div class="mfoot" style="display:flex;justify-content:flex-end;gap:10px;margin-top:16px"><button class="xbtn" data-x>Cancel</button><button class="xbtn go" data-pgo>Add rules</button></div></div>`, () => { this._pkl = null; });
    m.querySelectorAll("[data-prole]").forEach((s) => s.addEventListener("change", () => { p.map[s.dataset.prole] = s.value; }));
    m.querySelectorAll("[data-popt]").forEach((s) => s.addEventListener("change", () => { p.opt[s.dataset.popt] = s.value; }));
    m.querySelector("[data-pgo]").addEventListener("click", async () => {
      try { const r = await this._cws("load_pack", { pack: p.pack.id, mapping: p.map, options: p.opt }); this._cond = Object.assign({}, this._cond, r); this._pkl = null; this._modal("cpack", null); this._renderBody(); this._refresh(); this._planAt = 0; }
      catch (e) { p.err = this._condAdminErr(e); this._renderPack(); }
    });
  }

  /* --- import: map the shared file's roles onto your entities and zones --- */
  async _openImport(text, info) {
    const roles = info.roles || { entities: [], zones: [] };
    this._imp = { text, info, map: {}, replace: false, lists: {}, err: null };
    this._renderImport();
    for (const role of roles.entities) {
      const base = role.split(":")[0], kind = base === "weather" ? "weather" : base === "mower" ? "mower" : "sensor";
      try { const r = await this._cws("find_entities", { kind }); if (this._imp) this._imp.lists[role] = r.entities; } catch (e) { if (this._imp) this._imp.lists[role] = []; }
    }
    this._renderImport();
  }
  _renderImport() {
    const p = this._imp; if (!p) { this._modal("cimp", null); return; }
    const roles = p.info.roles || { entities: [], zones: [] }, names = (p.info.rules || []).map((r) => r.name).filter(Boolean);
    const label = (role) => { const [b, n] = role.split(":"); return ({ weather: "Weather entity", rain_gauge: "Rain gauge", mower: "Mower", sensor: "Sensor" }[b] || b) + (n ? " " + n : ""); };
    const m = this._modal("cimp", `<div class="sheet" style="width:min(640px,100%)" role="dialog" aria-label="Import conditions">
      <div style="display:flex;justify-content:space-between;align-items:center"><div style="font-size:18px;font-weight:700">Import conditions</div><button class="xbtn ghost sm" data-x>✕</button></div>
      <div class="sub" style="margin-top:4px">${names.length} rule${names.length === 1 ? "" : "s"}: ${this._esc(names.slice(0, 8).join(", "))}${names.length > 8 ? "…" : ""}. Shared files carry no entity names or zone numbers, so pick yours.</div>
      ${roles.entities.map((role) => { const l = p.lists[role]; return `<div class="field"><span class="lbl">${this._esc(label(role))}</span>${l == null ? `<span class="sub">Looking…</span>` : `<select data-irole="${this._esc(role)}"><option value="">None (skip its rules)</option>${l.map((e) => `<option value="${this._esc(e.entity_id)}" ${p.map[role] === e.entity_id ? "selected" : ""}>${this._esc(e.name)} · ${this._esc(e.entity_id)}</option>`).join("")}</select>`}</div>`; }).join("")}
      ${roles.zones.map((role) => `<div class="field"><span class="lbl">Zone ${this._esc(role.split(":")[1] || "")} in the file is your…</span><select data-irole="${this._esc(role)}"><option value="">None (drop it)</option>${this._zoneList().map((z) => `<option value="${z.n}" ${String(p.map[role]) === String(z.n) ? "selected" : ""}>${z.n} · ${this._esc(z.name)}</option>`).join("")}</select></div>`).join("")}
      <label class="chk" style="margin-top:12px"><input type="checkbox" id="ireplace" ${p.replace ? "checked" : ""}> Replace my current rules (otherwise they're added)</label>
      ${p.err ? `<div class="warn" style="margin-top:12px">${this._esc(p.err)}</div>` : ""}
      <div class="mfoot" style="display:flex;justify-content:flex-end;gap:10px;margin-top:16px"><button class="xbtn" data-x>Cancel</button><button class="xbtn go" data-igo>Import</button></div></div>`, () => { this._imp = null; });
    m.querySelectorAll("[data-irole]").forEach((s) => s.addEventListener("change", () => { p.map[s.dataset.irole] = /^zone:/.test(s.dataset.irole) ? (s.value ? +s.value : "") : s.value; }));
    m.querySelector("#ireplace").addEventListener("change", (e) => { p.replace = e.target.checked; });
    m.querySelector("[data-igo]").addEventListener("click", async () => {
      if (p.replace && this._cond.rules.length && !confirm("Replace all your current condition rules?")) return;
      try { const r = await this._cws("import_conditions", { doc: p.text, mapping: p.map, replace: p.replace }); this._cond = Object.assign({}, this._cond, r); this._imp = null; this._modal("cimp", null); this._renderBody(); this._refresh(); }
      catch (e) { p.err = this._condAdminErr(e); this._renderImport(); }
    });
  }

  /* --- restriction tiers: export / import (client-side; your address parity is never exported) --- */
  _exportTiers() {
    const prog = (this._restr || {}).program; if (!prog) return;
    const out = { watershed: "restrictions", schema: 1, season: prog.season || null, tiers: prog.tiers.map((t) => Object.assign({}, t)) };
    this._download("watershed-restrictions.json", out);
  }
  _importTiers() {
    this._pickFile((text) => {
      let doc; try { doc = JSON.parse(text); } catch (e) { alert("That file isn't valid JSON."); return; }
      if (!doc || doc.watershed !== "restrictions" || !Array.isArray(doc.tiers)) { alert("That isn't a Watershed restrictions file."); return; }
      const prog = this._restr.program;
      if (prog.tiers.length && !confirm(`Replace your ${prog.tiers.length} tier${prog.tiers.length === 1 ? "" : "s"} with the ${doc.tiers.length} in this file? Your address setting is kept.`)) return;
      this._saveProgram(Object.assign({}, prog, { tiers: doc.tiers, season: doc.season || null, active: null }));
    });
  }

  /* ---------- locating heads precisely: tape measure from reference points, or any RTK device (locate.py) ---------- */
  _refs() { if (!Array.isArray(this._map.refs)) this._map.refs = []; return this._map.refs; }
  _refTies() { if (!Array.isArray(this._map.refTies)) this._map.refTies = []; return this._map.refTies; }
  _nextRefName() {
    const used = new Set(this._refs().map((r) => r.name));
    for (let i = 0; i < 26; i++) { const n = String.fromCharCode(65 + i); if (!used.has(n)) return n; }
    return "R" + (this._refs().length + 1);
  }
  _drawRefs() {
    const L = window.L; if (!this._lRefs) this._lRefs = L.layerGroup().addTo(this._lmap);
    this._lRefs.clearLayers();
    const show = this._edit && this._sub === "heads";
    if (!show) return;
    const tool = this._headTool === "refs";
    for (const r of this._refs()) {
      const mk = L.marker([r.lat, r.lng], { draggable: tool, interactive: tool, icon: L.divIcon({ className: "", html: `<div class="refpt">${this._esc(r.name)}</div>`, iconSize: [20, 20], iconAnchor: [10, 10] }) }).addTo(this._lRefs);
      if (!tool) continue;
      mk.on("drag", (ev) => { const l = ev.target.getLatLng(); r.lat = +l.lat.toFixed(8); r.lng = +l.lng.toFixed(8); this._dirty = true; });
      mk.on("dragend", () => this._renderMapToolbar());
      mk.on("dblclick", (ev) => { L.DomEvent.stop(ev); this._deleteRef(r); });
      mk.on("click", (ev) => L.DomEvent.stop(ev));
    }
  }
  _deleteRef(r) {
    if (!confirm(`Remove reference point ${r.name}? Tape distances measured from it are kept on the heads but no longer used.`)) return;
    this._map.refs = this._refs().filter((x) => x !== r);
    this._map.refTies = this._refTies().filter((t) => t.a !== r.id && t.b !== r.id);
    this._dirty = true; this._redraw(); this._renderMapToolbar();
  }
  _fmtLen(m) {
    if (m == null || isNaN(m)) return "–";
    const inch = Math.abs(m) / 0.3048 * 12;
    if (inch < 0.5) return "less than ½ in";
    if (inch < 12) return (inch < 1 ? inch.toFixed(1) : Math.round(inch)) + " in";
    const ft = Math.floor(inch / 12), r = Math.round(inch - ft * 12);
    return r === 12 ? `${ft + 1} ft` : r ? `${ft} ft ${r} in` : `${ft} ft`;
  }

  /* The RTK device used for locating: any entity with a position (any brand of mower,
     or a handheld receiver). Older maps stored it as yarboEntity/yarboOffset. */
  _rtk() {
    if (!this._map.settings) this._map.settings = Object.assign({}, DEFAULT_SETTINGS);
    const st = this._map.settings;
    if (st.yarboEntity && !st.rtkEntity) { st.rtkEntity = st.yarboEntity; delete st.yarboEntity; }
    if (st.yarboOffset != null && st.rtkEntity) { st.rtkOffsets = Object.assign({}, st.rtkOffsets, { [st.rtkEntity]: st.yarboOffset }); delete st.yarboOffset; }
    return { entity: st.rtkEntity || null, fix: st.rtkFixEntity || null, offset: st.rtkEntity && st.rtkOffsets ? st.rtkOffsets[st.rtkEntity] ?? null : null };
  }
  _openLocate(tab) {
    const h = this._selHeadObj(); if (!h) return;
    this._loc = { head: h, tab: tab || (this._refs().length >= 2 ? "tape" : (this._rtk().entity ? "yarbo" : "tape")), res: null, track: null, trackRes: null, keep: null, guess: { lat: h.lat, lng: h.lng } };
    this._renderLocate();
    if (this._loc.tab === "tape") this._tapeSolve(); else this._trackPoll(true);
  }
  _closeLocate() { this._loc = null; clearInterval(this._trackT); this._trackT = null; this._modal("cloc", null); }
  _renderLocate() {
    const s = this._loc; if (!s) return;
    const h = s.head, title = h.zone != null ? `Locate head ${h.zone} · ${this._esc(this._zoneMeta(h.zone).name)}` : "Locate this head";
    const tabs = `<div class="xseg" style="margin-top:12px"><button data-ltab="tape" class="${s.tab === "tape" ? "on" : ""}">Tape measure</button><button data-ltab="yarbo" class="${s.tab === "yarbo" ? "on" : ""}">RTK mower or receiver</button></div>`;
    const body = s.tab === "tape" ? this._tapeBody() : this._rtkBody();
    const m = this._modal("cloc", `<div class="sheet" style="width:min(860px,100%)" role="dialog" aria-label="${title}">
      <div style="display:flex;justify-content:space-between;align-items:flex-start"><div><div style="font-size:18px;font-weight:700">${title}</div>
        <div class="sub" style="margin-top:2px">${h.located ? `Last located by ${h.located.method === "tape" ? "tape measure" : "RTK"} on ${this._esc(String(h.located.at).slice(0, 10))}.` : "Placed by hand on the map so far."}</div></div><button class="xbtn ghost sm" data-x>✕</button></div>
      ${tabs}<div class="lgrid">${body}</div></div>`, () => this._closeLocate());
    m.querySelectorAll("[data-ltab]").forEach((b) => b.addEventListener("click", () => { s.tab = b.dataset.ltab; this._renderLocate(); if (s.tab === "tape") this._tapeSolve(); else this._trackPoll(true); }));
    if (s.tab === "tape") this._wireTape(m); else this._wireRtk(m);
  }
  _locApply(ll, meta) {
    const s = this._loc, h = s.head;
    h.lat = +(+ll.lat).toFixed(8); h.lng = +(+ll.lng).toFixed(8);
    h.located = Object.assign({ at: new Date().toISOString() }, meta);
    this._dirty = true; this._closeLocate(); this._redraw(); this._renderMapToolbar(); this._saveMap();
  }

  /* SVG sketch of the solve in local metres around the head's map position. */
  _locSvg(items) {
    const W = 320, H = 260, pts = [];
    for (const it of items) for (const p of it.pts || (it.c ? [it.c] : [])) pts.push(p);
    if (!pts.length) pts.push([0, 0]);
    let minx = Math.min(...pts.map((p) => p[0])), maxx = Math.max(...pts.map((p) => p[0]));
    let miny = Math.min(...pts.map((p) => p[1])), maxy = Math.max(...pts.map((p) => p[1]));
    const span = Math.max(maxx - minx, maxy - miny, 2) * 1.2, cx = (minx + maxx) / 2, cy = (miny + maxy) / 2;
    const k = Math.min(W, H) / span, X = (x) => W / 2 + (x - cx) * k, Y = (y) => H / 2 - (y - cy) * k;
    let out = `<svg viewBox="0 0 ${W} ${H}" class="lsvg" role="img" aria-label="Sketch of the measurement">`;
    for (const it of items) {
      if (it.kind === "track") out += `<polyline points="${it.pts.map((p) => X(p[0]).toFixed(1) + "," + Y(p[1]).toFixed(1)).join(" ")}" fill="none" stroke="#5b6670" stroke-width="1.5"/>`;
      if (it.kind === "line") { const [ux, uy] = it.u, L = span; out += `<line x1="${X(it.c[0] - ux * L)}" y1="${Y(it.c[1] - uy * L)}" x2="${X(it.c[0] + ux * L)}" y2="${Y(it.c[1] + uy * L)}" stroke="${it.color}" stroke-width="1.5" ${it.dash ? 'stroke-dasharray="5 4"' : ""}/>`; }
      if (it.kind === "circle") out += `<circle cx="${X(it.c[0])}" cy="${Y(it.c[1])}" r="${Math.max(1, it.r * k)}" fill="none" stroke="#3d6d8f" stroke-width="1" stroke-dasharray="3 3"/>`;
      if (it.kind === "ref") out += `<rect x="${X(it.c[0]) - 7}" y="${Y(it.c[1]) - 7}" width="14" height="14" rx="3" fill="#e8eef2"/><text x="${X(it.c[0])}" y="${Y(it.c[1]) + 4}" text-anchor="middle" font-size="10" font-weight="700" fill="#0b1013">${this._esc(it.label)}</text>`;
      if (it.kind === "old") out += `<circle cx="${X(it.c[0])}" cy="${Y(it.c[1])}" r="6" fill="none" stroke="#8a96a0" stroke-width="1.5" stroke-dasharray="2 2"/>`;
      if (it.kind === "alt") out += `<circle cx="${X(it.c[0])}" cy="${Y(it.c[1])}" r="5" fill="none" stroke="#c9b6f5" stroke-width="1.5"/>`;
      if (it.kind === "new") out += `<circle cx="${X(it.c[0])}" cy="${Y(it.c[1])}" r="7" fill="var(--teal)" stroke="#0b1013" stroke-width="2"/>`;
    }
    const bar = [1, 2, 5, 10, 20, 50, 100].map((f) => f * 0.3048).find((v) => v * k > 50) || 30.48;
    out += `<line x1="12" y1="${H - 12}" x2="${12 + bar * k}" y2="${H - 12}" stroke="#8a96a0" stroke-width="2"/><text x="12" y="${H - 18}" font-size="10" fill="#8a96a0">${this._fmtLen(bar)}</text>`;
    return out + "</svg>";
  }

  /* --- tape measure --- */
  _tapeBody() {
    const s = this._loc, h = s.head, refs = this._refs(), ties = this._refTies(), tape = h.tape || {};
    if (refs.length < 2) {
      return `<div style="grid-column:1/-1"><div class="lsteps"><b>Measure from two or more fixed points.</b> House corners, a fence post or a driveway corner work well: anything you can hook a tape on that won't move.
        <ol><li>Add the points: close this, choose <b>Reference points</b> in the Heads toolbar, and tap or click each one on the map (as close as the map allows; the tape fixes the rest).</li>
        <li>Measure between the reference points once (catches a wrong reading later).</li><li>For each head, measure from two or three of them. Watershed works out where it is.</li></ol></div>
        <button class="xbtn go" data-addrefs>Add reference points on the map</button></div>`;
    }
    const pairs = []; for (let i = 0; i < refs.length; i++) for (let j = i + 1; j < refs.length; j++) pairs.push([refs[i], refs[j]]);
    const tieVal = (a, b) => { const t = ties.find((x) => (x.a === a.id && x.b === b.id) || (x.a === b.id && x.b === a.id)); return t ? t.d : ""; };
    const r = s.res;
    let result = `<div class="sub">Enter at least two distances.</div>`;
    if (r && r.ok) {
      result = `<div class="lres"><div><b>${this._fmtLen(r.moved_m)}</b> from where it is on the map now</div>
        <div class="sub">Readings agree to within ${this._fmtLen(r.worst_m)}.</div>
        ${r.warning ? `<div class="warn" style="margin-top:8px">${this._esc(r.warning)}</div>` : ""}
        ${r.note ? `<div class="sub" style="margin-top:6px">${this._esc(r.note)}</div>` : ""}
        ${r.other_side ? `<div class="sub" style="margin-top:6px">With these points the head could also be on the other side, ${this._fmtLen(r.other_side_m)} away (hollow purple). <button class="xbtn ghost sm" data-flip>It's on the other side</button></div>` : ""}</div>`;
    } else if (r && r.error) result = `<div class="sub">${this._esc(r.error)}</div>`;
    const sk = [];
    if (r && r.ok) {
      for (const ref of refs) { const p = r.local.refs[ref.id]; if (!p) continue; sk.push({ kind: "ref", c: p, label: ref.name });
        const d = (r.residuals.find((x) => x.a === ref.id && x.b === "_head") || {}).measured; if (d) sk.push({ kind: "circle", c: p, r: d }); }
      sk.push({ kind: "old", c: this._toLocalM({ lat: h.lat, lng: h.lng }, s.guess) });
      if (r.other_side) { const f = this._toLocalM(r.other_side, s.guess); sk.push({ kind: "alt", c: f }); }
      sk.push({ kind: "new", c: r.local.head });
    }
    return `<div><div class="lbl">From each reference point to this head</div>
        ${refs.map((ref) => `<div class="lrow"><span class="refpt sm">${this._esc(ref.name)}</span><input data-tape="${ref.id}" value="${this._esc(tape[ref.id] || "")}" placeholder="e.g. 23' 6&quot; or 7.2 m" inputmode="text" autocomplete="off"></div>`).join("")}
        <details ${ties.length ? "" : "open"} style="margin-top:14px"><summary class="lbl" style="display:list-item;cursor:pointer">Between reference points (measure once)</summary>
        ${pairs.map(([a, b]) => `<div class="lrow"><span class="refpt sm">${this._esc(a.name)}</span><span class="sub">to</span><span class="refpt sm">${this._esc(b.name)}</span><input data-tie="${a.id}|${b.id}" value="${this._esc(tieVal(a, b))}" placeholder="optional" autocomplete="off"></div>`).join("")}</details>
        <div class="sub" style="margin-top:10px">Hook the tape on the reference point and read it at the centre of the head's cap. Feet and inches (23' 6"), decimal feet or metres all work.</div></div>
      <div><div id="lsk">${sk.length ? this._locSvg(sk) : ""}</div>${result}
        <div class="mfoot" style="display:flex;justify-content:flex-end;gap:10px;margin-top:14px"><button class="xbtn" data-x2>Cancel</button><button class="xbtn go" data-tapply ${r && r.ok ? "" : "disabled"}>Move head here</button></div></div>`;
  }
  _toLocalM(ll, o) { const kx = M_PER_DEG * Math.cos(o.lat * Math.PI / 180); return [(ll.lng - o.lng) * kx, (ll.lat - o.lat) * M_PER_DEG]; }
  _wireTape(m, rightOnly) {
    const s = this._loc, h = s.head;
    const x2 = m.querySelector("[data-x2]"); if (x2) x2.addEventListener("click", () => this._closeLocate());
    const flip = m.querySelector("[data-flip]"); if (flip) flip.addEventListener("click", () => { s.guess = s.res.other_side; this._tapeSolve(true); });
    const ap = m.querySelector("[data-tapply]"); if (ap) ap.addEventListener("click", () => this._locApply(s.res.head, { method: "tape", worst_m: s.res.worst_m }));
    if (rightOnly) return;
    const add = m.querySelector("[data-addrefs]"); if (add) add.addEventListener("click", () => { this._closeLocate(); this._headTool = "refs"; this._applyMode(); this._renderMapToolbar(); this._redraw(); });
    m.querySelectorAll("[data-tape]").forEach((i) => i.addEventListener("input", () => { h.tape = Object.assign({}, h.tape, { [i.dataset.tape]: i.value.trim() }); this._dirty = true; this._tapeSolve(); }));
    m.querySelectorAll("[data-tie]").forEach((i) => i.addEventListener("input", () => {
      const [a, b] = i.dataset.tie.split("|"); const ties = this._refTies().filter((t) => !((t.a === a && t.b === b) || (t.a === b && t.b === a)));
      if (i.value.trim()) ties.push({ a, b, d: i.value.trim() }); this._map.refTies = ties; this._dirty = true; this._tapeSolve();
    }));
  }
  _tapeSolve(now) {
    const s = this._loc; if (!s || s.tab !== "tape") return;
    clearTimeout(this._tapeT);
    this._tapeT = setTimeout(async () => {
      const dist = Object.fromEntries(Object.entries(s.head.tape || {}).filter(([, v]) => v));
      if (Object.keys(dist).length < 2 || this._refs().length < 2) { s.res = null; this._refreshLocate(); return; }
      try { s.res = await this._cws("locate_tape", { refs: this._refs(), ties: this._refTies(), head: s.guess, distances: dist }); }
      catch (e) { s.res = { ok: false, error: this._wsErr(e) }; }
      this._refreshLocate();
    }, now ? 0 : 350);
  }
  /* Re-render the right-hand column only, so typing isn't interrupted. */
  _refreshLocate() {
    const s = this._loc; if (!s) return;
    const m = this.shadowRoot.getElementById("cloc"); if (!m) return;
    const tmp = document.createElement("div"); tmp.innerHTML = s.tab === "tape" ? this._tapeBody() : this._rtkBody();
    const grid = m.querySelector(".lgrid"); if (!grid || grid.children.length < 2 || tmp.children.length < 2) { this._renderLocate(); return; }
    const right = tmp.children[1];
    grid.replaceChild(right, grid.children[1]);
    if (s.tab === "tape") this._wireTape(right, true); else this._wireRtk(right, true);
  }

  /* --- RTK device: drive-over X-marks or stand-on averaging (any brand) --- */
  _rtkBody() {
    const s = this._loc, rtk = this._rtk(), st = s.track || {}, r = s.trackRes;
    const rec = st.recording;
    const fixes = Object.entries(st.fix_values || {});
    const keep = s.keep || new Set(fixes.filter(([v]) => /^(4|fix(ed)?|rtk[_ ]?fix(ed)?|rtk fixed)$/i.test(v)).map(([v]) => v));
    if (!s.keep && keep.size) s.keep = keep;
    const left = `<div><div class="lbl">Position entity</div>
        <div class="ent"><span class="t">RTK</span><div style="flex:1;min-width:0"><b>${this._esc(rtk.entity ? this._entName(rtk.entity) : "None picked")}</b> <span class="sub">${this._esc(rtk.entity || "")}</span></div><button class="xbtn ghost sm" data-ypick>${rtk.entity ? "Change" : "Pick"}</button></div>
        <div class="sub" style="margin-top:6px">Any entity Home Assistant has a latitude and longitude for: an RTK mower's tracker (Yarbo or any other brand), or a handheld RTK receiver reporting to Home Assistant.</div>
        <div class="lsteps"><ol>
          <li>Press <b>Start recording</b>. Home Assistant keeps recording while you switch to the mower's app.</li>
          <li><b>Mower:</b> drive it slowly across the head with the head under the middle of the robot, turn round and come back along the same line, then do the same again at about 90°. A third crossing (a ✱) makes it tighter.<br>
            <b>Handheld receiver:</b> hold the antenna still on the head for 20 seconds.</li>
          <li>Come back and press <b>Work it out</b>.</li></ol></div>
        <div style="display:flex;gap:8px;flex-wrap:wrap">${rec ? `<button class="xbtn stop" data-ystop>Stop recording</button>` : `<button class="xbtn run" data-ystart ${rtk.entity ? "" : "disabled"}>${st.count ? "Record again" : "Start recording"}</button>`}
          <button class="xbtn go" data-ysolve ${st.count > 5 ? "" : "disabled"}>Work it out</button></div>
        <div class="sub" style="margin-top:8px">${rec ? `Recording · ${st.count} points · ${st.seconds}s` : st.count ? `${st.count} points recorded (${st.seconds}s)` : "Nothing recorded yet."}${st.count && !st.has_accuracy ? " · the entity reports no accuracy, so every point is used" : ""}</div>
        ${fixes.length ? `<div class="lbl">Use points where ${this._esc(st.fix_attribute)} is</div><span class="zchips">${fixes.map(([v, n]) => `<button class="${keep.has(v) ? "on" : ""}" data-yfix="${this._esc(v)}">${this._esc(v)} · ${n}</button>`).join("")}</span>
          <div class="sub" style="margin-top:4px">Keep only RTK-fixed points (often 4 or "fixed"; 5 or "float" is not).</div>` : ""}
        <div class="lbl">RTK status entity <span class="sub" style="font-weight:400">(optional)</span></div>
        <div class="ent"><div style="flex:1;min-width:0">${rtk.fix ? `<b>${this._esc(this._entName(rtk.fix))}</b> <span class="sub">${this._esc(rtk.fix)}</span>` : `<span class="sub">${st.fix_attribute ? "Not needed: the position entity reports its own fix." : "Pick one if your device reports RTK fix as a separate sensor."}</span>`}</div>
          ${rtk.fix ? `<button class="xbtn ghost sm" data-yfixclr>Clear</button>` : ""}<button class="xbtn ghost sm" data-yfixpick>${rtk.fix ? "Change" : "Pick"}</button></div>
        ${rtk.offset != null ? `<div class="sub" style="margin-top:10px">Antenna offset learned for this device: ${this._fmtLen(rtk.offset)} ${rtk.offset >= 0 ? "left" : "right"} of centre (used for lines driven one way only).</div>` : ""}</div>`;
    let right = `<div class="sub">The sketch appears here after <b>Work it out</b>.</div>`;
    if (r) {
      const sk = [{ kind: "track", pts: r.track_local || [] }];
      for (const ln of r.lines_local || []) sk.push({ kind: "line", c: ln.c, u: ln.u, color: ln.both_ways ? "#5fd0a8" : "#e6b450", dash: !ln.both_ways });
      sk.push({ kind: "old", c: [0, 0] });
      if (r.ok) sk.push({ kind: "new", c: r.local });
      const q = { good: ["#5fd0a8", "Good"], fair: ["#e6b450", "Fair"], poor: ["#ff8fa3", "Poor: drive the passes again"] }[r.quality] || ["#8a96a0", ""];
      right = `${this._locSvg(sk)}${r.ok ? `<div class="lres"><div><b class="dyn" style="--dyn:${q[0]}">${q[1]}</b> · ${r.mode === "stand" ? `held still, points within ${this._fmtLen(r.spread_m)}` : `passes meet within ${this._fmtLen(r.spread_m)}`}</div>
          <div class="sub">${r.mode === "stand" ? `${r.points} points averaged · ` : `${r.lines} crossing line${r.lines === 1 ? "" : "s"} from ${r.passes} passes · `}${this._fmtLen(r.moved_m)} from where it is on the map now${r.dropped ? ` · ${r.dropped} points left out` : ""}</div>
          ${r.mode === "stand" || r.all_both_ways ? "" : `<div class="sub" style="margin-top:6px">Some lines were driven one way only (dashed)${rtk.offset != null ? "; corrected with the learned antenna offset" : ", so the antenna's offset from the robot's centre isn't cancelled. Drive each line both ways for the best result"}.</div>`}
          ${r.antenna_offset_m != null ? `<div class="sub" style="margin-top:6px">Antenna measured ${this._fmtLen(r.antenna_offset_m)} ${r.antenna_offset_m >= 0 ? "left" : "right"} of centre.</div>` : ""}</div>`
        : `<div class="warn" style="margin-top:8px">${this._esc(r.error)}</div>`}
        <div class="mfoot" style="display:flex;justify-content:flex-end;gap:10px;margin-top:14px"><button class="xbtn" data-x2>Cancel</button><button class="xbtn go" data-yapply ${r.ok && r.quality !== "poor" ? "" : "disabled"}>Move head here</button></div>`;
    }
    return left + `<div>${right}</div>`;
  }
  _wireRtk(m, rightOnly) {
    this._rtk();
    const s = this._loc, set = this._map.settings;
    const on = (sel, fn) => { const b = m.querySelector(sel); if (b) b.addEventListener("click", fn); };
    on("[data-x2]", () => this._closeLocate());
    on("[data-yapply]", () => {
      const r = s.trackRes;
      if (r.antenna_offset_m != null && r.all_both_ways && set.rtkEntity) set.rtkOffsets = Object.assign({}, set.rtkOffsets, { [set.rtkEntity]: r.antenna_offset_m });
      this._locApply(r.head, { method: "rtk", mode: r.mode, device: set.rtkEntity, spread_m: r.spread_m });
    });
    if (rightOnly) return;
    on("[data-ypick]", () => { this._modal("cloc", null); const back = () => { this._renderLocate(); this._trackPoll(true); };
      this._openPicker("tracker", (e) => { set.rtkEntity = e.entity_id; this._dirty = true; this._saveMap(); back(); }, back); });
    on("[data-yfixpick]", () => { this._modal("cloc", null); const back = () => { this._renderLocate(); this._trackPoll(true); };
      this._openPicker("sensor", (e) => { set.rtkFixEntity = e.entity_id; this._dirty = true; this._saveMap(); back(); }, back); });
    on("[data-yfixclr]", () => { delete set.rtkFixEntity; this._dirty = true; this._saveMap(); this._renderLocate(); });
    on("[data-ystart]", async () => { s.trackRes = null; await this._trackCmd("start"); });
    on("[data-ystop]", () => this._trackCmd("stop"));
    on("[data-ysolve]", () => this._trackSolve());
    m.querySelectorAll("[data-yfix]").forEach((b) => b.addEventListener("click", () => { const k = new Set(s.keep || []); k.has(b.dataset.yfix) ? k.delete(b.dataset.yfix) : k.add(b.dataset.yfix); s.keep = k; this._renderLocate(); }));
  }
  async _trackCmd(action) {
    const s = this._loc; if (!s) return;
    const rtk = this._rtk();
    try { s.track = await this._cws("track", Object.assign({ action, entity: rtk.entity }, rtk.fix ? { fix_entity: rtk.fix } : {})); }
    catch (e) { alert(e && e.code === "unauthorized" ? "Only Home Assistant admins can record a track." : this._wsErr(e)); }
    this._renderLocate(); this._trackPoll();
  }
  async _trackPoll(first) {
    const s = this._loc; if (!s || s.tab !== "yarbo") return;
    if (first) { try { s.track = await this._cws("track", { action: "status" }); } catch (e) { /* not admin */ } this._renderLocate(); }
    clearInterval(this._trackT);
    if (s.track && s.track.recording) this._trackT = setInterval(async () => {
      if (!this._loc || this._loc.tab !== "yarbo") { clearInterval(this._trackT); return; }
      try { this._loc.track = await this._cws("track", { action: "status" }); } catch (e) { return; }
      const el = this.shadowRoot.querySelector("#cloc .lgrid > div:first-child .sub[style*='margin-top:8px']");
      if (this._loc.track.recording && el) el.textContent = `Recording · ${this._loc.track.count} points · ${this._loc.track.seconds}s`;
      else { clearInterval(this._trackT); this._renderLocate(); }
    }, 2000);
  }
  async _trackSolve() {
    const s = this._loc; if (!s) return;
    const off = this._rtk().offset;
    try { s.trackRes = await this._cws("locate_track", Object.assign({ guess: s.guess }, s.keep && s.keep.size ? { keep: [...s.keep] } : {}, off != null ? { offset_m: off } : {})); }
    catch (e) { s.trackRes = { ok: false, error: this._wsErr(e) }; }
    this._renderLocate();
  }

  /* ---------- base maps: built-in and your own sources, compare overlay, and lining imagery up ("nudge") ---------- */
  _sat() {
    const s = this._map.satellite || (this._map.satellite = { layer: "osm" });
    if (!Array.isArray(s.sources)) {
      s.sources = [];
      if (s.url) s.sources.push({ id: "custom", name: "Custom", url: s.url, key: s.key || "", maxNative: 19, attribution: "Custom imagery" });
    }
    if (!s.offsets || typeof s.offsets !== "object") s.offsets = {};
    // Mapbox sources added in 0.25.0 used tiles that need a card on file; move them over.
    for (const x of s.sources) if (/api\.mapbox\.com\/v4\/mapbox\.satellite\//.test(x.url || ""))
      x.url = "https://api.mapbox.com/styles/v1/mapbox/satellite-v9/tiles/256/{z}/{x}/{y}?access_token={key}";
    return s;
  }
  _allSources() {
    return [...BASE_SOURCES, ...this._sat().sources.map((x) => Object.assign({ custom: true }, x))];
  }
  _source(id) { return this._allSources().find((x) => x.id === id) || BASE_SOURCES[0]; }
  _tileUrl(src) { return String(src.url).replace("{key}", encodeURIComponent(src.key || "")); }
  _makeTiles(src, opts) {
    const L = window.L;
    // Tiles drawn 1px larger than their slot so neighbours overlap. Browsers leave hairline
    // gaps between tiles when they're scaled (zoomed past a source's sharpest level) or
    // sit on a fractional pixel; the overlap hides them.
    if (!L.SeamlessTileLayer) L.SeamlessTileLayer = L.TileLayer.extend({
      _initTile(tile) { L.TileLayer.prototype._initTile.call(this, tile); const t = this.getTileSize(); tile.style.width = t.x + 1 + "px"; tile.style.height = t.y + 1 + "px"; },
    });
    return new L.SeamlessTileLayer(this._tileUrl(src), Object.assign({ maxZoom: 23, maxNativeZoom: src.maxNative || 19, attribution: src.attribution || src.name, pane: "imagery" }, opts || {}));
  }
  _buildBases() {
    const L = window.L, m = this._lmap; if (!m) return;
    if (!m.getPane("imagery")) { const p = m.createPane("imagery"); p.style.zIndex = 200; const q = m.createPane("imagery2"); q.style.zIndex = 210; }
    for (const t of Object.values(this._bases || {})) if (m.hasLayer(t)) m.removeLayer(t);
    this._bases = {};
    for (const s of this._allSources()) this._bases[s.id] = this._makeTiles(s);
    this._tileNote(null);
    this._watchTiles();
    this._applyBase();
  }
  _applyBase() {
    const m = this._lmap; if (!m || !this._bases) return;
    const sat = this._sat(), id = this._bases[sat.layer] ? sat.layer : "osm", want = this._bases[id];
    for (const t of Object.values(this._bases)) if (t !== want && m.hasLayer(t)) m.removeLayer(t);
    if (!m.hasLayer(want)) want.addTo(m);
    // compare overlay: a second source on top, see-through
    if (this._cmpLayer && m.hasLayer(this._cmpLayer)) m.removeLayer(this._cmpLayer);
    this._cmpLayer = null;
    const cmp = this._cmp && this._cmp.id && this._cmp.id !== id ? this._source(this._cmp.id) : null;
    if (cmp) { this._cmpLayer = this._makeTiles(cmp, { pane: "imagery2", opacity: this._cmp.opacity }).addTo(m); }
    this._applyOffset();
  }
  _offsetOf(id) { const o = this._sat().offsets[id]; return Array.isArray(o) ? o : [0, 0]; }
  /* Shift the imagery panes by the saved offset (metres east, north) for each source. */
  _applyOffset(zoom) {
    const m = this._lmap; if (!m || !m.getPane("imagery")) return;
    const z = zoom != null ? zoom : m.getZoom(), c = m.getCenter();
    const px = (id) => {
      const [e, n] = this._offsetOf(id); if (!e && !n) return "";
      const lat2 = c.lat + n / 111320, lng2 = c.lng + e / (111320 * Math.cos(c.lat * Math.PI / 180));
      const a = m.project(c, z), b = m.project([lat2, lng2], z);
      // whole pixels: a fractional shift is another source of seams
      return `translate(${Math.round(b.x - a.x)}px, ${Math.round(b.y - a.y)}px)`;
    };
    m.getPane("imagery").style.transform = px(this._sat().layer);
    m.getPane("imagery2").style.transform = this._cmp && this._cmp.id ? px(this._cmp.id) : "";
  }

  /* --- align: drag the photo, or nudge with arrows, until it matches located heads / reference points --- */
  _startAlign() {
    const m = this._lmap; if (!m) return;
    const id = this._sat().layer;
    if (id === "osm") { alert("Pick an imagery source first (the Map chips above the map)."); return; }
    this._align = { id, start: this._offsetOf(id).slice(), step: 0.0508 };
    m.dragging.disable();
    const el = m.getContainer();
    let drag = null;
    this._alignDown = (ev) => {
      if (ev.target.closest && ev.target.closest(".leaflet-control, .alignbox")) return;
      const p = ev.touches ? ev.touches[0] : ev; drag = { x: p.clientX, y: p.clientY, o: this._offsetOf(id).slice() }; ev.preventDefault();
    };
    this._alignMove = (ev) => {
      if (!drag) return; const p = ev.touches ? ev.touches[0] : ev;
      const mpp = 40075016.686 * Math.cos(m.getCenter().lat * Math.PI / 180) / Math.pow(2, m.getZoom() + 8);
      this._setOffset(id, [drag.o[0] + (p.clientX - drag.x) * mpp, drag.o[1] - (p.clientY - drag.y) * mpp]); ev.preventDefault();
    };
    this._alignUp = () => { drag = null; };
    el.addEventListener("mousedown", this._alignDown); el.addEventListener("touchstart", this._alignDown, { passive: false });
    window.addEventListener("mousemove", this._alignMove); window.addEventListener("touchmove", this._alignMove, { passive: false });
    window.addEventListener("mouseup", this._alignUp); window.addEventListener("touchend", this._alignUp);
    el.classList.add("aligning");
    this._redraw(); this._renderAlignBox();
  }
  _setOffset(id, o) {
    this._sat().offsets[id] = [Math.round(o[0] * 1000) / 1000, Math.round(o[1] * 1000) / 1000];
    this._dirty = true; this._applyOffset();
    const t = this.shadowRoot.getElementById("aligntxt"); if (t) t.textContent = this._offsetText(id);
  }
  _offsetText(id) {
    const [e, n] = this._offsetOf(id);
    if (!e && !n) return "Not moved";
    const part = (v, a, b) => v ? `${this._fmtLen(Math.abs(v))} ${v > 0 ? a : b}` : "";
    return "Moved " + [part(n, "north", "south"), part(e, "east", "west")].filter(Boolean).join(", ");
  }
  _renderAlignBox() {
    const host = this._lmap && this._lmap.getContainer(); if (!host) return;
    let box = this.shadowRoot.getElementById("alignbox");
    if (!this._align) { if (box) box.remove(); return; }
    if (!box) { box = document.createElement("div"); box.id = "alignbox"; box.className = "alignbox"; host.appendChild(box); window.L.DomEvent.disableClickPropagation(box); window.L.DomEvent.disableScrollPropagation(box); }
    const a = this._align, src = this._source(a.id), steps = [[0.0254, "1 in"], [0.0508, "2 in"], [0.1524, "6 in"], [0.3048, "1 ft"]];
    const located = this._map.heads.filter((h) => h.located).length + this._refs().length;
    box.innerHTML = `<div style="font-weight:700">Line up ${this._esc(src.name)}</div>
      <div class="sub" style="margin:4px 0 8px">Drag the photo, or use the arrows, until it matches ${located ? "your located heads (ringed) and reference points" : "things you know are right, like located heads"}. Saved for this source only.</div>
      <div class="apad"><span></span><button data-an="0,1" aria-label="North">▲</button><span></span><button data-an="-1,0" aria-label="West">◀</button><span class="sub" style="text-align:center;font-size:11px">step</span><button data-an="1,0" aria-label="East">▶</button><span></span><button data-an="0,-1" aria-label="South">▼</button><span></span></div>
      <div class="xseg mini" style="margin-top:6px">${steps.map(([v, l]) => `<button class="${Math.abs(a.step - v) < 1e-6 ? "on" : ""}" data-astep="${v}">${l}</button>`).join("")}</div>
      <div class="sub" id="aligntxt" style="margin-top:8px">${this._offsetText(a.id)}</div>
      <div style="display:flex;gap:6px;margin-top:10px;flex-wrap:wrap"><button class="xbtn ghost sm" data-areset>Reset</button><button class="xbtn ghost sm" data-acancel>Cancel</button><button class="xbtn go sm" data-adone>Done</button></div>`;
    box.querySelectorAll("[data-an]").forEach((b) => b.addEventListener("click", () => { const [dx, dy] = b.dataset.an.split(",").map(Number); const o = this._offsetOf(a.id); this._setOffset(a.id, [o[0] + dx * a.step, o[1] + dy * a.step]); }));
    box.querySelectorAll("[data-astep]").forEach((b) => b.addEventListener("click", () => { a.step = +b.dataset.astep; this._renderAlignBox(); }));
    box.querySelector("[data-areset]").addEventListener("click", () => this._setOffset(a.id, [0, 0]));
    box.querySelector("[data-acancel]").addEventListener("click", () => { this._setOffset(a.id, a.start); this._endAlign(false); });
    box.querySelector("[data-adone]").addEventListener("click", () => this._endAlign(true));
  }
  _endAlign(save) {
    const m = this._lmap; if (!this._align) return;
    const el = m.getContainer();
    el.removeEventListener("mousedown", this._alignDown); el.removeEventListener("touchstart", this._alignDown);
    window.removeEventListener("mousemove", this._alignMove); window.removeEventListener("touchmove", this._alignMove);
    window.removeEventListener("mouseup", this._alignUp); window.removeEventListener("touchend", this._alignUp);
    el.classList.remove("aligning"); m.dragging.enable();
    this._align = null; this._renderAlignBox(); this._redraw();
    if (save) this._saveMap();
  }

  /* --- adding a source: ArcGIS tile service (most state imagery), a keyed provider, or any XYZ URL --- */
  _openAddSource(edit) {
    const s = edit ? Object.assign({}, edit) : { id: "", name: "", url: "", key: "", maxNative: 19, attribution: "" };
    this._addSrc = { s, kind: edit ? "xyz" : "arcgis", msg: "", busy: false, input: edit ? edit.url : "" };
    this._renderAddSource();
  }
  _renderAddSource() {
    const a = this._addSrc; if (!a) { this._modal("csrc", null); return; }
    const kinds = [["arcgis", "ArcGIS / state imagery"], ["maptiler", "MapTiler (key)"], ["mapbox", "Mapbox (token)"], ["xyz", "Other tile URL"]];
    const help = {
      arcgis: `Paste a tile service address, for example a state GIS office's orthoimagery "…/MapServer" link. Watershed reads its name, how far it zooms and its credit line.`,
      maptiler: `Free MapTiler account → API key. Uses MapTiler's satellite imagery.`,
      mapbox: `Free Mapbox account → default public token (starts with pk.). Uses Mapbox's satellite style, which works without a payment method on file.`,
      xyz: `Any tile address with {z}, {x} and {y} (and {key} where a key goes).`,
    }[a.kind];
    const needKey = a.kind === "maptiler" || a.kind === "mapbox" || /\{key\}/.test(a.input);
    const m = this._modal("csrc", `<div class="sheet" style="width:min(620px,100%)" role="dialog" aria-label="Map source">
      <div style="display:flex;justify-content:space-between;align-items:center"><div style="font-size:18px;font-weight:700">${a.s.id ? "Edit map source" : "Add a map source"}</div><button class="xbtn ghost sm" data-x>✕</button></div>
      ${a.s.id ? "" : `<div class="xseg" style="margin-top:12px;flex-wrap:wrap">${kinds.map(([k, l]) => `<button class="${a.kind === k ? "on" : ""}" data-sk="${k}">${l}</button>`).join("")}</div>`}
      <div class="sub" style="margin-top:10px;line-height:1.5">${help}</div>
      ${a.kind === "arcgis" || a.kind === "xyz" ? `<div class="lbl">${a.kind === "arcgis" ? "Service address" : "Tile URL"}</div><input id="sx_url" style="width:100%;box-sizing:border-box" value="${this._esc(a.input)}" placeholder="${a.kind === "arcgis" ? "https://…/arcgis/rest/services/…/MapServer" : "https://…/{z}/{x}/{y}.jpg?key={key}"}" autocomplete="off">` : ""}
      ${needKey ? `<div class="lbl">Key or token</div><input id="sx_key" type="password" style="width:100%;box-sizing:border-box" value="${this._esc(a.s.key || "")}" autocomplete="off">
        <div class="sub" style="margin-top:4px">Stored with your map in Home Assistant. Browsers that open this page load tiles with it, so use a key limited to tile access.</div>` : ""}
      <div class="row2" style="margin-top:4px"><div><div class="lbl">Name</div><input id="sx_name" style="width:100%;box-sizing:border-box" value="${this._esc(a.s.name)}" placeholder="e.g. State imagery 2023"></div>
        <div><div class="lbl">Sharpest zoom level</div><input id="sx_max" type="number" min="10" max="23" style="width:90px" value="${a.s.maxNative || 19}"><div class="sub" style="margin-top:4px">Beyond this the sharpest tiles are enlarged.</div></div></div>
      ${a.msg ? `<div class="${a.ok ? "sub" : "warn"}" style="margin-top:12px">${this._esc(a.msg)}</div>` : ""}
      ${a.preview ? `<div class="lbl">Preview at your yard</div><img src="${this._esc(a.preview)}" alt="Preview tile" style="width:256px;height:256px;border-radius:10px;border:1px solid var(--line);background:#0f161c" onerror="this.replaceWith(Object.assign(document.createElement('div'),{className:'warn',textContent:'That tile didn\\'t load. Check the address and key.'}))">` : ""}
      <div style="display:flex;justify-content:space-between;gap:10px;margin-top:16px">${a.s.id ? `<button class="xbtn stop" data-sdel>Remove</button>` : "<span></span>"}
        <div style="display:flex;gap:10px"><button class="xbtn" data-stest>Check</button><button class="xbtn go" data-ssave>${a.s.id ? "Save" : "Add"}</button></div></div></div>`, () => { this._addSrc = null; });
    const read = () => {
      const g = (id) => { const e = m.querySelector("#" + id); return e ? e.value.trim() : null; };
      if (g("sx_url") != null) a.input = g("sx_url");
      if (g("sx_key") != null) a.s.key = g("sx_key");
      if (g("sx_name") != null) a.s.name = g("sx_name");
      const mx = parseInt(g("sx_max"), 10); if (mx >= 10 && mx <= 23) a.s.maxNative = mx;
    };
    m.querySelectorAll("[data-sk]").forEach((b) => b.addEventListener("click", () => { read(); a.kind = b.dataset.sk; a.msg = ""; a.preview = null; this._renderAddSource(); }));
    m.querySelector("[data-stest]").addEventListener("click", async () => { read(); await this._resolveSource(); this._renderAddSource(); });
    m.querySelector("[data-ssave]").addEventListener("click", async () => {
      read(); if (!(await this._resolveSource())) { this._renderAddSource(); return; }
      const sat = this._sat(), s = a.s;
      if (!s.id) { s.id = "s" + Date.now().toString(36); sat.sources.push(s); sat.layer = s.id; }
      else sat.sources[sat.sources.findIndex((x) => x.id === s.id)] = s;
      this._addSrc = null; this._modal("csrc", null); this._dirty = true; this._buildBases(); this._saveMap(); this._renderBody();
    });
    const del = m.querySelector("[data-sdel]"); if (del) del.addEventListener("click", () => {
      if (!confirm(`Remove ${a.s.name}?`)) return;
      const sat = this._sat(); sat.sources = sat.sources.filter((x) => x.id !== a.s.id); delete sat.offsets[a.s.id];
      if (sat.layer === a.s.id) sat.layer = "esri";
      this._addSrc = null; this._modal("csrc", null); this._dirty = true; this._buildBases(); this._saveMap(); this._renderBody();
    });
  }
  /* Turn what was typed into a tile URL; for ArcGIS, read the service's own description. */
  async _resolveSource() {
    const a = this._addSrc, s = a.s; a.msg = ""; a.ok = false;
    if (a.kind === "maptiler") { s.url = "https://api.maptiler.com/maps/satellite/256/{z}/{x}/{y}.jpg?key={key}"; s.maxNative = s.maxNative || 20; s.attribution = "© MapTiler © OpenStreetMap contributors"; s.name = s.name || "MapTiler satellite"; }
    // Mapbox's Static Tiles API (a satellite style): works on accounts without a payment
    // method. Its Raster Tiles API (v4/mapbox.satellite) needs a card on file.
    else if (a.kind === "mapbox") { s.url = "https://api.mapbox.com/styles/v1/mapbox/satellite-v9/tiles/256/{z}/{x}/{y}?access_token={key}"; s.maxNative = s.maxNative || 22; s.attribution = "© Mapbox © OpenStreetMap contributors"; s.name = s.name || "Mapbox satellite"; }
    else if (a.kind === "arcgis") {
      const base = a.input.replace(/\/(tile\/.*|WMTS.*|\?.*)$/i, "").replace(/\/+$/, "");
      if (!/^https:\/\/.+\/(MapServer|ImageServer)$/i.test(base)) { a.msg = "That doesn't look like an ArcGIS …/MapServer address."; return false; }
      try {
        const info = await (await fetch(base + "?f=json")).json();
        if (info.error) throw new Error(info.error.message || "error");
        const lods = (info.tileInfo && info.tileInfo.lods) || [];
        if (!info.singleFusedMapCache && !lods.length) { a.msg = "This service isn't tiled, so it can't be used as a base map."; return false; }
        const wkid = info.tileInfo && info.tileInfo.spatialReference && (info.tileInfo.spatialReference.latestWkid || info.tileInfo.spatialReference.wkid);
        if (wkid && wkid !== 3857 && wkid !== 102100) { a.msg = `This service uses a different map projection (${wkid}). Look for a Web Mercator version of it.`; return false; }
        s.url = base + "/tile/{z}/{y}/{x}";
        s.maxNative = lods.length ? Math.max(...lods.map((l) => l.level)) : 19;
        s.attribution = info.copyrightText || (info.documentInfo && info.documentInfo.Author) || "ArcGIS service";
        s.name = s.name || (info.documentInfo && info.documentInfo.Title) || base.split("/").slice(-2, -1)[0];
        a.ok = true; a.msg = `Found "${s.name}": sharpest at zoom ${s.maxNative}.`;
      } catch (e) { a.msg = "Couldn't read that service (" + (e.message || e) + "). It may not allow access from other sites; try it as an 'Other tile URL' with /tile/{z}/{y}/{x} on the end."; return false; }
    } else {
      if (!/^https:\/\/.+\{z\}.+\{[xy]\}.+\{[xy]\}/.test(a.input)) { a.msg = "Use an https address with {z}, {x} and {y}."; return false; }
      s.url = a.input; s.attribution = s.attribution || "Custom imagery"; s.name = s.name || "Custom imagery";
    }
    if (/\{key\}/.test(s.url) && !s.key) { a.msg = "This source needs a key or token."; return false; }
    // preview: the tile under the yard at the sharpest level
    const c = this._homeLatLng(), z = Math.min(s.maxNative || 19, 20), n = Math.pow(2, z);
    const x = Math.floor((c[1] + 180) / 360 * n), lr = c[0] * Math.PI / 180, y = Math.floor((1 - Math.log(Math.tan(lr) + 1 / Math.cos(lr)) / Math.PI) / 2 * n);
    a.preview = this._tileUrl(s).replace("{z}", z).replace("{x}", x).replace("{y}", y);
    // Ask for that tile, so a refused key shows the provider's own reason here.
    const why = await this._tileProblem(a.preview);
    if (why) { a.ok = false; a.msg = why; return false; }
    if (!a.msg) { a.ok = true; a.msg = "Looks right. Check the preview, then add it."; }
    return true;
  }
  /* Why a tile won't load, in words, or null if it loads (or the provider won't say). */
  async _tileProblem(url) {
    let r;
    try { r = await fetch(url, { mode: "cors", credentials: "omit" }); }
    catch (e) { return null; }      // provider doesn't allow reading the reply; the preview image still shows
    if (r.ok) {
      const t = r.headers.get("content-type") || "";
      return /image/.test(t) || !t ? null : "The source answered, but not with an image. Check the address.";
    }
    let detail = "";
    try {
      const txt = await r.text();
      try { const j = JSON.parse(txt); detail = j.message || (j.error && (j.error.message || j.error)) || ""; }
      catch (e) { detail = WatershedPanel._plainText(txt); }
    } catch (e) { /* none */ }
    if (typeof detail !== "string") detail = "";
    const hint = r.status === 401 ? "The key or token was refused. Copy it again from your account (for Mapbox, the default public token starting pk.)."
      : r.status === 403 ? "The key works but isn't allowed here. If your token has URL restrictions, add your Home Assistant address. Some providers also need a payment method for this kind of tile (Mapbox's raster tiles do; Watershed's Mapbox option uses tiles that don't)."
      : r.status === 404 ? "There are no tiles at that address. Check it, or lower the sharpest zoom level."
      : r.status === 429 ? "The provider's free allowance is used up for now."
      : "The source refused the request.";
    return `${hint} (HTTP ${r.status}${detail ? ": " + detail : ""})`;
  }
  /* A server's error page as one short readable line: its title (or first heading),
     else its text with the markup taken out. */
  static _plainText(txt) {
    const pick = (re) => { const m = re.exec(txt); return m ? m[1] : ""; };
    let t = /<[a-z!]/i.test(txt) ? (pick(/<title[^>]*>([\s\S]*?)<\/title>/i) || pick(/<h1[^>]*>([\s\S]*?)<\/h1>/i) || txt.replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")) : txt;
    t = t.replace(/<[^>]*>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#?\w+;/g, " ").replace(/\s+/g, " ").trim();
    return t.length > 120 ? t.slice(0, 117) + "..." : t;
  }
  /* On the map: if the chosen source's tiles keep failing, say so instead of showing a black map. */
  _watchTiles() {
    const m = this._lmap; if (!m || !this._bases) return;
    for (const [id, layer] of Object.entries(this._bases)) {
      if (layer._wsWatched) continue; layer._wsWatched = true;
      let fails = 0, said = false;
      layer.on("tileload", () => { fails = 0; if (said) { said = false; this._tileNote(null); } });
      layer.on("tileerror", async (ev) => {
        if (++fails < 3 || said || this._sat().layer !== id) return;
        said = true;
        const why = (ev.tile && ev.tile.src) ? await this._tileProblem(ev.tile.src) : null;
        // a built-in source has no address or key to check: it's the connection (or the service)
        const src = this._source(id), fallback = src.custom ? "Check its address and key in Settings → Map sources." : (navigator.onLine === false ? "This device looks offline." : "Check this device's internet connection, or pick another map in Settings → Map sources.");
        this._tileNote(`${src.name} isn't loading. ${why || fallback}`);
      });
    }
  }
  _tileNote(text) {
    const host = this._lmap && this._lmap.getContainer(); if (!host) return;
    let n = this.shadowRoot.getElementById("tilenote");
    if (!text || text === this._tileHidden) { if (n) n.remove(); return; }   // closed once: stays closed until a different problem
    if (!n) {
      n = document.createElement("div"); n.id = "tilenote"; n.className = "tilenote"; n.setAttribute("role", "status");
      n.innerHTML = '<span></span><button type="button" aria-label="Close this note">\u00d7</button>';
      n.querySelector("button").addEventListener("click", (e) => { e.stopPropagation(); this._tileHidden = n.firstChild.textContent; n.remove(); });
      ["click", "dblclick", "mousedown", "touchstart", "pointerdown", "wheel"].forEach((t) => n.addEventListener(t, (e) => e.stopPropagation()));
      host.appendChild(n);
    }
    n.firstChild.textContent = text;
  }
  _sourcesCard() {
    const sat = this._sat(), all = this._allSources();
    return `<div class="card"><h3>Map sources</h3>
      <div class="sub">Pick the sharpest imagery for your yard. State GIS offices often publish 3–6 inch aerial photos for free; add yours with <b>Add source</b>.</div>
      <div style="margin-top:8px">${all.map((s) => `<div class="srcrow"><label class="chk" style="flex:1;min-width:0"><input type="radio" name="s_src" value="${s.id}" ${sat.layer === s.id ? "checked" : ""}> <span style="overflow:hidden;text-overflow:ellipsis">${this._esc(s.name)}</span></label>
          <span class="sub">${s.note ? this._esc(s.note) : "to zoom " + (s.maxNative || 19)}${(sat.offsets[s.id] || [0, 0]).some((v) => v) ? " · lined up" : ""}</span>${s.custom ? `<button class="xbtn ghost sm" data-sedit="${s.id}">Edit</button>` : ""}</div>`).join("")}</div>
      <button class="xbtn sm" id="s_addsrc" style="margin-top:10px">＋ Add source</button></div>`;
  }

  _schedule() {
    const d = this._data; if (!d) return `<div class="muted">Loading…</div>`;
    const rows = d.schedules.map((x) => `<div class="xkv"><span style="color:var(--ink)">${this._esc(x.name)} · ${this._esc(x.type)}</span><span class="num">${this._esc(x.start_time)} · ${this._esc(x.duration)} · ${x.enabled ? '<span class="bad">on</span>' : "off"}</span></div>`).join("");
    const on = d.schedules.filter((x) => x.enabled).length;
    return `${on ? `<div class="warn" style="margin:8px 0">${on} controller schedule${on > 1 ? "s are" : " is"} switched on. If Watershed's plan also runs, the yard gets watered twice; turn ${on > 1 ? "them" : "it"} off in the Irrigreen app.</div>` : ""}
      <div style="margin-top:6px">${rows || '<div class="sub">No schedules on the controller.</div>'}</div>
      <div class="sub" style="margin-top:8px">Stored on the controller (up to ${d.system_info.limits.max_schedules}). Read-only here.</div>`;
  }

  /* ---------- settings ---------- */
  _settingsPage() {
    if (!this._map) return `<div class="muted">Loading...</div>`;
    const st = this._settings(), sat = this._map.satellite || {}, d = this._data;
    const ids = d ? (this._showIds
      ? `<div class="kv"><span>Controller ID</span><span>${this._esc(d.controller_id)}</span></div><div class="kv"><span>Firmware</span><span>${this._esc((d.system_info.controller || {}).version || "?")}</span></div><div class="kv"><span>Address</span><span>${this._esc(d.host)}</span></div><button class="b" id="hideids" style="margin-top:8px">Hide</button>`
      : `<div class="sub">Hidden so it stays out of screenshots.</div><button class="b" id="showids" style="margin-top:8px">Show controller details</button>`) : `<div class="muted">Not connected.</div>`;
    return `<div class="ph"><div><h2>Settings</h2><div class="sub">Saved with your map. Watering control (off / dry run / live) is set in the integration's options.</div></div>
        <button class="xbtn go" id="setsave" ${this._canEdit() ? "" : "hidden"}>${this._saveMsg || "Save settings"}</button></div>
      <div class="grid2" style="align-items:start"><div style="display:flex;flex-direction:column;gap:14px">
      ${this._sourcesCard()}
      <div class="card"><h3>Appearance</h3>
        <div style="display:flex;flex-wrap:wrap;gap:6px 18px;margin-top:6px">${[["auto", "Match Home Assistant"], ["dark", "Dark"], ["light", "Light"]].map(([v, l]) =>
          `<label class="chk"><input type="radio" name="s_theme" value="${v}" ${(st.theme || "auto") === v ? "checked" : ""}> ${l}</label>`).join("")}</div>
      </div>
      <div class="card"><h3>Irrigreen schedules</h3>
        <label class="chk"><input type="checkbox" id="s_hide" ${st.hideSchedules ? "checked" : ""}> Don't warn me about the controller's own schedules</label>
        ${this._schedule()}
      </div>
      <div class="card"><h3>Maximum throw</h3>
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
      </div><div style="display:flex;flex-direction:column;gap:14px">
      <div class="card"><h3>Zone shapes</h3>
        <div class="sub">Which way the controller's stored shapes turn. To check, compare a lopsided zone's outline on its zone page with the same zone in the Irrigreen app: if Watershed's is a mirror image, choose the other setting. Heads you've already lined up keep their current look.</div>
        <label class="chk"><input type="radio" name="s_dir" value="cw" ${st.shapeCCW ? "" : "checked"}> Clockwise</label>
        <label class="chk"><input type="radio" name="s_dir" value="ccw" ${st.shapeCCW ? "checked" : ""}> Counter-clockwise</label>
      </div>
      <div class="card" id="backupcard"><h3>Master backup</h3><div class="muted">Checking\u2026</div></div>
      ${this._featuresCard()}
      <div class="card"><h3>Controller</h3>${ids}<div class="xkv" style="margin-top:8px"><span>Watershed</span><span>v${WS_VERSION}</span></div></div>
      </div></div>
      <div class="savebar" id="setbar" role="status" ${this._setDirty ? "" : "hidden"}><span>Unsaved changes</span><button class="xbtn go" id="setbarsave">Save settings</button></div>`;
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
    return `<div class="card"><h3>Controller features</h3>
      <div class="sub">Watershed only shows what your controller is set up to use. The rest is listed here; support for using it is planned.</div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-top:8px;font-size:13px">
        <div><b>In use</b><ul style="margin:6px 0 0 18px;padding:0">${li(used)}</ul></div>
        <div><b>Available, not used</b><ul style="margin:6px 0 0 18px;padding:0;color:var(--sub)">${unused.length ? li(unused) : "<li>Nothing \u2014 everything is in use</li>"}</ul></div>
      </div></div>`;
  }
  _wireSettings() {
    const r = this.shadowRoot;
    const base = r.getElementById("s_addsrc"); if (!base) { const s = r.getElementById("showids"); if (s) s.addEventListener("click", () => { this._showIds = true; this._renderBody(); }); return; }
    base.addEventListener("click", () => this._openAddSource());
    r.querySelectorAll("[data-sedit]").forEach((b) => b.addEventListener("click", () => this._openAddSource(this._sat().sources.find((x) => x.id === b.dataset.sedit))));
    r.querySelectorAll('input[name="s_src"]').forEach((x) => x.addEventListener("change", () => { this._sat().layer = x.value; this._dirty = true; }));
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
      const pick = r.querySelector('input[name="s_src"]:checked'); if (pick) this._sat().layer = pick.value;
      this._map.settings.hideSchedules = r.getElementById("s_hide").checked;
      this._map.settings.theme = (r.querySelector('input[name="s_theme"]:checked') || {}).value || "auto"; this._applyTheme();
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
      this._setDirty = false; const bar = r.getElementById("setbar"); if (bar) bar.hidden = true;
      this._renderNav(); this._saveMap();
    });
    // the fields Save settings reads: show a bar that stays in view until they're saved
    const SETF = /^(s_src|s_hide|s_tm|s_psi|s_ft|s_dir|s_theme)$/;
    const mark = (e) => { const t = e.target; if (!t || !this._canEdit() || !(SETF.test(t.name || "") || SETF.test(t.id || ""))) return;
      this._setDirty = true; const bar = r.getElementById("setbar"); if (bar) bar.hidden = false; };
    if (!this._setWired) { const pg = r.getElementById("body"); pg.addEventListener("input", mark); pg.addEventListener("change", mark); this._setWired = true; }
    const bs = r.getElementById("setbarsave"); if (bs) bs.addEventListener("click", () => r.getElementById("setsave").click());
  }
  _activeName() {
    const p = (this._map.profiles || []).find((x) => x.id === this._map.activeProfile);
    return p ? p.name : "(working set \u2014 unsaved)";
  }
  // A zone polygon (lat/lng) as PF's {span, xy} in feet around its head (or centre).
  _pfFromPoly(poly, n) {
    if (!poly || poly.length < 3) return null;
    const h = this._map.heads.find((x) => x.zone === n);
    const o = h ? { lat: h.lat, lng: h.lng } : { lat: poly.reduce((a, p) => a + p.lat, 0) / poly.length, lng: poly.reduce((a, p) => a + p.lng, 0) / poly.length };
    const kx = M_PER_DEG * Math.cos(o.lat * Math.PI / 180) * FT_PER_M, ky = M_PER_DEG * FT_PER_M;
    return { span: [0, 360], xy: poly.map((p) => [(p.lng - o.lng) * kx, (p.lat - o.lat) * ky]) };
  }
  _profiles() {
    const profs = this._map.profiles || [];
    const zs = (this._data ? this._data.zones.map((z) => z.zone) : Object.keys(this._map.zones || {}).map(Number)).slice(0, 8);
    const thumbs = (zones, key) => `<div class="thumbs">${zs.map((n) => { const sh = this._pfFromPoly((zones || {})[n], n);
      return `<div title="Zone ${n}">${sh ? PF.svg(sh, 0, 1, { W: 80, H: 80, id: `p${key}${n}`, grid: false }) : "off"}</div>`; }).join("")}</div>`;
    const cards = profs.map((p) => { const active = p.id === this._map.activeProfile;
      return `<div class="prof ${active ? "on" : ""}"><div style="display:flex;justify-content:space-between;align-items:center"><b>${this._esc(p.name)}</b><span class="xchip c-idle" style="visibility:${active ? "visible" : "hidden"}">Active</span></div>
        ${thumbs(p.zones, p.id)}
        <div style="display:flex;gap:6px">${active ? `<button class="xbtn sm" style="flex:1" data-act="update" data-id="${p.id}">Update from map</button>` : `<button class="xbtn run sm" style="flex:1" data-act="load" data-id="${p.id}">Load</button>`}
        <button class="xbtn sm" data-act="rename" data-id="${p.id}">Rename</button><button class="xbtn ghost sm" data-act="delete" data-id="${p.id}">Delete</button></div></div>`; }).join("");
    return `<div class="ph" style="margin-top:22px"><div><h2>Profiles</h2><div class="sub">Swappable sets of zone shapes, like "summer", "new sod" or "beds only". Heads, boundary and obstacles stay fixed. Working set: ${this._esc(this._activeName())}.</div></div>
        <button class="xbtn run" id="saveas">＋ Save working set as profile</button></div>
      ${cards ? `<div class="profgrid">${cards}</div>` : `<div class="well" style="font-size:13px">No profiles yet. Shape your zones on the map, then save them as a profile.</div>`}`;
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
    this._map.activeProfile = id; this._saveMap(); this._profRefresh(false);
  }
  // Re-draw just the profile cards (and the map's zones if they changed), not the whole tab.
  _profRefresh(mapChanged) {
    const w = this.shadowRoot.getElementById("profwrap");
    if (!w) { this._renderBody(); return; }
    w.innerHTML = this._profiles(); this._wireProfiles();
    if (mapChanged && this._lmap) { this._redraw(); this._renderMapToolbar(); }
  }
  _updateProfile(id) {
    const p = this._map.profiles.find((x) => x.id === id); if (!p) return;
    if (!confirm(`Overwrite "${p.name}" with the current working set?`)) return;
    p.zones = this._copyZones(this._map.zones); this._map.activeProfile = id; this._saveMap(); this._profRefresh(false);
  }
  _loadProfile(id) {
    const p = this._map.profiles.find((x) => x.id === id); if (!p) return;
    this._map.zones = this._copyZones(p.zones); this._map.activeProfile = id; this._selZone = null;
    this._saveMap(); this._sub = "zones"; this._profRefresh(true);
  }
  _renameProfile(id) {
    const p = this._map.profiles.find((x) => x.id === id); if (!p) return;
    const name = (prompt("Rename profile:", p.name) || "").trim(); if (!name) return;
    p.name = name; this._saveMap(); this._profRefresh(false);
  }
  _deleteProfile(id) {
    const p = this._map.profiles.find((x) => x.id === id); if (!p) return;
    if (!confirm(`Delete profile "${p.name}"? (The working set on the map is unchanged.)`)) return;
    this._map.profiles = this._map.profiles.filter((x) => x.id !== id);
    if (this._map.activeProfile === id) this._map.activeProfile = null;
    this._saveMap(); this._profRefresh(false);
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
      const fresh = !(this._map.boundaries || []).some((b) => b.points && b.points.length >= 3) && !(this._map.heads || []).length;
      body.innerHTML = `${fresh ? `<div class="card start"><h3>Start by drawing your yard</h3>
          <ol><li><b>Yard areas:</b> tap around the edge of the lawn.</li><li><b>Obstacles:</b> outline the house, beds and patios.</li>
          <li><b>Heads:</b> tap where each sprinkler head is and pick its zone.</li><li><b>Zones:</b> Auto-layout splits the lawn between the heads.</li></ol>
          <div class="sub">Watering works without a map; the map adds coverage checks and live zone shading.</div>
          ${this._canEdit() ? `<button class="xbtn go" id="startmap">Open the map editor</button>` : `<div class="sub">An administrator can draw it under Map editor.</div>`}</div>` : ""}
        <div class="layers" id="layers"></div>
        <div class="yard"><div><div id="lmap"></div><div class="demobar" id="demobar"></div><div class="zinfo" id="zinfo"></div></div>
        <div class="card ystat" id="status"></div></div>`;
    } else {
      body.innerHTML = `<div id="tb"></div><div class="layers" id="layers"></div><div class="hint" id="hint"></div><div id="afreport"></div><div id="lmap"></div>
        <div class="note">Your layout is saved in Home Assistant, not on the controller.</div><div id="profwrap">${this._profiles()}</div>`;
      this._wireProfiles();
    }
    const sm = this.shadowRoot.getElementById("startmap"); if (sm) sm.addEventListener("click", () => { this._sub = "areas"; this._goTab("editor"); });
    this._applyMode(); this._renderStatus(); this._renderMapToolbar(); this._renderLayers(); this._renderDemoBar(); this._renderAfReport();
    try { await this._ensureLeaflet(); } catch (e) { this.shadowRoot.getElementById("lmap").innerHTML = `<div class="err">Map library failed to load.</div>`; return; }
    this._initMap();
  }
  _renderStatus() {
    const el = this.shadowRoot.getElementById("status"); if (!el) return;
    const d = this._data;
    const rbtn = `<button class="b refr" id="refreshnow" ${this._refreshing ? "disabled" : ""} aria-label="Refresh from the controller">${this._refreshing ? "Refreshing\u2026" : "\u21bb Refresh"}</button>`;
    const wireR = () => { const b = el.querySelector("#refreshnow"); if (b) b.addEventListener("click", () => this._refreshNow()); };
    if (this._error) { el.innerHTML = `<div class="ys-head"><h3>Status</h3>${rbtn}</div><div class="err">${this._esc(this._error)}</div>`; wireR(); return; }
    if (!d) { el.innerHTML = `<h3>Status</h3><div class="muted">Connecting\u2026</div>`; return; }
    const st = this._settings();
    const ar = d.active_run;   // a run Watershed started counts even before the controller reports it
    const running = d.zones.filter((z) => z.is_running || (ar && ar.zone === z.zone));
    const demo = this._anim && this._anim.demo ? this._anim : null;
    const act = demo ? demo.zones[demo.idx] : (running.length ? running[0].zone : null);
    this._seen = this._seen || {};                         // when this panel first saw each running zone
    for (const z of running) if (!this._seen[z.zone]) this._seen[z.zone] = Date.now();
    for (const k of Object.keys(this._seen)) if (!running.some((z) => z.zone === +k)) delete this._seen[k];
    const onScheds = (d.schedules || []).filter((s) => s.enabled);
    const planOn = !!(this._sched && Object.values(this._sched.zones || {}).some((z) => z.passes > 0));
    const warn = !st.hideSchedules && planOn && onScheds.length ? `<div class="warn" style="margin:10px 0 0">${onScheds.length} Irrigreen schedule${onScheds.length > 1 ? "s are" : " is"} still switched on in the controller (${onScheds.map((s) => this._esc(s.name)).join(", ")}). Turn ${onScheds.length > 1 ? "them" : "it"} off in the Irrigreen app if Watershed is handling your watering.</div>` : "";
    const row = (k, v) => v ? `<div class="kv"><span>${k}</span><span>${v}</span></div>` : "";
    const zones = d.zones.map((z) => { const m = this._zoneMeta(z.zone);
      return `<div class="zline ${z.zone === act ? "cur" : ""}" data-zone="${z.zone}"><span class="dot ${m.running || z.zone === act ? "on" : ""}"></span><span>${z.zone}. ${this._esc(m.name)}</span><span class="muted">${demo && z.zone === act ? "demo" : this._esc(z.status)}</span></div>`; }).join("");
    const rain = this._rainState();
    el.innerHTML = `<div class="ys-head"><span class="dot ${act != null ? "on" : ""}"></span><h3>${demo ? "Demo run" : running.length ? "Watering" : "Idle"}</h3>
        ${running.length > 1 && !demo ? `<span class="muted">${running.length} zones</span>` : ""}${rbtn}</div>
      ${act != null ? `<div class="actz" id="actblock"></div>` : ""}
      ${row("Last run", this._lastRunText(d))}
      ${row("Rain/freeze sensor", rain ? `<b>${rain.some((x) => x) ? "tripped" : "clear"}</b>` : "")}
      ${row("Errors", d.dashboard.error_count ? `<b style="color:var(--err)">${d.dashboard.error_count}</b>` : "none")}
      ${row("Weather adjust", (d.system_info.controller || {}).weather_adjust + "\u00d7")}
      ${row("Updated", d.updated ? new Date(d.updated).toLocaleTimeString([], { hour: "numeric", minute: "2-digit", second: "2-digit" }) : "")}
      ${warn}
      <div class="sub" style="margin:12px 0 4px">Zones</div><div class="zlist">${zones}</div>
      ${this._canEdit() ? `<button class="b" id="toeditor" style="margin-top:12px">Open map editor \u2192</button>` : ""}`;
    wireR();
    el.querySelectorAll("[data-zone]").forEach((z) => z.addEventListener("click", () => { this._zonePage = parseInt(z.dataset.zone, 10); this._goTab("zones"); }));
    const te = el.querySelector("#toeditor"); if (te) te.addEventListener("click", () => this._goTab("editor"));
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
    this._actShape = null;
    if (c) {
      const D = c.DIRS, fin = this._map.zones[n];
      this._actShape = { span: c.len >= D ? [0, 360] : [c.start * 360 / D, (c.start + c.len - 1) * 360 / D],
        xy: fin.map((p) => [(p.lng - c.o.lng) * c.kx, (p.lat - c.o.lat) * c.ky]) };
    }
    box.innerHTML = `<div class="nm">${n} · ${this._esc(this._zoneMeta(n).name)}</div>
      <div id="actart">${this._actShape ? "" : `<div class="muted" style="font-size:12px">No shape on the map for this zone yet.</div>`}</div>
      <div class="pct"><b id="actpct" class="num">—</b><span class="muted num" id="actleft"></span></div>
      <div class="bar"><i id="actbar"></i></div><div class="sub" id="actbasis"></div>`;
    this._act = { n, demo };
    this._updateActive();
  }
  _runHistoryCard(n) {
    const z = (((this._data || {}).run_log || {}).zones || {})[String(n)];
    if (!z || !z.count) return `<div class="card"><h3>Run history</h3><div class="sub">None yet. Watershed records when this zone runs (from the controller's own schedules too) and uses it to estimate progress while it waters.</div></div>`;
    const rows = z.recent.map((r) => { const t = new Date(r.start);
      return `<div class="kv"><span>${isNaN(t) ? "\u2014" : t.toLocaleDateString(undefined, { month: "short", day: "numeric" }) + " " + t.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}</span><span>${this._fmtDur(r.secs)}${r.sched ? " \u00b7 schedule " + this._esc(r.sched) : ""}</span></div>`; }).join("");
    return `<div class="card"><h3>Run history</h3>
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
    let passes = 1;
    if (a.demo) {
      const an = this._anim; if (!an || !an.demo) return;
      p = Math.min(1, an.zoneTime / DEMO_DWELL); left = "demo"; basis = "Preview only \u2014 nothing is running."; passes = DEMO_PASSES;
    } else {
      const rs = this._runState(a.n);
      if (rs && rs.exact) { p = rs.t; passes = rs.passes; left = `${this._mmss(rs.left)} left \u00b7 pass ${Math.min(Math.floor(rs.t * rs.passes) + 1, rs.passes)} of ${rs.passes}`; basis = `Finishes ${this._clock(rs.finish)}.`; }
      else {
        const e = this._runEstimate(a.n); p = e.pct; basis = e.basis; passes = rs ? rs.passes : 1;
        left = e.tot ? `about ${this._fmtDur(e.tot - e.el)} left` : `${this._fmtDur(e.el)} so far`;
      }
    }
    const art = r.getElementById("actart");
    if (art && this._actShape) art.innerHTML = PF.svg(this._actShape, p == null ? 0.02 : Math.max(0.001, Math.min(0.999, p)), passes, { W: 268, H: 190, id: "act", grid: false });
    const set = (id, v) => { const x = r.getElementById(id); if (x) x.textContent = v; };
    set("actpct", p == null ? "\u2014" : Math.round(p * 100) + "%"); set("actleft", left); set("actbasis", basis);
    const bar = r.getElementById("actbar"); if (bar) bar.style.width = ((p || 0) * 100).toFixed(1) + "%";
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
    const ly = this._settings().layers, base = this._sat().layer || "osm", srcs = this._allSources(), cmp = this._cmp || {};
    const chip = (k, l) => `<button class="chip ${ly[k] ? "on" : ""}" data-ly="${k}">${ly[k] ? "✓ " : ""}${l}</button>`;
    // two groups that wrap as whole units, never mid-group
    el.classList.toggle("open", !!this._layersOpen);
    const bname = (srcs.find((x) => x.id === base) || {}).short || "Map";
    el.innerHTML = `<button class="chip ltog" id="ltog" aria-expanded="${this._layersOpen ? "true" : "false"}" aria-controls="layers">Layers \u00b7 ${this._esc(bname)} ${this._layersOpen ? "\u25b4" : "\u25be"}</button>
      <span class="grp"><span>Show</span>${chip("zones", "Zones")}${chip("heads", "Heads")}${chip("areas", "Yard areas")}${chip("obstacles", "Obstacles")}${chip("throw", "Throw circles")}</span>
      <span class="grp"><span>Map</span>
      ${srcs.map((x) => `<button class="chip ${base === x.id ? "on" : ""}" data-base="${x.id}">${this._esc(x.short || x.name)}</button>`).join("")}
      ${this._edit && base !== "osm" ? `<button class="chip" id="alignbtn" title="Drag the photo to line it up with located heads and reference points">Line up photo…</button>` : ""}</span>
      ${srcs.length > 2 ? `<span class="grp"><span>Compare</span><select id="cmpsel" aria-label="Second source to compare"><option value="">Off</option>${srcs.filter((x) => x.id !== base).map((x) => `<option value="${x.id}" ${cmp.id === x.id ? "selected" : ""}>${this._esc(x.short || x.name)}</option>`).join("")}</select>
        ${cmp.id ? `<input type="range" id="cmpop" min="0" max="1" step="0.05" value="${cmp.opacity ?? 0.5}" aria-label="Compare opacity" style="width:110px">` : ""}</span>` : ""}`;
    el.querySelectorAll("[data-ly]").forEach((b) => b.addEventListener("click", () => { ly[b.dataset.ly] = !ly[b.dataset.ly]; this._dirty = true; this._applyLayers(); this._renderLayers(); this._renderMapToolbar(); }));
    el.querySelectorAll("[data-base]").forEach((b) => b.addEventListener("click", () => { if (this._align) this._endAlign(true); this._tileNote(null); this._sat().layer = b.dataset.base; this._dirty = true; this._applyBase(); this._renderLayers(); this._renderMapToolbar(); }));
    const ab = el.querySelector("#alignbtn"); if (ab) ab.addEventListener("click", () => this._align ? null : this._startAlign());
    el.querySelector("#ltog").addEventListener("click", () => { this._layersOpen = !this._layersOpen; this._renderLayers(); });
    const cs = el.querySelector("#cmpsel"); if (cs) cs.addEventListener("change", () => { this._cmp = cs.value ? { id: cs.value, opacity: (this._cmp && this._cmp.opacity) ?? 0.5 } : null; this._applyBase(); this._renderLayers(); });
    const co = el.querySelector("#cmpop"); if (co) co.addEventListener("input", () => { this._cmp.opacity = +co.value; if (this._cmpLayer) this._cmpLayer.setOpacity(+co.value); });
  }
  _applyLayers() {
    const m = this._lmap; if (!m) return; const ly = this._settings().layers;
    for (const [k, g] of [["heads", this._lHeads], ["zones", this._lZones], ["areas", this._lBound], ["obstacles", this._lObstacles], ["throw", this._lThrow]]) {
      if (ly[k] && !m.hasLayer(g)) g.addTo(m); else if (!ly[k] && m.hasLayer(g)) m.removeLayer(g);
    }
  }


  _initMap() {
    const L = window.L, el = this.shadowRoot.getElementById("lmap"); if (!L || !el) return;
    if (this._align) { this._align = null; }
    if (this._lmap) { this._lmap.remove(); this._lmap = null; }
    const center = this._homeLatLng();
    this._anchor = center;
    const map = this._lmap = L.map(el, { center, zoom: 19, zoomControl: true, maxZoom: 23 });
    // Leaflet focuses the map on a press (for keyboard panning); without preventScroll the
    // browser scrolls the map into view first, so on a phone the first tap is lost to a jump
    { const c = map.getContainer(), f = HTMLElement.prototype.focus; c.focus = function (o) { f.call(this, Object.assign({ preventScroll: true }, o || {})); }; }
    this._bases = null; this._buildBases();
    map.on("zoomanim", (ev) => this._applyOffset(ev.zoom));
    map.on("zoomend", () => this._applyOffset());
    this._lBound = L.layerGroup(); this._lObstacles = L.layerGroup(); this._lZones = L.layerGroup(); this._lHeads = L.layerGroup(); this._lThrow = L.layerGroup();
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
    // keyboard: arrow keys pan (Leaflet), Enter adds a point at the centre cross, or moves the selected head there
    { const c = map.getContainer(), x = document.createElement("div"); x.className = "ws-cross"; x.setAttribute("aria-hidden", "true"); c.appendChild(x);
      c.addEventListener("keydown", (ev) => {
        if (ev.key !== "Enter" || ev.target !== c || !this._edit) return;
        ev.preventDefault();
        const ctr = map.getCenter();
        if (this._mode === "headsel" && this._selHeadObj()) { const h = this._selHeadObj(); h.lat = +ctr.lat.toFixed(7); h.lng = +ctr.lng.toFixed(7); this._dirty = true; this._redraw(); return; }
        this._mapClick({ latlng: ctr });
      }); }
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
  _selectHead(h) {
    const was = this._selZone;
    this._selHead = h ? h.id : null; this._selZone = h && h.zone != null ? h.zone : null;
    // picking a zone shows the zone as drawn on the map (e.g. by Auto-layout); "Fit shape"
    // (the controller's stored outline) is the starting point only for a zone with no shape yet
    if (this._selZone != null && this._selZone !== was) {
      const z = this._map && this._map.zones && this._map.zones[this._selZone];
      this._zoneTool = z && z.length >= 3 ? "points" : "fit";
    }
  }

  /* Edit state -> the one active tool. View mode draws no handles at all. */
  _applyMode() {
    if (!this._edit) { this._mode = "view"; return; }
    this._mode = { areas: "boundary", obstacles: "obstacle", zones: "zone",
                   heads: { place: "head", move: "headsel", orient: "orient", refs: "ref" }[this._headTool] || "headsel" }[this._sub] || "view";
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
      if (this._measuring) { const n = document.createElement("div"); n.className = "ws-mnote"; n.textContent = this._touchWords("Click points to measure · click the ruler again to stop"); box.appendChild(n); }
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
    this._hintNote = null;
    if (this._anim && this._anim.autofit) return;
    if (this._measuring) { this._measureAdd(e.latlng); return; }
    const ll = { lat: +e.latlng.lat.toFixed(7), lng: +e.latlng.lng.toFixed(7) };
    if (this._mode === "view") { this._selectHead(null); this._redraw(); this._renderZoneInfo(); return; }
    if (this._mode === "ref") {
      this._refs().push({ id: "r" + Date.now().toString(36), name: this._nextRefName(), lat: +e.latlng.lat.toFixed(8), lng: +e.latlng.lng.toFixed(8) });
      this._dirty = true; this._redraw(); this._renderMapToolbar(); return;
    }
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
  /* The demo's spray covers the zone as drawn: over the arc of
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
      // Same motion as the tiles: full circles turn one way, partial arcs sweep then
      // drop and swing back; a faint blue trail soaks in behind the jet.
      const D = c.DIRS, full = c.len >= D, sh = { span: full ? [0, 360] : [c.start * 360 / D, (c.start + c.len - 1) * 360 / D] };
      const t = Math.min(0.999, a.zoneTime / dwell), cur = PF.phase(sh, t, DEMO_PASSES), toI = (deg) => deg / 360 * D;
      const reachAt = (fi) => c.reach[((Math.round(fi) % D) + D) % D];
      const tip = (fi, r) => { const b = 2 * Math.PI * fi / D; return [c.o.lat + Math.cos(b) * r / c.ky, c.o.lng + Math.sin(b) * r / c.kx]; };
      const N = 8, TRAIL = 0.16 / DEMO_PASSES;
      for (let i = 1; i <= N; i++) {
        const ts = t - i * TRAIL / N; if (ts <= 0) break;
        const ph = PF.phase(sh, ts, DEMO_PASSES); if (!ph.on) continue;
        let f0 = toI(full || (cur.on && ph.pass === cur.pass) ? cur.a : sh.span[1]), f1 = toI(ph.a);
        if (f1 < f0) [f0, f1] = [f1, f0]; if (f1 - f0 < 0.5) continue;
        const ring = [[c.o.lat, c.o.lng]]; for (let fi = f0; fi <= f1 + 1e-6; fi += 0.5) ring.push(tip(fi, reachAt(fi)));
        L.polygon(ring, { stroke: false, fillColor: "#7cc0f5", fillOpacity: 0.34 / N, interactive: false }).addTo(this._lAnim);
      }
      const mid = toI(cur.a);
      for (let k = -2; k <= 2; k++) {
        const fi = mid + k * D / 360;                       // a tight jet: 1 degree apart
        if (!full && (fi < c.start || fi > c.start + c.len - 1)) continue;
        const r = reachAt(fi) * (cur.on ? 1 : 0.16); if (r < 0.5) continue;
        L.polyline([[c.o.lat, c.o.lng], tip(fi, r)], { color: "#cfe9ff", weight: k === 0 ? 2.5 : 1.2, opacity: (k === 0 ? 0.75 : 0.42 - 0.08 * Math.abs(k)) * (cur.on ? 1 : 0.6), interactive: false }).addTo(this._lAnim);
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
    // full throw of every numbered head (the maximum throw, or a Reach you set for it)
    if (this._lThrow) {
      this._lThrow.clearLayers();
      for (const h of this._map.heads) {
        const r = this._headReach(h), sel = this._selHead === h.id;
        L.circle([h.lat, h.lng], { radius: r.ft / FT_PER_M, color: h.zone == null ? "#8a96a0" : "#E0A33C", weight: sel ? 2 : 1.25, opacity: sel ? 0.95 : 0.7, dashArray: r.from === "max" ? "5 5" : null, fill: true, fillOpacity: sel ? 0.06 : 0.03, interactive: false })
          .bindTooltip(`${h.zone != null ? "Zone " + h.zone + ": " : ""}${r.ft.toFixed(1)} ft (${r.from === "set" ? "your reach" : "max throw"})`, { sticky: true }).addTo(this._lThrow);
      }
    }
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
    let hatched = false;
    for (const h of this._map.heads) {
      if (h.zone != null || !h.area || h.area.length < 3) continue;
      const sel = h.id === this._selHead; hatched = true;
      const shape = L.polygon(h.area.map((p) => [p.lat, p.lng]), { color: "#a9b6c0", weight: sel ? 3 : 1.5, dashArray: "5 4",
        fillColor: "url(#ws-hatch)", fillOpacity: 1, interactive: !meas }).addTo(this._lZones);
      if (!meas) shape.bindTooltip("No zone number yet \u2014 pick one for this head in Map editor \u2192 Heads", { sticky: true });
      if (!meas && !busy) shape.on("click", (ev) => { L.DomEvent.stop(ev); this._selectHead(h); this._selZone = null; this._redraw(); this._renderMapToolbar(); this._renderZoneInfo(); });
    }
    if (hatched) this._hatchDefs();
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
    if (live && sh && this._edit && (this._mode === "zone" || this._mode === "orient")) L.circle([sh.lat, sh.lng], { radius: this._headReach(sh).ft / FT_PER_M, color: "#E0A33C", weight: 1.5, dashArray: "4 4", fill: false, opacity: 0.6, interactive: false }).addTo(this._lRing);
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
      const mk = L.marker([h.lat, h.lng], { draggable: moveable || fitHead, interactive: !meas, icon: L.divIcon({ className: "", html: `<div class="hd ${sel ? "sel" : ""} ${un ? "un" : ""} ${on ? "run" : ""} ${h.located ? "loc" : ""}">${un ? "?" : h.zone}</div>`, iconSize: [22, 22], iconAnchor: [11, 11] }) }).addTo(this._lHeads);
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
    this._drawRefs();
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
  /* Every Irrigreen head throws the same distance (each is its own valve; system pressure
     sets the throw), so all heads use the throw from Settings. A Reach typed for one head
     (e.g. it has a flow restrictor) overrides it. The controller's stored shape is NOT a
     reach: it is drawn to fit the lawn, so tucked-in zones would look short-throwing. */
  // the throw of the head that waters zone n (the system maximum if no head is placed yet)
  _reachForZone(n) {
    const h = n != null ? (this._map.heads || []).find((x) => x.zone === +n) : null;
    return this._headReach(h || null);
  }
  _headReach(h) {
    if (h && h.reachFt > 0) return { ft: Math.min(40, Math.max(5, h.reachFt)), from: "set" };
    return { ft: this._maxThrow(), from: "max" };
  }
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
    if (ev.key === "Escape") {   // Escape closes the top dialog
      const ms = this.shadowRoot.querySelectorAll(".modal"); const m = ms[ms.length - 1];
      if (m) { ev.preventDefault(); const x = m.querySelector("[data-x]"); if (x) x.click(); else if (m._close) m._close(); else m.remove(); }
      return;
    }
    if (ev.key !== "Delete" && ev.key !== "Backspace") return;
    const t = (ev.composedPath && ev.composedPath()[0]) || ev.target;
    if (t && /^(INPUT|SELECT|TEXTAREA)$/.test(t.tagName || "")) return;
    if (this._tab !== "editor" || this._sub !== "heads" || this._anim || !this._selHeadObj()) return;
    ev.preventDefault(); this._deleteHead(this._selHeadObj());
  }

  /* The diagonal hatch an unnumbered head's area is filled with. Leaflet draws every
     shape into one <svg> in the overlay pane; the pattern lives in that svg's <defs>. */
  _hatchDefs() {
    const svg = this._lmap && this._lmap.getPanes().overlayPane.querySelector("svg");
    if (!svg || svg.querySelector("#ws-hatch")) return;
    const NS = "http://www.w3.org/2000/svg", defs = document.createElementNS(NS, "defs");
    defs.innerHTML = '<pattern id="ws-hatch" patternUnits="userSpaceOnUse" width="9" height="9" patternTransform="rotate(45)">' +
      '<rect width="9" height="9" fill="#a9b6c0" fill-opacity="0.08"/><line x1="0" y1="0" x2="0" y2="9" stroke="#a9b6c0" stroke-width="3" stroke-opacity="0.45"/></pattern>';
    svg.insertBefore(defs, svg.firstChild);
  }

  /* Assign (or swap) a zone number for the selected head. Zone shapes follow their heads. */
  _assignZone(n) {
    const H = this._selHeadObj(); if (!H) return;
    const zones = this._map.zones, old = H.zone;
    if (n === old) return;
    // a head's ground follows it: numbered heads keep it in zones[n], an unnumbered head keeps it as h.area
    if (n == null) { if (old != null) { if (zones[old] && zones[old].length > 2) H.area = zones[old]; delete zones[old]; } H.zone = null; this._selZone = null; }
    else {
      const other = this._map.heads.find((x) => x.zone === n && x.id !== H.id);
      const polyH = old != null ? zones[old] : H.area, polyO = zones[n];
      delete zones[n]; if (old != null) delete zones[old]; delete H.area;
      if (polyH && polyH.length > 2) zones[n] = polyH;
      if (other) { other.zone = old; if (polyO && polyO.length > 2) { if (old != null) zones[old] = polyO; else other.area = polyO; } }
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
    const pad = Math.max(36, this._maxThrow(), ...(this._map.heads || []).map((h) => this._headReach(h).ft)) + 12; minX -= pad; minY -= pad; maxX += pad; maxY += pad;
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
    const say = (t) => { const e = this.shadowRoot.getElementById("hint"); if (e) e.textContent = this._touchWords(t); };
    if (!(this._map.boundaries || []).some((b) => b.points && b.points.length >= 3)) { say("Check coverage measures your yard areas \u2014 outline at least one under Yard areas first."); return; }
    // an unnumbered head still waters its (hatched) area, so it counts here too
    const list = Object.entries(this._map.zones).filter(([, z]) => z && z.length >= 3).map(([n, z]) => ({ n: +n, z })).sort((a, b) => a.n - b.n)
      .concat((this._map.heads || []).filter((h) => h.zone == null && h.area && h.area.length >= 3).map((h) => ({ n: null, z: h.area, head: h }))).slice(0, 16);
    if (!list.length) { say("There are no zone shapes on the map to check yet."); return; }
    const G = this._yardGrid([]), mask = new Uint16Array(G.W * G.H);
    list.forEach((it, i) => G.rast(G.ft(it.z), (c) => { mask[c] |= 1 << i; }));
    const bits = (m) => { let k = 0; while (m) { m &= m - 1; k++; } return k; };
    const a = G.g * G.g, pairs = new Map(), off = new Array(list.length).fill(0), past = new Array(list.length).fill(0);
    // every placed head with its throw; each zone's own head
    const hs = (this._map.heads || []).map((h) => ({ ...this._toFeet(h.lat, h.lng), R: this._headReach(h).ft, zone: h.zone, id: h.id }));
    const own = list.map((it) => hs.find((h) => (it.head ? h.id === it.head.id : h.zone === it.n)) || null);
    let lawn = 0, wet = 0, dbl = 0, obs = 0, far = 0;
    for (let c = 0; c < mask.length; c++) {
      const m = mask[c], y = G.yard[c], k = m ? bits(m) : 0;
      const ci = c % G.W, px = G.minX + (ci + 0.5) * G.g, py = G.minY + ((c - ci) / G.W + 0.5) * G.g;
      // zone drawn past its head's throw (the head can't put water there)
      if (m) for (let i = 0; i < list.length; i++) if ((m & (1 << i)) && own[i] && Math.hypot(px - own[i].x, py - own[i].y) > own[i].R + 0.5) past[i]++;
      // dry lawn no head could reach at all, told apart from dry lawn a zone could cover
      if (y === 1 && !k && !hs.some((h) => Math.hypot(px - h.x, py - h.y) <= h.R)) far++;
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
    this._afReport = { kind: "coverage", n: list.length, lawn: lawn * a, wet: wet * a, dbl: dbl * a, obs: obs * a, far: far * a,
      per: list.map((it, i) => ({ zone: it.n, off: off[i] * a, obs: 0, past: past[i] * a })), top };
    this._renderAfReport();
  }
  _clearCoverage() { if (this._covLayer) { this._covLayer.remove(); this._covLayer = null; } }

  _afDriftVal() { return typeof this._afDrift === "number" ? this._afDrift : 2; }
  _autoFit(onlyZone) {
    if (!this._lmap || (this._anim && this._anim.autofit)) return;
    const say = (t) => { const e = this.shadowRoot.getElementById("hint"); if (e) e.textContent = this._touchWords(t); };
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
      const obsT = r.obs || 0, zl = (n) => (n == null ? "unnumbered head" : "zone " + n);
      el.innerHTML = `<div class="st"><span><b>Coverage of your zones as drawn</b></span>
        <span>Lawn watered <b>${pct}%</b> <span class="m">(${sq(r.wet)} of ${sq(r.lawn)})</span></span>
        <span>${dot("#e65050")}Dry lawn <b>${sq(r.lawn - r.wet)}</b>${r.far >= 1 ? ` <span class="m">(${sq(r.far)} of it out of every head's reach)</span>` : ""}</span>
        <span class="${r.dbl >= 50 ? "bad" : ""}">${dot("#f0b43c")}Overlap <b>${sq(r.dbl)}</b>${r.top.length ? ` <span class="m">(${r.top.map((t) => `${t.a == null || t.b == null ? zl(t.a) + " & " + zl(t.b) : `zones ${t.a} & ${t.b}`}: ${Math.round(t.v)}`).join(", ")})</span>` : ""}</span>
        <span class="${offTot >= 25 ? "bad" : ""}">${dot("#aa6ee6")}Off the yard <b>${sq(offTot + obsT)}</b>${worst.length ? ` <span class="m">(${worst.map((o) => zl(o.zone) + ": " + Math.round(o.off)).join(", ")}${obsT >= 10 ? ", on obstacles: " + Math.round(obsT) : ""})</span>` : ""}</span>
        ${(() => { const pz = (r.per || []).filter((p) => p.past >= 1); return pz.length ? `<span class="bad">Past its head's throw <b>${sq(pz.reduce((t, p) => t + p.past, 0))}</b> <span class="m">(${pz.map((p) => zl(p.zone) + ": " + Math.round(p.past)).join(", ")})</span></span>` : ""; })()}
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
    // each head's reach: its own setting (Heads → Reach) or the yard-wide maximum throw
    const all = this._map.heads.map((h) => ({ id: h.id, zone: h.zone, src: h, maxR: this._headReach(h).ft, ...this._toFeet(h.lat, h.lng) }));
    const obstacles = obs.map((o) => ft(o.points));
    const piecesFt = pieces.map((b) => ft(b.points));
    // a head on the lawn's edge may sit on, or just outside, the line you drew: spray
    // is worked out from the nearest point on the lawn, within the area it's in
    for (const h of all) {
      h.inObstacle = obs.some((o) => this._inPoly(h.src.lat, h.src.lng, o.points));
      if (!piecesFt.length) continue;
      let best = null, bd = Infinity;
      for (const P of piecesFt) {
        const sn = AL.snapIn(h.x, h.y, P, 3);
        if (sn) { const d = Math.hypot(sn.x - h.x, sn.y - h.y); if (d < bd) { bd = d; best = { P, s: sn }; } }
      }
      if (best) { h.piece = best.P; h.x = best.s.x; h.y = best.s.y; } else h.offLawn = true;
      if (!h.inObstacle && !h.offLawn) { const c = AL.clearOf(h.x, h.y, obstacles, h.piece, 1); if (c) { h.x = c.x; h.y = c.y; } else h.inObstacle = true; }
    }
    const notes = [], zones = {};
    // watershed: label the whole yard at once, then outline each head's region;
    // rays: work each zone out by looking along directions from its head
    const method = this._settings().layoutMethod === "rays" ? "rays" : "watershed";
    const ov = this._settings().seamOverlap, ws = method === "watershed"
      ? ALR.layout(all.filter((j) => !j.inObstacle && !j.offLawn), obstacles, { overlap: ov == null ? 0.5 : +ov }).polys : null;
    for (const h of all) {
      if (h.zone == null) {                               // unassigned: keeps its ground, drawn hatched until it gets a number
        const poly = ws ? (ws[h.id] || []) : (h.inObstacle || h.offLawn ? [] : AL.zoneFor(h, all.filter((j) => !j.inObstacle), h.piece || null, obstacles));
        if (poly.length > 2) h.src.area = poly.map((p) => this._toLatLng(p.x, p.y)); else delete h.src.area;
        continue;
      }
      delete h.src.area;
      if (h.inObstacle) { zones[h.zone] = []; notes.push(`zone ${h.zone} is inside an obstacle`); continue; }
      if (h.offLawn) { zones[h.zone] = []; notes.push(`zone ${h.zone}'s head is more than 3 ft outside every yard area`); continue; }
      const poly = ws ? (ws[h.id] || []) : AL.zoneFor(h, all.filter((j) => !j.inObstacle), h.piece || null, obstacles);
      zones[h.zone] = poly.map((p) => this._toLatLng(p.x, p.y));
    }
    const un = all.filter((h) => h.zone == null).length;
    if (un) notes.push(`${un} head${un > 1 ? "s have" : " has"} no zone number yet; ${un > 1 ? "their areas are" : "its area is"} hatched until you pick one`);
    this._map.zones = zones; this._dirty = true; this._zoneTool = "points"; this._redraw();
    this._animateBuild(); this._renderMapToolbar();
    if (notes.length) { this._hintNote = "Auto-layout: " + notes.join("; ") + "."; this._setHint(); }
  }

  /* Plain-words help for the editor's current tool (tooltips never show on a touch screen). */
  _toolHelp() {
    const T = {
      areas: [["Yard area", "the lawn to water. Click around its edge, then Finish area. A yard in separate pieces gets one area per piece."],
        ["Points", "drag one to move it; double-click one to delete it."]],
      obstacles: [["Obstacle", "somewhere spray should stay off: the house, beds, a patio. Zones are kept off them."],
        ["Type", "only changes the colour, so the map is easy to read."]],
      heads: [["Place", "click the map where a sprinkler head is, then pick its zone number: the one the controller uses for it."],
        ["Select / move", "click a head to drag it or change its zone. A head with no number shows as ? and its area is hatched."],
        ["Orient", "turn the controller's stored outline for this zone until it lines up with the yard."],
        ["Reference points", "fixed spots such as a house corner, used by Locate\u2026 to pin a head down with a tape measure."],
        ["Reach", "leave it blank. Every head throws the same distance, set by water pressure in Settings; set it only for a head with a flow restrictor."]],
      zones: [["Auto-layout", "splits the lawn between your heads. Each spot goes to the head that reaches it without crossing another head's ground."],
        ["Split", "watershed is the current method; rays is the older one, kept for comparison."],
        ["Edge overlap", "how far each zone sprays past the edge it shares with a neighbour. Heads land within about a foot of their aim, so a little overlap stops dry streaks."],
        ["Auto-fit", "turns each zone's stored controller shape until the zones fill the yard. \u201cHeads may move\u201d lets it nudge heads too."],
        ["Check coverage", "shades dry lawn red, lawn watered twice amber and spray off the yard violet."],
        ["Profile", "a saved set of zone shapes, for example a summer and a spring layout."]],
    };
    for (const k of Object.keys(T)) T[k].push(["Keyboard", "Tab to the map, move it with the arrow keys and press Enter to add a point at the cross" + (k === "heads" ? " (with Select / move, Enter moves the selected head there)." : ".")]);
    if (window.matchMedia && matchMedia("(pointer:coarse)").matches) for (const k of Object.keys(T)) T[k].pop();
    return `<dl>${(T[this._sub] || []).map(([k, v]) => `<div><dt>${k}</dt><dd>${this._touchWords(v)}</dd></div>`).join("")}</dl>`;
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
      row2 = `<span class="seg">${ht("place", "Place")}${ht("move", "Select / move")}${ht("orient", "Orient")}${ht("refs", "Reference points")}</span>
        <button id="locate" ${sh ? "" : "disabled"} title="pin this head down precisely: tape measure from reference points, or an RTK mower or handheld receiver">Locate…</button>
        <span class="lbl">Zone</span><select id="assign" ${sh ? "" : "disabled"}>${aopts}</select>
        ${sh ? (() => { const r = this._headReach(sh); return `<span class="lbl" title="How far this head throws, for Auto-layout. Leave blank: every head throws the same distance, the maximum throw in Settings. Only set it for a head that throws differently, e.g. one with a flow restrictor.">Reach</span><input id="reach" type="number" min="5" max="40" step="0.5" style="width:64px" value="${sh.reachFt > 0 ? sh.reachFt : ""}" placeholder="${r.from === "set" ? "" : r.ft.toFixed(1)}"><span class="lbl">ft</span>${(() => {
          // the controller says this head has a flow restrictor: it may throw shorter than
          // the rest, but by how much isn't known, so point it out rather than guess
          const zp = sh.zone != null ? ((this._data || {}).zone_prefs || {})[String(sh.zone)] : null;
          return zp && zp.has_flow_restrictor && !(sh.reachFt > 0) ? `<span class="lbl" style="color:var(--warn,#E0A33C)" title="The controller says this head has a flow restrictor fitted. If it throws shorter than your other heads, measure it and enter its Reach, so Auto-layout doesn't plan past it.">flow restrictor: check reach</span>` : "";
        })()}`; })() : ""}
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
        <button id="auto" class="prim" ${assigned.length ? "" : "disabled"} title="draw each zone as the area its head reaches before a neighbour's, the yard edge or an obstacle">Auto-layout</button>
        ${this._anim && this._anim.autofit ? `<button id="afstop" class="on">Stop auto-fit</button>`
          : `<button id="autofit" ${assigned.some((h) => this._ctrlShape(h)) ? "" : "disabled"} title="Turn each head's stored controller shape until the zones fill your yard and fit against each other">Auto-fit</button>
        ${sh && sh.zone != null && this._ctrlShape(sh) ? `<button id="autofit1" title="Fit only this zone, against the others as they are">Auto-fit zone ${sh.zone}</button>` : ""}
        <select id="afdrift" title="How far Auto-fit may move each head from where you placed it">${[[0, "Heads stay put"], [2, "Heads may move 2 ft"], [5, "Heads may move 5 ft"], [10, "Heads may move 10 ft"]]
          .map(([v, l]) => `<option value="${v}" ${v === this._afDriftVal() ? "selected" : ""}>${l}</option>`).join("")}</select>`}
        <button id="covchk" ${Object.values(this._map.zones).some((z) => z && z.length >= 3) || this._map.heads.some((h) => h.zone == null && h.area && h.area.length >= 3) ? "" : "disabled"} title="measure gaps, overlap and spray off the yard for the zones as drawn">Check coverage</button>
        <button id="loadall" ${assigned.some((h) => this._ctrlShape(h)) ? "" : "disabled"} title="place every numbered head's stored controller outline on the map, as oriented now">Load controller shapes</button>
        <select id="almethod" title="How Auto-layout divides the yard. Watershed labels every 3 in square of lawn with the head that reaches it most easily, then outlines each head's squares. Rays looks out along directions from each head.">
          <option value="watershed" ${this._settings().layoutMethod !== "rays" ? "selected" : ""}>Split: watershed (best)</option>
          <option value="rays" ${this._settings().layoutMethod === "rays" ? "selected" : ""}>Split: rays (older)</option></select>
        ${(() => { const ov = this._settings().seamOverlap == null ? 0.5 : +this._settings().seamOverlap, rays = this._settings().layoutMethod === "rays";
          return `<select id="alov" ${rays ? "disabled" : ""} title="${rays ? "Seam overlap is for the watershed method." : "How far each zone sprays past the line where it meets a neighbour. Heads land within about a foot of where they aim, so some overlap stops dry streaks along the seams. Only where the head can actually reach and see."}">
            ${[[0, "minimal"], [0.5, "6 in"], [1, "1 ft"], [1.5, "1.5 ft"]].map(([v, l]) => `<option value="${v}" ${Math.abs(v - ov) < 1e-6 ? "selected" : ""}>Edge overlap: ${l}</option>`).join("")}</select>`; })()}
        <select id="profsel" title="load a saved set of zone shapes"><option value="">Profile: ${this._esc(this._activeName())}</option>${(this._map.profiles || []).map((p) => `<option value="${p.id}">Load: ${this._esc(p.name)}</option>`).join("")}</select>`;
    }
    tb.innerHTML = `<div class="tools"><span class="lbl">Editing:</span><span class="seg">${seg("areas", "Yard areas")}${seg("obstacles", "Obstacles")}${seg("heads", "Heads")}${seg("zones", "Zones")}</span>
        <span class="spacer"></span><button id="tbhelp" class="${this._tbHelp ? "on" : ""}" aria-expanded="${this._tbHelp ? "true" : "false"}">? Help</button>${saveBtn}</div>
      <div class="tools sub">${row2}</div>${this._tbHelp ? `<div class="tbhelp">${this._toolHelp()}</div>` : ""}`;
    const on = (id, fn) => { const el = tb.querySelector("#" + id); if (el) el.addEventListener(el.tagName === "SELECT" ? "change" : "click", () => fn(el)); };
    on("tbhelp", () => { this._tbHelp = !this._tbHelp; this._renderMapToolbar(); });
    tb.querySelectorAll("[data-sub]").forEach((b) => b.addEventListener("click", () => { this._hintNote = null; this._finishShape(true); this._sub = b.dataset.sub; this._applyMode(); this._renderMapToolbar(); this._redraw(); }));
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
    on("locate", () => this._openLocate());
    const rch = tb.querySelector("#reach"); if (rch) rch.addEventListener("change", () => {
      const h = this._selHeadObj(); if (!h) return; const v = parseFloat(rch.value);
      if (v >= 5 && v <= 40) h.reachFt = v; else delete h.reachFt;
      this._dirty = true; this._renderMapToolbar(); this._redraw();
    });
    on("zonesel", (el) => { const n = parseInt(el.value, 10); if (isNaN(n)) return; this._selectHead(this._map.heads.find((h) => h.zone === n)); this._renderMapToolbar(); this._redraw(); });
    on("auto", () => this._autoLayout());
    on("alov", (el) => { if (!this._map.settings) this._map.settings = Object.assign({}, DEFAULT_SETTINGS); this._map.settings.seamOverlap = Math.max(0, Math.min(1.5, parseFloat(el.value) || 0)); this._dirty = true; });
    on("almethod", (el) => { if (!this._map.settings) this._map.settings = Object.assign({}, DEFAULT_SETTINGS); this._map.settings.layoutMethod = el.value === "rays" ? "rays" : "watershed"; this._dirty = true; this._renderMapToolbar(); });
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
    if (this._hintNote && this._edit) { h.textContent = this._hintNote; return; }   // a result note stays until the next edit
    const sh = this._selHeadObj();
    if (!this._edit) return;
    const z = this._selZone != null ? "zone " + this._selZone : null;
    const map = {
      boundary: this._curBound != null ? "Click the map to add points to this yard area, then Finish area. Separate pieces of yard are separate areas." : "Drag a point to move it; double-click a point to delete it. + New yard area starts another piece.",
      obstacle: this._curObs != null ? `Click the map to outline the ${this._obsType || "house"}, then Finish obstacle. Auto-layout keeps spray off these.` : "Drag a point to move it; double-click to delete. + New obstacle outlines a house, bed or patio.",
      head: "Click the map to drop a head. It starts unnumbered (?) — pick its zone in the Zone menu. Place stays on until you pick another tool; a stray head can be removed with Delete head.",
      ref: `Click the map to add a reference point (${this._refs().length} so far): a house corner, fence post or driveway corner you can hook a tape on. Drag to adjust; double-click to remove. Then select a head and press Locate…`,
      headsel: "Click a head to select it, then drag to move it. Delete head (or the Delete key) removes it.",
      orient: sh ? (this._ctrlShape(sh) ? "Drag the orange handle until the dotted outline (the controller's stored shape) lines up with the yard. Flip Sweep if it comes out mirrored, then Use controller shape." : "Drag the orange handle to where this head's stream points at startup.") : "Click a head to orient it.",
      zone: this._isFitting() ? `Fitting ${z}: drag the head to move its outline and the \u21bb handle to turn it until it matches the lawn (flip Sweep if it's mirrored). This sets where the head is and which way it faces. Edit points switches to point-by-point editing.` : z ? `Editing ${z}: click the map to add a point, drag to move, double-click to delete. Dashed ring = ${(() => { const r = this._reachForZone(this._selZone); return r.ft.toFixed(1) + " ft, " + (r.from === "set" ? "the Reach you set for this head" : "this system's maximum throw (Settings)"); })()}. Points ${(this._map.zones[this._selZone] || []).length} / ${MAX_POINTS}.` : "Pick a zone (or click one on the map) to edit its shape.",
    };
    let t = map[this._mode] || "";
    if (sh && sh.zone == null && this._sub === "heads" && this._headTool !== "place") t = "This head has no zone number — pick one in the Zone menu. " + t;
    h.textContent = this._touchWords(t);
  }
  /* Hints are written for a mouse; on a touch screen say tap, and drop keyboard-only tips. */
  _touchWords(t) {
    if (!t || !(window.matchMedia && matchMedia("(pointer:coarse)").matches)) return t;
    return t.replace(/ \(or the Delete key\)/g, "").replace(/[Dd]ouble-click/g, (m) => (m[0] === "D" ? "Double-tap" : "double-tap"))
      .replace(/\b([Cc])lick(s|ing|ed)?\b/g, (m, c, e) => (c === "C" ? "T" : "t") + "ap" + (e === "ing" ? "ping" : e === "ed" ? "ped" : e || ""));
  }
  _esc(s) { return String(s == null ? "" : s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c])); }
}
customElements.define("watershed-panel", WatershedPanel);
