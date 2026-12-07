"""Locating sprinkler heads precisely: tape-measure trilateration and RTK X-marks.

Pure math, no Home Assistant, so it can be unit-tested (test_locate.py). Positions
come in as lat/lng and are worked in a local flat frame in metres (east, north)
around a centre point; at yard scale the flat-earth error is far below a millimetre.

Tape measure
    Reference points (house corners, a post) are placed on the map, which is only
    good to a metre or so. Tape distances between reference points ("ties") and
    from reference points to the head are trusted far more than the map, so the
    solver is a small weighted least-squares adjustment: every point keeps a weak
    pull toward where it sits on the map, and every tape distance a strong one.
    With two reference points the head has two mirror-image answers; the one
    nearer where the head was placed wins, and the other is reported.

RTK device (any mower or receiver Home Assistant reports a position for)
    Drive-over: the mower is driven across the head several times in different
    directions. Its RTK track is split into straight passes, a line is fitted to each, and the
    head is the point closest to all the lines. Passes along the same line in
    opposite directions are averaged, which cancels the antenna sitting off the
    robot's centreline; that offset is measured and reported so passes driven one
    way only can be corrected with it later.
    Stand-on: a handheld receiver (or a mower parked with its antenna over the
    head) is held still; the fixed points are averaged.
"""

from __future__ import annotations

import math
import re

M_PER_DEG = 111_320.0
FT = 0.3048

# How much each kind of input is trusted (standard deviation, metres).
SIGMA_TAPE = 0.03
SIGMA_REF_MAP = 1.0
SIGMA_HEAD_MAP = 5.0


# --------------------------------------------------------------------------- #
# Frames and units
# --------------------------------------------------------------------------- #
class Frame:
    def __init__(self, lat0: float, lng0: float) -> None:
        self.lat0, self.lng0 = lat0, lng0
        self.kx = M_PER_DEG * math.cos(math.radians(lat0))

    def xy(self, lat: float, lng: float) -> tuple[float, float]:
        return ((lng - self.lng0) * self.kx, (lat - self.lat0) * M_PER_DEG)

    def ll(self, x: float, y: float) -> dict:
        return {"lat": round(self.lat0 + y / M_PER_DEG, 8), "lng": round(self.lng0 + x / self.kx, 8)}


_FT_IN = re.compile(r"^\s*(-?\d+(?:\.\d+)?)\s*(?:'|ft|feet)?\s*(?:(\d+(?:\.\d+)?)\s*(?:\"|in|inches)?)?\s*$", re.I)
_M = re.compile(r"^\s*(\d+(?:\.\d+)?)\s*(m|cm)\s*$", re.I)


def parse_length(text) -> float | None:
    """A tape reading in metres. Accepts 23.5, 23' 6", 23 6, 23ft 6in, 7.2 m, 720 cm."""
    if isinstance(text, (int, float)):
        return float(text) * FT if text > 0 else None
    s = str(text or "").strip()
    if not s:
        return None
    m = _M.match(s)
    if m:
        v = float(m.group(1))
        return v / 100 if m.group(2).lower() == "cm" else v
    m = _FT_IN.match(s)
    if m:
        ft = float(m.group(1)) + (float(m.group(2)) / 12 if m.group(2) else 0)
        return ft * FT if ft > 0 else None
    return None


# --------------------------------------------------------------------------- #
# Small linear algebra (no numpy in HA's base image guarantee)
# --------------------------------------------------------------------------- #
def _solve(a: list[list[float]], b: list[float]) -> list[float] | None:
    n = len(b)
    m = [row[:] + [b[i]] for i, row in enumerate(a)]
    for c in range(n):
        p = max(range(c, n), key=lambda r: abs(m[r][c]))
        if abs(m[p][c]) < 1e-12:
            return None
        m[c], m[p] = m[p], m[c]
        for r in range(n):
            if r != c:
                f = m[r][c] / m[c][c]
                for k in range(c, n + 1):
                    m[r][k] -= f * m[c][k]
    return [m[i][n] / m[i][i] for i in range(n)]


# --------------------------------------------------------------------------- #
# Tape measure
# --------------------------------------------------------------------------- #
def _adjust(pts: dict[str, list[float]], prior: dict[str, tuple[float, float, float]],
            obs: list[tuple[str, str, float]], iters: int = 30) -> tuple[dict, float]:
    """Gauss-Newton on positions. Returns (positions, weighted cost)."""
    names = list(pts)
    idx = {n: i for i, n in enumerate(names)}
    N = 2 * len(names)
    cost = 0.0
    for _ in range(iters):
        H = [[0.0] * N for _ in range(N)]
        g = [0.0] * N
        cost = 0.0
        for n, (px, py, s) in prior.items():
            i = 2 * idx[n]
            w = 1 / s ** 2
            for k, (r) in enumerate((pts[n][0] - px, pts[n][1] - py)):
                H[i + k][i + k] += w
                g[i + k] += w * r
                cost += w * r * r
        for a, b, d in obs:
            ax, ay = pts[a]
            bx, by = pts[b]
            dx, dy = bx - ax, by - ay
            L = math.hypot(dx, dy) or 1e-9
            r = L - d
            w = 1 / SIGMA_TAPE ** 2
            J = {2 * idx[a]: -dx / L, 2 * idx[a] + 1: -dy / L, 2 * idx[b]: dx / L, 2 * idx[b] + 1: dy / L}
            for i, ji in J.items():
                g[i] += w * ji * r
                for j, jj in J.items():
                    H[i][j] += w * ji * jj
            cost += w * r * r
        step = _solve(H, [-v for v in g])
        if step is None:
            break
        for n in names:
            i = 2 * idx[n]
            pts[n] = [pts[n][0] + step[i], pts[n][1] + step[i + 1]]
        if max(abs(v) for v in step) < 1e-6:
            break
    return pts, cost


def tape_locate(refs: list[dict], ties: list[dict], head: dict, distances: dict) -> dict:
    """Where the head is, from tape distances.

    refs: [{id, name, lat, lng}] placed on the map
    ties: [{a, b, d}] measured distances between reference points
    head: {lat, lng} where the head sits on the map now (picks the side)
    distances: {ref_id: length} from each reference point to the head
    Lengths are metres or strings parse_length understands.
    """
    rmap = {r["id"]: r for r in refs if "lat" in r and "lng" in r}
    used = {}
    for rid, v in (distances or {}).items():
        d = parse_length(v) if not isinstance(v, float) else v
        if rid in rmap and d:
            used[rid] = d
    if len(used) < 2:
        return {"ok": False, "error": "Measure from at least two reference points."}
    tie_obs = []
    for t in ties or []:
        d = parse_length(t.get("d")) if not isinstance(t.get("d"), float) else t["d"]
        if t.get("a") in rmap and t.get("b") in rmap and t["a"] != t["b"] and d:
            tie_obs.append((t["a"], t["b"], d))
    f = Frame(head["lat"], head["lng"])
    pts0 = {rid: list(f.xy(r["lat"], r["lng"])) for rid, r in rmap.items()}
    prior = {rid: (*pts0[rid], SIGMA_REF_MAP) for rid in pts0}
    prior["_head"] = (0.0, 0.0, SIGMA_HEAD_MAP)
    obs = tie_obs + [(rid, "_head", d) for rid, d in used.items()]

    # Two starting points for the head: the map spot, and its mirror across the
    # line through the two closest-measured references (the other side).
    a, b = sorted(used, key=lambda k: used[k])[:2]
    starts = [[0.0, 0.0]]
    ax, ay = pts0[a]
    bx, by = pts0[b]
    da, db = used[a], used[b]
    base = math.hypot(bx - ax, by - ay)
    if base > 0.05:
        ux, uy = (bx - ax) / base, (by - ay) / base
        along = (da * da - db * db + base * base) / (2 * base)
        h2 = da * da - along * along
        off = math.sqrt(h2) if h2 > 0 else 0.0
        for s in (1, -1):
            starts.append([ax + ux * along - uy * off * s, ay + uy * along + ux * off * s])
    runs = []
    for st in starts:
        p = {k: v[:] for k, v in pts0.items()}
        p["_head"] = st[:]
        sol, cost = _adjust(p, prior, obs)
        runs.append((cost, sol))
    runs.sort(key=lambda r: r[0])
    cost, sol = runs[0]
    hx, hy = sol["_head"]
    other = next((s["_head"] for c, s in runs[1:] if math.hypot(s["_head"][0] - hx, s["_head"][1] - hy) > 0.3), None)
    resid = []
    for ra, rb, d in obs:
        L = math.hypot(sol[rb][0] - sol[ra][0], sol[rb][1] - sol[ra][1])
        resid.append({"a": ra, "b": rb, "measured": round(d, 3), "fits": round(L, 3), "off": round(L - d, 3)})
    worst = max((abs(r["off"]) for r in resid), default=0.0)
    out = {
        "ok": True,
        "head": f.ll(hx, hy),
        "moved_m": round(math.hypot(hx, hy), 3),
        "worst_m": round(worst, 3),
        "residuals": resid,
        "refs": {rid: f.ll(*sol[rid]) for rid in pts0},
        "refs_moved_m": {rid: round(math.hypot(sol[rid][0] - pts0[rid][0], sol[rid][1] - pts0[rid][1]), 3) for rid in pts0},
        "local": {"head": [round(hx, 3), round(hy, 3)], "refs": {rid: [round(v, 3) for v in sol[rid]] for rid in pts0}},
    }
    if other is not None:
        out["other_side"] = f.ll(*other)
        out["other_side_m"] = round(math.hypot(other[0] - hx, other[1] - hy), 3)
    if len(used) == 2 and not tie_obs and base > 0.05 and (da + db < base - 0.05 or abs(da - db) > base + 0.05):
        out["warning"] = "These two distances can't both be right: the circles don't meet. Check the readings."
    elif worst > 0.08:
        out["warning"] = f"The measurements disagree by up to {worst / FT * 12:.0f} in. Re-check the largest one."
    elif not tie_obs and len(pts0) > 2:
        out["note"] = ("Without distances measured between the reference points, a wrong reading can hide by "
                       "moving a reference point. Measure between them once to catch that.")
    return out


# --------------------------------------------------------------------------- #
# RTK device: drive-over X-marks, or stand-on averaging
# --------------------------------------------------------------------------- #
def _fit_line(pts: list[tuple[float, float]]) -> tuple[float, float, float, float, float]:
    """PCA line: (cx, cy, ux, uy, rms perpendicular)."""
    n = len(pts)
    cx = sum(p[0] for p in pts) / n
    cy = sum(p[1] for p in pts) / n
    sxx = sum((p[0] - cx) ** 2 for p in pts)
    syy = sum((p[1] - cy) ** 2 for p in pts)
    sxy = sum((p[0] - cx) * (p[1] - cy) for p in pts)
    ang = 0.5 * math.atan2(2 * sxy, sxx - syy)
    ux, uy = math.cos(ang), math.sin(ang)
    rms = math.sqrt(sum(((p[0] - cx) * -uy + (p[1] - cy) * ux) ** 2 for p in pts) / n)
    return cx, cy, ux, uy, rms


def split_passes(xy: list[tuple[float, float]], *, turn_deg: float = 30, min_len: float = 1.5,
                 max_rms: float = 0.08) -> list[dict]:
    """Straight passes in a track: [{pts, cx, cy, ux, uy, len, rms}] with (ux, uy) the
    direction of travel."""
    # Thin to points at least 8 cm apart so a parked robot doesn't count as a turn.
    thin = []
    for p in xy:
        if not thin or math.hypot(p[0] - thin[-1][0], p[1] - thin[-1][1]) >= 0.08:
            thin.append(p)
    segs, cur = [], []

    def close():
        if len(cur) >= 4:
            cx, cy, ux, uy, rms = _fit_line(cur)
            # orient along travel
            if (cur[-1][0] - cur[0][0]) * ux + (cur[-1][1] - cur[0][1]) * uy < 0:
                ux, uy = -ux, -uy
            ln = math.hypot(cur[-1][0] - cur[0][0], cur[-1][1] - cur[0][1])
            if ln >= min_len and rms <= max_rms:
                segs.append({"pts": cur[:], "cx": cx, "cy": cy, "ux": ux, "uy": uy, "len": ln, "rms": rms})

    for p in thin:
        if len(cur) >= 3:
            # direction so far (first to last of the last ~0.6 m) vs this step
            back = next((q for q in reversed(cur) if math.hypot(q[0] - cur[-1][0], q[1] - cur[-1][1]) >= 0.6), cur[0])
            d1 = math.atan2(cur[-1][1] - back[1], cur[-1][0] - back[0])
            d2 = math.atan2(p[1] - cur[-1][1], p[0] - cur[-1][0])
            turn = abs((math.degrees(d2 - d1) + 180) % 360 - 180)
            if turn > turn_deg:
                close()
                cur = [cur[-1]]
        cur.append(p)
    close()
    return segs


def _side(seg, cx, cy) -> float:
    """Signed distance of a pass's line from (cx, cy), positive to the left of travel."""
    return (seg["cx"] - cx) * -seg["uy"] + (seg["cy"] - cy) * seg["ux"]


def _stand_on(xy: list[tuple[float, float]]) -> tuple[float, float, float] | None:
    """Average of a device held still: the median, then the mean of points near it.
    None if the points wander more than a stationary receiver would."""
    xs = sorted(p[0] for p in xy)
    ys = sorted(p[1] for p in xy)
    mx, my = xs[len(xs) // 2], ys[len(ys) // 2]
    near = [p for p in xy if math.hypot(p[0] - mx, p[1] - my) <= 0.25]
    if len(near) < 5 or len(near) < 0.8 * len(xy):
        return None
    cx = sum(p[0] for p in near) / len(near)
    cy = sum(p[1] for p in near) / len(near)
    rms = math.sqrt(sum((p[0] - cx) ** 2 + (p[1] - cy) ** 2 for p in near) / len(near))
    return cx, cy, rms


def xmarks(points: list[dict], guess: dict, *, max_acc: float = 0.15, keep: set | None = None,
           offset_m: float | None = None, near_m: float = 4.0) -> dict:
    """The head from an RTK device's track: passes driven across it (X-marks), or,
    if the device was held still over it, the average of the points.

    points: [{lat, lng, acc?, fix?}] in time order. Points with acc > max_acc are
    dropped; if `keep` is given, only points whose fix value is in it are used.
    offset_m: a known antenna offset (left of travel, metres) for one-way passes.
    """
    f = Frame(guess["lat"], guess["lng"])
    use, dropped = [], 0
    for p in points:
        if p.get("lat") is None or p.get("lng") is None:
            dropped += 1
            continue
        if p.get("acc") is not None and max_acc and float(p["acc"]) > max_acc:
            dropped += 1
            continue
        if keep is not None and str(p.get("fix")) not in keep:
            dropped += 1
            continue
        use.append(f.xy(p["lat"], p["lng"]))
    segs = split_passes(use)
    # Keep passes that come near where the head was placed.
    near = [s for s in segs if abs(_side(s, 0.0, 0.0)) <= near_m and
            abs((0 - s["cx"]) * s["ux"] + (0 - s["cy"]) * s["uy"]) <= s["len"] / 2 + near_m]
    # Group passes along the same line (either direction).
    groups: list[list[dict]] = []
    for s in near:
        for g in groups:
            r = g[0]
            ang = math.degrees(math.acos(min(1.0, abs(s["ux"] * r["ux"] + s["uy"] * r["uy"]))))
            if ang < 12 and abs(_side(s, r["cx"], r["cy"])) < 0.6:
                g.append(s)
                break
        else:
            groups.append([s])
    lines, offsets = [], []
    for g in groups:
        ref = g[0]
        fwd = [s for s in g if s["ux"] * ref["ux"] + s["uy"] * ref["uy"] > 0]
        rev = [s for s in g if s not in fwd]
        allp = [p for s in g for p in s["pts"]]
        cx, cy, ux, uy, _ = _fit_line(allp)
        if fwd and rev:
            # average the two directions' lines: the antenna offset cancels
            fl = _fit_line([p for s in fwd for p in s["pts"]])
            rl = _fit_line([p for s in rev for p in s["pts"]])
            cx, cy = (fl[0] + rl[0]) / 2, (fl[1] + rl[1]) / 2
            for s in g:
                offsets.append(_side(s, cx, cy))
            cancelled = True
        else:
            cancelled = False
            if offset_m:
                # all passes run one way: move the line back under the robot's centre
                # (the antenna sits offset_m to the left of travel)
                cx += ref["uy"] * offset_m
                cy -= ref["ux"] * offset_m
        lines.append({"cx": cx, "cy": cy, "ux": ux, "uy": uy, "passes": len(g), "both_ways": cancelled})
    base = {"dropped": dropped, "points": len(use),
            "segments_local": [[[round(s["pts"][0][0], 3), round(s["pts"][0][1], 3)], [round(s["pts"][-1][0], 3), round(s["pts"][-1][1], 3)]] for s in segs],
            "track_local": [[round(x, 3), round(y, 3)] for x, y in use[:: max(1, len(use) // 600)]]}

    def crosses(ls):
        return any(abs(ls[i]["ux"] * ls[j]["uy"] - ls[i]["uy"] * ls[j]["ux"]) > math.sin(math.radians(25))
                   for i in range(len(ls)) for j in range(i + 1, len(ls)))

    def nearest(ls):
        A = [[0.0, 0.0], [0.0, 0.0]]
        b = [0.0, 0.0]
        for ln in ls:
            nx, ny = -ln["uy"], ln["ux"]
            w = ln["passes"] * (2 if ln["both_ways"] else 1)
            A[0][0] += w * nx * nx; A[0][1] += w * nx * ny; A[1][1] += w * ny * ny
            c = nx * ln["cx"] + ny * ln["cy"]
            b[0] += w * nx * c; b[1] += w * ny * c
        A[1][0] = A[0][1]
        return _solve(A, b)

    def dist(ln, x, y):
        return abs((x - ln["cx"]) * -ln["uy"] + (y - ln["cy"]) * ln["ux"])

    # Drop stray straight legs (driving between passes) that don't go through the
    # same point as the rest: solve, discard the worst line if it's well off, repeat.
    sol = nearest(lines) if crosses(lines) else None
    while sol is not None and len(lines) > 2:
        d = [dist(ln, *sol) for ln in lines]
        worst = max(range(len(lines)), key=lambda i: d[i] / (2 if lines[i]["both_ways"] else 1))
        med = sorted(d)[len(d) // 2]
        if d[worst] <= max(0.10, 3 * med):
            break
        trial = lines[:worst] + lines[worst + 1:]
        if not crosses(trial):
            break
        lines = trial
        sol = nearest(lines)
    base["passes"] = sum(ln["passes"] for ln in lines)
    base["lines"] = len(lines)
    if (sol is None or not crosses(lines)) and len(use) >= 5:
        st = _stand_on(use)
        if st:
            hx, hy, spread = st
            base.update(ok=True, mode="stand", head=f.ll(hx, hy), moved_m=round(math.hypot(hx, hy), 3),
                        spread_m=round(spread, 3), all_both_ways=True, antenna_offset_m=None, lines_local=[],
                        local=[round(hx, 3), round(hy, 3)],
                        quality=("good" if spread <= 0.03 else "fair" if spread <= 0.08 else "poor"))
            return base
    if sol is None or not crosses(lines):
        base.update(ok=False, error=("Not enough crossing passes yet, and the device wasn't held still either. Drive across "
                                     "the head, turn round and come back the same way, then do the same at a different angle "
                                     "(90° is best). Or hold a handheld receiver still on the head for 20 seconds."))
        return base
    hx, hy = sol
    res = [abs((hx - ln["cx"]) * -ln["uy"] + (hy - ln["cy"]) * ln["ux"]) for ln in lines]
    spread = max(res) if res else 0.0
    # signed: + means the antenna is left of the robot's centreline
    off = sum(offsets) / len(offsets) if offsets else None
    base.update(
        ok=True, mode="drive", head=f.ll(hx, hy), moved_m=round(math.hypot(hx, hy), 3), spread_m=round(spread, 3),
        all_both_ways=all(ln["both_ways"] for ln in lines),
        antenna_offset_m=(round(off, 3) if off is not None else None),
        lines_local=[{"c": [round(ln["cx"], 3), round(ln["cy"], 3)], "u": [round(ln["ux"], 4), round(ln["uy"], 4)],
                      "passes": ln["passes"], "both_ways": ln["both_ways"]} for ln in lines],
        local=[round(hx, 3), round(hy, 3)],
        quality=("good" if spread <= 0.05 else "fair" if spread <= 0.12 else "poor"),
    )
    return base
