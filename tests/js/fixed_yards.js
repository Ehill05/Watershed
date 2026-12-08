// Hand-made yards (incl. one shaped like a house + garage L with three heads at the inside
// corner) checked with the battery's independent measurements, plus a full reach sweep:
// every head's reach from 12 to 38 ft in 1 ft steps, one at a time.
const battery = require("fs").readFileSync(__dirname + "/layout_battery.js", "utf8");
eval(battery.slice(0, battery.indexOf("// ---------- run ----------")).replace(/^const /gm, "var ").replace(/^let /gm, "var "));
const sq = (w, h) => [{x:0,y:0},{x:w,y:0},{x:w,y:h},{x:0,y:h}];
const yards = [
  ["equal reach", sq(80, 70), [[{x:30,y:40},{x:55,y:40},{x:55,y:70},{x:30,y:70}]],
    [{id:"8",x:22,y:42,maxR:28},{id:"1",x:20,y:18,maxR:28},{id:"2",x:60,y:15,maxR:28},{id:"3",x:68,y:45,maxR:28}]],
  ["very different reach (15 vs 35)", sq(80, 70), [[{x:30,y:40},{x:55,y:40},{x:55,y:70},{x:30,y:70}]],
    [{id:"8",x:22,y:42,maxR:15},{id:"1",x:20,y:18,maxR:35},{id:"2",x:60,y:15,maxR:35},{id:"3",x:68,y:45,maxR:20}]],
  ["heads on the yard edge", [{x:0,y:0},{x:100,y:0},{x:110,y:60},{x:60,y:100},{x:5,y:90}], [[{x:40,y:40},{x:65,y:40},{x:65,y:60},{x:40,y:60}]],
    [{id:"1",x:0.5,y:20,maxR:30},{id:"2",x:50,y:1,maxR:32},{id:"3",x:99,y:5,maxR:25},{id:"4",x:105,y:45,maxR:30},{id:"5",x:62,y:97,maxR:28},{id:"6",x:8,y:85,maxR:30},{id:"7",x:30,y:62,maxR:18},{id:"8",x:38,y:38,maxR:12}]],
  ["house in the middle, heads all round", [{x:10,y:5},{x:115,y:12},{x:112,y:110},{x:20,y:115},{x:4,y:60}], [[{x:45,y:45},{x:80,y:45},{x:80,y:75},{x:45,y:75}]],
    [{id:"1",x:25,y:25,maxR:30},{id:"2",x:60,y:20,maxR:26},{id:"3",x:95,y:28,maxR:32},{id:"4",x:100,y:70,maxR:24},{id:"5",x:92,y:100,maxR:30},{id:"6",x:55,y:100,maxR:28},{id:"7",x:22,y:95,maxR:34},{id:"8",x:20,y:60,maxR:20}]],
  // lawn wraps an L of house + garage; heads 1, 2, 3 sit round the inside corner,
  // 8 is by the garage's back wall
  ["house + garage L, three heads at the corner (all 30 ft)", [{x:0,y:0},{x:120,y:0},{x:120,y:90},{x:0,y:90}],
    [[{x:40,y:45},{x:75,y:45},{x:75,y:90},{x:40,y:90}], [{x:75,y:60},{x:100,y:60},{x:100,y:90},{x:75,y:90}]],
    [{id:"1",x:77,y:57,maxR:30},{id:"2",x:72,y:42,maxR:30},{id:"3",x:103,y:58,maxR:30},{id:"8",x:102,y:88,maxR:30},{id:"4",x:20,y:20,maxR:30},{id:"5",x:38,y:70,maxR:30},{id:"6",x:110,y:15,maxR:30},{id:"7",x:60,y:12,maxR:30}]],
  // a wedge of lawn between a deck and the house corner, three heads round it: the
  // corner where a zone once overlapped its neighbour in a whole triangle
  (() => { const rot = (pts, a, cx, cy) => pts.map(([x, y]) => ({ x: cx + (x - cx) * Math.cos(a) - (y - cy) * Math.sin(a), y: cy + (x - cx) * Math.sin(a) + (y - cy) * Math.cos(a) }));
    return ["deck beside the house corner", [{x:0,y:0},{x:110,y:0},{x:110,y:80},{x:0,y:80}],
      [rot([[62,0],[110,0],[110,8],[80,8],[80,30],[62,30]], 0.35, 62, 30), rot([[38,22],[58,22],[58,38],[38,38]], 0.35, 62, 30)],
      [{id:"1",x:22,y:40,maxR:28},{id:"2",x:64,y:58,maxR:28},{id:"3",x:88,y:36,maxR:28}]]; })(),
];
let fails = 0; const methods = ["raster", "rays"];
for (const [name, yard, obs, heads] of yards) for (const m of methods) {
  const Y = { yard, obs, heads: heads.map((h) => ({ ...h })) };
  for (const h of Y.heads) { const s = AL.snapIn(h.x, h.y, yard, 3) || h, c = AL.clearOf(s.x, s.y, obs, yard, 1) || s; h.x = c.x; h.y = c.y; h.piece = yard; }
  const r = measure(Y, runMethod(m, Y));
  let worst = { ...r }, bad = [], monotone = true;
  // reach sweep
  for (const h of Y.heads) {
    const R0 = h.maxR; let prevA = null, prevN = null;
    for (let R = 12; R <= 38; R += 1) {
      h.maxR = R; const P = runMethod(m, Y), q = measure(Y, P);
      for (const k of ["gapPct", "dryBlob", "spillBlob", "thickBlob"]) worst[k] = Math.max(worst[k], q[k]);
      if (!q.simple || !q.cap || !q.own || q.lostHeads) bad.push(`${h.id}@${R}`);
      const a = area(P[h.id] || []), nb = Y.heads.filter((o) => o !== h).reduce((s, o) => s + area(P[o.id] || []), 0);
      if (prevA != null && (a < prevA * 0.99 - 1 || nb > prevN * 1.01 + 1)) monotone = false;
      prevA = a; prevN = nb;
    }
    h.maxR = R0;
  }
  const ok = worst.dryBlob <= 1 && worst.spillBlob <= 1 && worst.gapPct <= 0.5 && worst.thickBlob <= 2 && !bad.length;
  if (!ok && m === methods[0]) fails++;
  console.log(`${ok ? "PASS" : "FAIL"} ${m.padEnd(6)} ${name}: uncovered ${r.gapPct.toFixed(3)}% (sweep worst ${worst.gapPct.toFixed(3)}%), dry spot ${worst.dryBlob.toFixed(2)} sq ft, overspray ${worst.spillBlob.toFixed(2)} sq ft, patch watered twice ${worst.thickBlob.toFixed(2)} sq ft, overlap ${r.dblPct.toFixed(1)}%, zone grows/neighbours shrink with reach: ${monotone ? "yes" : "NO"}${bad.length ? ", broken at " + bad.slice(0, 6).join(" ") : ""}`);
}
process.exit(fails ? 1 : 0);
