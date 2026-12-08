// Randomized test battery for Auto-layout: raster (watershed) vs rays.
// Every check is measured independently of the layout code (exact line-of-sight on a
// separate, offset grid), so a bug in the layout can't hide behind its own maths.
// usage: node layout_battery.js <panel.js> [trials] [seed]
const fs = require("fs");
const src = fs.readFileSync(process.argv[2], "utf8");
const lib = new Function(src.slice(0, src.indexOf("class WatershedPanel")) + "\nreturn { AL, ALR: typeof ALR !== 'undefined' ? ALR : null, MAX_POINTS };")();
const { AL, ALR, MAX_POINTS } = lib;
const TRIALS = +(process.argv[3] || 200);
// seam overlap (ft) for the watershed method; also checked: every spot within that far of
// a head's own ground, that the head can water, must be inside its zone
const OVERLAP = +(process.env.OVERLAP || 0), VARY = !!+(process.env.VARY || 0);
let seed = +(process.argv[4] || 1);
const rnd = () => { seed = (seed * 1664525 + 1013904223) % 4294967296; return seed / 4294967296; };
const U = (a, b) => a + (b - a) * rnd();

// ---------- independent geometry ----------
function segCross(ax, ay, bx, by, cx, cy, dx, dy) {
  const o = (px, py, qx, qy, rx, ry) => (qx - px) * (ry - py) - (qy - py) * (rx - px);
  const d1 = o(ax, ay, bx, by, cx, cy), d2 = o(ax, ay, bx, by, dx, dy), d3 = o(cx, cy, dx, dy, ax, ay), d4 = o(cx, cy, dx, dy, bx, by);
  return d1 * d2 < 0 && d3 * d4 < 0;
}
function inPoly(x, y, P) { let c = false; for (let i = 0, j = P.length - 1; i < P.length; j = i++) { const a = P[i], b = P[j]; if ((a.y > y) !== (b.y > y) && x < (b.x - a.x) * (y - a.y) / (b.y - a.y) + a.x) c = !c; } return c; }
// exact: can head h water point p? within reach, inside its yard, straight line not
// crossing an obstacle or leaving the yard
function canWater(h, px, py, yard, obs) {
  const d = Math.hypot(px - h.x, py - h.y); if (d > h.maxR + 1e-9) return false;
  if (!inPoly(px, py, yard)) return false;
  for (const O of obs) { if (inPoly(px, py, O)) return false; for (let i = 0; i < O.length; i++) { const a = O[i], b = O[(i + 1) % O.length]; if (segCross(h.x, h.y, px, py, a.x, a.y, b.x, b.y)) return false; } }
  for (let i = 0; i < yard.length; i++) { const a = yard[i], b = yard[(i + 1) % yard.length]; if (segCross(h.x, h.y, px, py, a.x, a.y, b.x, b.y)) return false; }
  return true;
}
function selfCrossing(P) {
  const n = P.length;
  for (let i = 0; i < n; i++) for (let k = i + 2; k < n; k++) {
    if (i === 0 && k === n - 1) continue;
    const a = P[i], b = P[(i + 1) % n], c = P[k], d = P[(k + 1) % n];
    if (segCross(a.x, a.y, b.x, b.y, c.x, c.y, d.x, d.y)) return true;
  }
  return false;
}
const area = (P) => Math.abs(P.reduce((s, p, i) => { const q = P[(i + 1) % P.length]; return s + p.x * q.y - q.x * p.y; }, 0)) / 2;

// ---------- random yards ----------
function randomYard() {
  const cx = 70, cy = 70, n = 6 + Math.floor(rnd() * 9), base = U(35, 65), yard = [];
  for (let i = 0; i < n; i++) { const a = (i + U(0.1, 0.9)) / n * 2 * Math.PI, r = base * U(0.6, 1.15); yard.push({ x: cx + r * Math.cos(a), y: cy + r * Math.sin(a) }); }
  const obs = [];
  const no = Math.floor(rnd() * 4);
  for (let t = 0; t < 40 && obs.length < no; t++) {
    const ox = U(cx - base * 0.6, cx + base * 0.6), oy = U(cy - base * 0.6, cy + base * 0.6), w = U(6, 28), hh = U(6, 24), rot = U(0, Math.PI);
    const corners = [[-w, -hh], [w, -hh], [w, hh], [-w, hh]].map(([a, b]) => ({ x: ox + (a * Math.cos(rot) - b * Math.sin(rot)) / 2, y: oy + (a * Math.sin(rot) + b * Math.cos(rot)) / 2 }));
    if (corners.every((c) => inPoly(c.x, c.y, yard)) && !obs.some((O) => O.some((c) => inPoly(c.x, c.y, corners)) || corners.some((c) => inPoly(c.x, c.y, O)))) obs.push(corners);
  }
  const heads = [], nh = 3 + Math.floor(rnd() * 8), yardR = Math.round(U(18, 34) * 2) / 2;
  for (let t = 0; t < 400 && heads.length < nh; t++) {
    let x, y;
    if (rnd() < 0.4) { const i = Math.floor(rnd() * yard.length), a = yard[i], b = yard[(i + 1) % yard.length], s = rnd(); x = a.x + (b.x - a.x) * s + U(-0.8, 0.8); y = a.y + (b.y - a.y) * s + U(-0.8, 0.8); }
    else { x = U(cx - base, cx + base); y = U(cy - base, cy + base); if (!inPoly(x, y, yard)) continue; }
    if (obs.some((O) => inPoly(x, y, O))) continue;
    if (heads.some((h) => Math.hypot(h.x - x, h.y - y) < 8)) continue;
    // Irrigreen heads all throw the same distance (system pressure), so one throw per yard;
    // VARY=1 gives every head its own (as if each had a different Reach typed in)
    heads.push({ id: String(heads.length + 1), x, y, maxR: VARY ? Math.round(U(12, 38) * 2) / 2 : yardR });
  }
  // as the panel does: heads just off the lawn are moved onto it
  // (and, as the panel does, a head that lands just inside an obstacle drawn to the edge
  // is moved out of it, or left out if it can't be)
  const kept = [];
  for (const h of heads) {
    const s = AL.snapIn(h.x, h.y, yard, 3); if (!s) continue;
    const c = AL.clearOf(s.x, s.y, obs, yard, 1); if (!c) continue;
    h.x = c.x; h.y = c.y; h.piece = yard; kept.push(h);
  }
  return { yard, obs, heads: kept };
}

function nearEdge(x, y, Y, e) {
  for (const P of [Y.yard, ...Y.obs]) for (let i = 0; i < P.length; i++) if (AL.segDist(x, y, P[i], P[(i + 1) % P.length]) < e) return true;
  return false;
}
function runMethod(method, Y) {
  if (method === "raster") return Object.defineProperty(ALR.layout(Y.heads, Y.obs, { overlap: OVERLAP }).polys, "__method", { value: "raster" });
  if (false) return ALR.layout(Y.heads, Y.obs, { overlap: OVERLAP }).polys;
  const out = {}; for (const h of Y.heads) out[h.id] = AL.zoneFor(h, Y.heads, Y.yard, Y.obs); return out;
}

// ---------- measure ----------
function measure(Y, polys) {
  const G = 0.4, off = 0.13;   // independent grid
  let xs = Y.yard.map((p) => p.x), ys = Y.yard.map((p) => p.y);
  const x0 = Math.min(...xs) - 2, x1 = Math.max(...xs) + 2, y0 = Math.min(...ys) - 2, y1 = Math.max(...ys) + 2;
  const W = Math.ceil((x1 - x0) / G), H = Math.ceil((y1 - y0) / G);
  const dry = new Uint8Array(W * H), spill = new Uint8Array(W * H), thick = new Uint8Array(W * H);
  // a spot in two zones should be near the edge of one of them (the seam band); far inside
  // both is a patch watered twice for no reason
  const edgeDist = (x, y, P) => { let m = Infinity; for (let q = 0; q < P.length; q++) m = Math.min(m, AL.segDist(x, y, P[q], P[(q + 1) % P.length])); return m; };
  let need = 0, gap = 0, dbl = 0, spillN = 0, across = 0;
  const crossLen = (h, k, x, y, PP) => { const d = Math.hypot(x - h.x, y - h.y); let c = 0;
    for (let t = 0.2; t < d; t += 0.2) { const qx = h.x + (x - h.x) * t / d, qy = h.y + (y - h.y) * t / d;
      if (PP.some((Q, q) => q !== k && Q.length >= 3 && inPoly(qx, qy, Q))) c += 0.2; }
    return c; };
  const P = Y.heads.map((h) => polys[h.id] || []);
  for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) {
    const x = x0 + i * G + off, y = y0 + j * G + off;
    const inside = P.map((poly) => poly.length >= 3 && inPoly(x, y, poly));
    // spraying where its own head can't actually water (off the yard, through a wall, past its throw)
    // more than one pixel in from the outline counts; the outline itself is allowed a few inches
    // allowed: up to 0.3 ft (3.6 in) past ground the head can water - an outline's edge
    // tolerance. Measured as a true distance, not along the grid axes.
    Y.heads.forEach((h, k) => {
      if (!inside[k] || canWater(h, x, y, Y.yard, Y.obs)) return;
      const e = 0.3, hh = { ...h, maxR: h.maxR + e };
      let ok = false;
      for (let a = 0; a < 16 && !ok; a++) { const c = Math.cos(a * Math.PI / 8), d = Math.sin(a * Math.PI / 8);
        for (const m of [0.1, 0.2, 0.3]) if (canWater(hh, x + c * m, y + d * m, Y.yard, Y.obs)) { ok = true; break; } }
      if (!ok) { spill[j * W + i] = 1; spillN++; }
    });
    if (!Y.heads.some((h) => canWater(h, x, y, Y.yard, Y.obs))) continue;
    // the outermost 2 in along the lawn edge and obstacles isn't counted either way:
    // hand-drawn lines aren't that accurate, and the same allowance applies to overspray
    if (nearEdge(x, y, Y, 0.15)) continue;
    const nIn = inside.filter(Boolean).length;
    // dry lawn that every head able to water it could only reach by spraying across more
    // than 3 ft of other zones is left dry on purpose: counted separately, not as a gap
    if (!nIn && !Y.heads.some((h, k) => canWater(h, x, y, Y.yard, Y.obs) && crossLen(h, k, x, y, P) <= 3.25)) { across++; continue; }
    need++;
    const n = inside.filter(Boolean).length;
    if (!n) { gap++; dry[j * W + i] = 1; } if (n > 1) dbl++;
    if (n > 1) { const ks = inside.map((v, q) => v ? q : -1).filter((q) => q >= 0);
      let near = false; for (const q of ks) if (edgeDist(x, y, P[q]) <= OVERLAP + 0.75) { near = true; break; }
      if (!near) thick[j * W + i] = 1; }
  }
  const biggest = (M) => { const seen = new Uint8Array(W * H); let best = 0;
    for (let s = 0; s < W * H; s++) { if (!M[s] || seen[s]) continue; let c = 0; const st = [s]; seen[s] = 1;
      while (st.length) { const p = st.pop(); c++; const i = p % W, j = (p - i) / W;
        for (const q of [i > 0 ? p - 1 : -1, i < W - 1 ? p + 1 : -1, j > 0 ? p - W : -1, j < H - 1 ? p + W : -1]) if (q >= 0 && M[q] && !seen[q]) { seen[q] = 1; st.push(q); } }
      best = Math.max(best, c); }
    return best * G * G; };
  // seam overlap check (independent ownership: least distance / reach among heads that
  // can water the spot)
  let ovMiss = 0, ovNeed = 0; const ovDry = new Uint8Array(W * H);
  if (OVERLAP > 0 && polys.__method === "raster") {
    // ownership worked out here independently, by brute force: every (spot, head that can
    // water it) pair in order of distance / reach; a head takes a free spot unless the
    // straight line to it crosses more than 1 ft of spots other heads already took
    const own = new Int16Array(W * H).fill(-1), can = Y.heads.map(() => new Uint8Array(W * H)), pairs = [];
    for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) {
      const x = x0 + i * G + off, y = y0 + j * G + off;
      Y.heads.forEach((h, k) => { if (canWater(h, x, y, Y.yard, Y.obs)) { can[k][j * W + i] = 1; pairs.push([Math.hypot(x - h.x, y - h.y) / h.maxR, j * W + i, k]); } });
    }
    pairs.sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]);
    for (const [, idx, k] of pairs) {
      if (own[idx] >= 0) continue;
      const h = Y.heads[k], i = idx % W, j = (idx - i) / W, x = x0 + i * G + off, y = y0 + j * G + off, d = Math.hypot(x - h.x, y - h.y);
      let f = 0;
      for (let t = G / 2; t < d - G && f <= 1; t += G / 2) { const qi = Math.round((h.x + (x - h.x) * t / d - x0 - off) / G), qj = Math.round((h.y + (y - h.y) * t / d - y0 - off) / G);
        if (qi >= 0 && qj >= 0 && qi < W && qj < H) { const o = own[qj * W + qi]; if (o >= 0 && o !== k) f += G / 2; } }
      if (f <= 1) own[idx] = k;
    }
    // a spot counts as a head's own only if most of its neighbours are too: a thin spike
    // of ground (a sightline between obstacles) may go to a neighbour, which waters it anyway
    const solid = new Int16Array(W * H).fill(-1);
    for (let j = 1; j < H - 1; j++) for (let i = 1; i < W - 1; i++) { const o = own[j * W + i]; if (o < 0) continue; let c = 0;
      for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) if ((di || dj) && own[(j + dj) * W + i + di] === o) c++;
      if (c >= 5) solid[j * W + i] = o; }
    // ...and only the patch joined to the head itself: a head's zone is one piece, so a
    // detached patch of its ground is watered by a neighbour, and so is the band round it
    Y.heads.forEach((h, k) => {
      const seen = new Uint8Array(W * H); let bestPix = null, bestD = Infinity;
      for (let s0 = 0; s0 < W * H; s0++) { if (solid[s0] !== k || seen[s0]) continue;
        const st = [s0], pix = []; seen[s0] = 1; let dmin = Infinity;
        while (st.length) { const q = st.pop(); pix.push(q); const i = q % W, j = (q - i) / W; dmin = Math.min(dmin, Math.hypot(x0 + i * G + off - h.x, y0 + j * G + off - h.y));
          for (const q2 of [i > 0 ? q - 1 : -1, i < W - 1 ? q + 1 : -1, j > 0 ? q - W : -1, j < H - 1 ? q + W : -1]) if (q2 >= 0 && !seen[q2] && solid[q2] === k) { seen[q2] = 1; st.push(q2); } }
        if (dmin < bestD) { bestD = dmin; bestPix = pix; } }
      const keep = new Set(bestPix || []);
      for (let q = 0; q < W * H; q++) if (solid[q] === k && !keep.has(q)) solid[q] = -1;
    });
    const rad = OVERLAP - 0.35, n = Math.ceil(rad / G);
    for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) {
      const idx = j * W + i, o = own[idx]; if (o < 0) continue;
      const x = x0 + i * G + off, y = y0 + j * G + off;
      if (nearEdge(x, y, Y, 0.15)) continue;
      Y.heads.forEach((h, k) => {
        if (k === o || !can[k][idx]) return;
        let near = false;
        for (let dj = -n; dj <= n && !near; dj++) for (let di = -n; di <= n; di++) { const ii = i + di, jj = j + dj; if (ii < 0 || jj < 0 || ii >= W || jj >= H) continue; if (solid[jj * W + ii] === k && Math.hypot(di, dj) * G <= rad) { near = true; break; } }
        if (!near) return;
        ovNeed++;
        const P = polys[h.id]; if (!(P && P.length >= 3 && inPoly(x, y, P))) { ovMiss++; ovDry[idx] = 1; }
      });
    }
  }
  const simple = Y.heads.every((h) => !(polys[h.id] && polys[h.id].length >= 3 && selfCrossing(polys[h.id])));
  const cap = Y.heads.every((h) => !polys[h.id] || polys[h.id].length <= MAX_POINTS);
  // own ground: the spot 1 ft from the head toward its zone's middle is in its zone (when it has one)
  const own = Y.heads.every((h) => { const p = polys[h.id]; if (!p || p.length < 3) return true;
    const mx = p.reduce((s, q) => s + q.x, 0) / p.length - h.x, my = p.reduce((s, q) => s + q.y, 0) / p.length - h.y, d = Math.hypot(mx, my) || 1;
    return inPoly(h.x + mx / d * 0.6, h.y + my / d * 0.6, p) || p.some((q) => Math.hypot(q.x - h.x, q.y - h.y) < 1e-6); });
  const lostHeads = Y.heads.filter((h) => { const p = polys[h.id]; const canAny = canWater(h, h.x + 1, h.y, Y.yard, Y.obs) || canWater(h, h.x - 1, h.y, Y.yard, Y.obs) || canWater(h, h.x, h.y + 1, Y.yard, Y.obs) || canWater(h, h.x, h.y - 1, Y.yard, Y.obs); return canAny && (!p || p.length < 3 || area(p) < 4); }).length;
  return { acrossSqft: across * G * G, thickBlob: biggest(thick), ovPct: 100 * ovMiss / Math.max(1, ovNeed), ovBlob: OVERLAP > 0 ? biggest(ovDry) : 0, need, gapPct: 100 * gap / Math.max(1, need), dryBlob: biggest(dry), dblPct: 100 * dbl / Math.max(1, need), spillBlob: biggest(spill), simple, cap, own, lostHeads };
}

// ---------- run ----------
const methods = ALR ? ["raster", "rays"] : ["rays"];
const LIM = { gapPct: 0.5, dryBlob: 1.0, spillBlob: 1.0 };
const tally = {}; for (const m of methods) tally[m] = { fail: 0, worst: { gapPct: 0, dryBlob: 0, spillBlob: 0, dblPct: 0, ovBlob: 0, ovPct: 0, thickBlob: 0 }, sum: { gapPct: 0, dblPct: 0, across: 0 }, why: {}, ms: 0, stab: 0, det: 0 };
for (let t = 0; t < TRIALS; t++) {
  const Y = randomYard(); if (Y.heads.length < 2) continue;
  for (const m of methods) {
    const T = tally[m], t0 = Date.now(), polys = runMethod(m, Y); T.ms += Date.now() - t0;
    const r = measure(Y, polys), why = [];
    if (!r.simple) why.push("self-crossing outline");
    if (!r.cap) why.push("over point cap");
    if (!r.own) why.push("head outside its zone");
    if (r.lostHeads) why.push("head lost its zone");
    if (r.gapPct > LIM.gapPct) why.push("uncovered > 0.5%");
    if (r.dryBlob > LIM.dryBlob) why.push("dry spot > 1 sq ft");
    if (r.spillBlob > LIM.spillBlob) why.push("spray where head can't water > 1 sq ft");
    if (r.ovBlob > 1) why.push("seam overlap short > 1 sq ft");
    if (r.thickBlob > 2) why.push("patch watered twice > 2 sq ft");
    for (const k of ["gapPct", "dryBlob", "spillBlob", "dblPct", "ovBlob", "ovPct", "thickBlob"]) T.worst[k] = Math.max(T.worst[k], r[k]);
    T.sum.gapPct += r.gapPct; T.sum.dblPct += r.dblPct; T.sum.across += r.acrossSqft || 0; T.worst.across = Math.max(T.worst.across || 0, r.acrossSqft || 0);
    // stability: raise one head's reach in 0.5 ft steps; its zone must not shrink and
    // nothing may start failing
    const k = Math.floor(rnd() * Y.heads.length), h = Y.heads[k], R0 = h.maxR;
    let prev = area(polys[h.id] || []) || 0, stable = true;
    for (let s = 1; s <= 4; s++) {
      h.maxR = R0 + 0.5 * s; const p2 = runMethod(m, Y), a2 = area(p2[h.id] || []) || 0;
      if (a2 < prev * 0.98 - 1) stable = false;
      if (Y.heads.some((q) => p2[q.id] && p2[q.id].length >= 3 && selfCrossing(p2[q.id]))) stable = false;
      prev = a2;
    }
    h.maxR = R0;
    if (!stable) { T.stab++; why.push("unstable when reach changes"); }
    // determinism
    if (JSON.stringify(runMethod(m, Y)) !== JSON.stringify(polys)) { T.det++; why.push("not deterministic"); }
    if (why.length) { T.fail++; for (const w of why) T.why[w] = (T.why[w] || 0) + 1; if (process.env.SHOW && m === process.env.SHOW && T.fail <= 3) console.log(`  ${m} trial ${t}:`, why.join("; "), JSON.stringify(r)); }
  }
}
for (const m of methods) {
  const T = tally[m];
  if (m === methods[0]) console.log(VARY ? "(every head its own throw)" : "(all heads the same throw, as on Irrigreen)");
  if (OVERLAP > 0 && m === "raster") console.log(`(seam overlap ${OVERLAP} ft: worst share of the overlap band missed ${T.worst.ovPct.toFixed(2)}%, largest missed patch ${T.worst.ovBlob.toFixed(2)} sq ft)`);
  console.log(`${m}: ${TRIALS - T.fail}/${TRIALS} yards pass · mean uncovered ${(T.sum.gapPct / TRIALS).toFixed(3)}% (worst ${T.worst.gapPct.toFixed(2)}%) · worst dry spot ${T.worst.dryBlob.toFixed(2)} sq ft · worst spray-where-it-can't ${T.worst.spillBlob.toFixed(2)} sq ft · mean overlap ${(T.sum.dblPct / TRIALS).toFixed(2)}% (largest patch watered twice away from a seam ${T.worst.thickBlob.toFixed(2)} sq ft) · ${(T.ms / TRIALS).toFixed(0)} ms/yard`);
  console.log(`   lawn left dry because the only head that can water it would spray across >3 ft of another zone: mean ${(T.sum.across / TRIALS).toFixed(1)} sq ft/yard, worst ${(T.worst.across || 0).toFixed(1)} sq ft`);
  if (T.fail) console.log("   failures:", JSON.stringify(T.why));
}
process.exit(tally[methods[0]].fail ? 1 : 0);
