"""Water-restriction tiers: user-defined, tap one to make it active.

Towns publish restriction levels that rarely change year to year ("Level 1: odd
addresses on odd days, 6-9 AM or 6-9 PM"). The user records their town's levels
once (or starts from a template), then taps whichever level is in force. The plan
re-fits to that level's days and hours, and manual runs are checked against it.

Pure logic: no Home Assistant imports. Unit-tested in test_restrictions.py.

Program shape (JSON; persisted via storage.py):
    {
      "address_parity": "odd" | "even" | null,  # house-number parity only, never the address
      "active": "<tier id>" | null,              # null = no restrictions
      "season": {"start": "MM-DD", "end": "MM-DD"} | null,   # tiers apply only inside; null = all year
      "tiers": [Tier, ...]
    }
Tier:
    {
      "id": str, "name": str, "color": "#rrggbb", "note": str,
      "days": "any" | "address" | "odd" | "even" | "weekdays" | "none",
      "weekdays": [0..6],                        # Mon=0, for days == "weekdays"
      "windows": [{"start": "HH:MM", "end": "HH:MM"}],   # [] = no hour limit (plan's own windows)
      "manual": "follow" | "blocked" | "any",    # what manual runs must obey
      "max_passes_per_day": int | null           # per zone, for automatic watering
    }
"""

from __future__ import annotations

import copy
import re
from datetime import date, datetime, timedelta

DAYS_RULES = ("any", "address", "odd", "even", "weekdays", "none")
MANUAL_RULES = ("follow", "blocked", "any")
_HHMM = re.compile(r"^([01]?\d|2[0-3]):([0-5]\d)$")
_MMDD = re.compile(r"^(0?[1-9]|1[0-2])-(0?[1-9]|[12]\d|3[01])$")
_COLOR = re.compile(r"^#[0-9a-fA-F]{6}$")

EMPTY_PROGRAM: dict = {"address_parity": None, "active": None, "season": None, "tiers": []}

# --------------------------------------------------------------------------- #
# Templates: starting points the user can load and then edit freely.
# --------------------------------------------------------------------------- #
TEMPLATES: dict[str, dict] = {
    "basic_town": {
        "label": "Basic town template (three levels, May-Sep)",
        "program": {
            "season": {"start": "05-01", "end": "09-30"},
            "tiers": [
                {"id": "l1", "name": "Level 1 (Green)", "color": "#5fbf2f",
                 "note": "Odd addresses on odd dates, even on even. Sprinklers 6-9 AM or 6-9 PM.",
                 "days": "address", "weekdays": [],
                 "windows": [{"start": "06:00", "end": "09:00"}, {"start": "18:00", "end": "21:00"}],
                 "manual": "follow", "max_passes_per_day": None},
                {"id": "l2", "name": "Level 2 (Yellow)", "color": "#E9D45B",
                 "note": "Odd addresses on odd dates, even on even. Sprinklers 6-9 PM only.",
                 "days": "address", "weekdays": [],
                 "windows": [{"start": "18:00", "end": "21:00"}],
                 "manual": "follow", "max_passes_per_day": None},
                {"id": "l3", "name": "Level 3 (Red)", "color": "#F07C82",
                 "note": "No outside water use until further notice.",
                 "days": "none", "weekdays": [], "windows": [],
                 "manual": "blocked", "max_passes_per_day": None},
            ],
        },
    },
    "generic": {
        "label": "Common pattern: odd/even, then evenings, then a ban",
        "program": {
            "season": None,
            "tiers": [
                {"id": "t1", "name": "Stage 1", "color": "#5fbf2f", "note": "Odd/even by address, not midday.",
                 "days": "address", "weekdays": [],
                 "windows": [{"start": "00:00", "end": "09:00"}, {"start": "17:00", "end": "23:59"}],
                 "manual": "follow", "max_passes_per_day": None},
                {"id": "t2", "name": "Stage 2", "color": "#E0A33C", "note": "Two days a week, evenings.",
                 "days": "weekdays", "weekdays": [1, 5],
                 "windows": [{"start": "18:00", "end": "21:00"}],
                 "manual": "follow", "max_passes_per_day": 2},
                {"id": "t3", "name": "Ban", "color": "#F07C82", "note": "No automatic watering.",
                 "days": "none", "weekdays": [], "windows": [],
                 "manual": "blocked", "max_passes_per_day": None},
            ],
        },
    },
}


def template_list() -> list[dict]:
    return [{"id": k, "label": v["label"]} for k, v in TEMPLATES.items()]


def from_template(program: dict, template_id: str) -> dict:
    """Replace the tiers (and season) with a template's; keeps address parity. Clears active."""
    t = TEMPLATES.get(template_id)
    if t is None:
        raise KeyError(template_id)
    out = validate(program)
    out["tiers"] = copy.deepcopy(t["program"]["tiers"])
    out["season"] = copy.deepcopy(t["program"]["season"])
    out["active"] = None
    return validate(out)


# --------------------------------------------------------------------------- #
# Validation
# --------------------------------------------------------------------------- #
def _clean_windows(ws) -> list[dict]:
    out = []
    for w in ws or []:
        if not isinstance(w, dict):
            continue
        s, e = str(w.get("start", "")), str(w.get("end", ""))
        ms, me = _HHMM.match(s), _HHMM.match(e)
        if not (ms and me):
            continue
        smin = int(ms[1]) * 60 + int(ms[2])
        emin = int(me[1]) * 60 + int(me[2])
        if emin <= smin:
            continue
        out.append({"start": f"{smin // 60:02d}:{smin % 60:02d}", "end": f"{emin // 60:02d}:{emin % 60:02d}"})
    out.sort(key=lambda w: w["start"])
    return out


def _clean_tier(t: dict, idx: int, seen: set) -> dict | None:
    if not isinstance(t, dict):
        return None
    tid = re.sub(r"[^A-Za-z0-9_-]", "", str(t.get("id") or ""))[:24] or f"t{idx + 1}"
    while tid in seen:
        tid += "x"
    seen.add(tid)
    days = t.get("days") if t.get("days") in DAYS_RULES else "any"
    manual = t.get("manual") if t.get("manual") in MANUAL_RULES else "follow"
    mpd = t.get("max_passes_per_day")
    try:
        mpd = int(mpd) if mpd not in (None, "") else None
        if mpd is not None and mpd < 1:
            mpd = None
    except (TypeError, ValueError):
        mpd = None
    color = str(t.get("color") or "")
    return {
        "id": tid,
        "name": str(t.get("name") or f"Tier {idx + 1}")[:60],
        "color": color if _COLOR.match(color) else "#E0A33C",
        "note": str(t.get("note") or "")[:200],
        "days": days,
        "weekdays": sorted({int(x) for x in (t.get("weekdays") or []) if str(x).lstrip("-").isdigit() and 0 <= int(x) <= 6}),
        "windows": _clean_windows(t.get("windows")),
        "manual": manual,
        "max_passes_per_day": mpd,
    }


def _clean_season(s) -> dict | None:
    if not isinstance(s, dict):
        return None
    a, b = str(s.get("start", "")), str(s.get("end", ""))
    ma, mb = _MMDD.match(a), _MMDD.match(b)
    if not (ma and mb):
        return None
    return {"start": f"{int(ma[1]):02d}-{int(ma[2]):02d}", "end": f"{int(mb[1]):02d}-{int(mb[2]):02d}"}


def validate(program) -> dict:
    """Normalise to the canonical shape. Never raises."""
    p = program if isinstance(program, dict) else {}
    seen: set = set()
    tiers = [c for i, t in enumerate((p.get("tiers") or [])[:12]) if (c := _clean_tier(t, i, seen))]
    parity = p.get("address_parity") if p.get("address_parity") in ("odd", "even") else None
    active = p.get("active") if any(t["id"] == p.get("active") for t in tiers) else None
    return {"address_parity": parity, "active": active, "season": _clean_season(p.get("season")), "tiers": tiers}


# --------------------------------------------------------------------------- #
# Evaluation
# --------------------------------------------------------------------------- #
def in_season(program: dict, d: date) -> bool:
    s = program.get("season")
    if not s:
        return True
    a = tuple(int(x) for x in s["start"].split("-"))
    b = tuple(int(x) for x in s["end"].split("-"))
    x = (d.month, d.day)
    return a <= x <= b if a <= b else (x >= a or x <= b)     # wraps the new year (e.g. Nov-Mar)


def active_tier(program: dict, d: date) -> dict | None:
    """The tier in force on date d, or None (no tier active, or out of season)."""
    tid = program.get("active")
    if not tid or not in_season(program, d):
        return None
    return next((t for t in program.get("tiers", []) if t["id"] == tid), None)


def day_allowed(program: dict, tier: dict, d: date) -> bool | None:
    """Whether the tier allows watering on d. None = needs address parity, which isn't set."""
    rule = tier["days"]
    if rule == "any":
        return True
    if rule == "none":
        return False
    if rule == "odd":
        return d.day % 2 == 1
    if rule == "even":
        return d.day % 2 == 0
    if rule == "weekdays":
        return d.weekday() in tier.get("weekdays", [])
    if rule == "address":
        par = program.get("address_parity")
        if par not in ("odd", "even"):
            return None
        return (d.day % 2 == 1) == (par == "odd")
    return True


def effective_schedule(cfg: dict, program: dict, d: date) -> tuple[dict, dict | None]:
    """The plan config as the active tier reshapes it on date d.

    Returns (cfg, tier). With no tier in force the config comes back unchanged.
    A tier replaces the plan's allowed-days rule and, if it lists hours, its
    windows (a tier with no hours keeps the plan's own windows). "none", or an
    address rule with no parity set, leaves no windows: nothing waters
    automatically. max_passes_per_day is passed through for plan.py to apply.
    """
    tier = active_tier(program, d)
    if tier is None:
        return cfg, None
    out = copy.deepcopy(cfg)
    rule = tier["days"]
    if rule == "none" or (rule == "address" and program.get("address_parity") not in ("odd", "even")):
        out["windows"] = []
        out["allowed"] = {"rule": "all", "weekdays": [], "interval": 1, "anchor": None}
    else:
        if rule == "address":
            rule = program["address_parity"]          # odd address -> odd dates
        if rule == "any":
            rule = "all"
        out["allowed"] = {"rule": rule, "weekdays": list(tier.get("weekdays", [])), "interval": 1, "anchor": None}
        if tier["windows"]:
            out["windows"] = copy.deepcopy(tier["windows"])
    if tier.get("max_passes_per_day"):
        out["max_passes_per_day"] = int(tier["max_passes_per_day"])
    return out, tier


def _mins(hhmm: str) -> int:
    h, m = hhmm.split(":")
    return int(h) * 60 + int(m)


def check_manual(program: dict, now: datetime, seconds: float) -> dict:
    """Is a manual run of `seconds` starting at `now` allowed by the tier in force?

    Returns {"allowed": bool, "reason": str, "tier": name|None}. Runs that cross
    midnight are judged by the day they start; the end must still be inside a window.
    """
    tier = active_tier(program, now.date())
    if tier is None:
        return {"allowed": True, "reason": "", "tier": None}
    name = tier["name"]
    if tier["manual"] == "any":
        return {"allowed": True, "reason": "", "tier": name}
    if tier["manual"] == "blocked":
        return {"allowed": False, "reason": f"{name} doesn't allow manual watering.", "tier": name}
    ok = day_allowed(program, tier, now.date())
    if ok is None:
        return {"allowed": False, "reason": f"{name} depends on your address. Set odd or even address on the Restrictions page.", "tier": name}
    if not ok:
        return {"allowed": False, "reason": f"{name} doesn't allow watering today.", "tier": name}
    if not tier["windows"]:
        return {"allowed": True, "reason": "", "tier": name}
    start = now.hour * 60 + now.minute + now.second / 60
    end = start + max(0.0, seconds) / 60
    for w in tier["windows"]:
        if _mins(w["start"]) <= start and end <= _mins(w["end"]):
            return {"allowed": True, "reason": "", "tier": name}
    hours = " and ".join(f"{_fmt12(w['start'])}-{_fmt12(w['end'])}" for w in tier["windows"])
    return {"allowed": False, "reason": f"{name} allows sprinklers {hours} only; this run would fall outside that.", "tier": name}


def _fmt12(hhmm: str) -> str:
    h, m = (int(x) for x in hhmm.split(":"))
    suf = "AM" if h < 12 else "PM"
    h12 = h % 12 or 12
    return f"{h12}{':%02d' % m if m else ''} {suf}"


def status(program: dict, now: datetime) -> dict:
    """Small summary for the panel header and pages."""
    tier = active_tier(program, now.date())
    chosen = next((t for t in program.get("tiers", []) if t["id"] == program.get("active")), None)
    today = day_allowed(program, tier, now.date()) if tier else True
    return {
        "active": program.get("active"),
        "in_force": tier["id"] if tier else None,
        "name": chosen["name"] if chosen else None,
        "color": chosen["color"] if chosen else None,
        "in_season": in_season(program, now.date()),
        "today_allowed": today,
        "needs_parity": bool(tier and tier["days"] == "address" and program.get("address_parity") is None),
        "next_days": [(now.date() + timedelta(days=i)).isoformat() for i in range(7)
                      if (tier is None) or day_allowed(program, tier, now.date() + timedelta(days=i))],
    }
