"""Watering plan: the saved schedule config, and turning it into a concrete plan.

This ties the three pure pieces together:
  * the saved config (period, allowed days, time windows, per-zone passes),
  * windows.py (when watering may happen, and packing into windows),
  * scheduler.py (which zones are owed what, ordering, forecast),

so the panel can preview "here's today's plan and whether we're on track", and the
runner (trigger glue) can ask "what should be running right now". All pure logic,
datetime injected, no Home Assistant imports - unit-tested in test_plan.py.

Config shape (JSON-friendly; persisted via storage.py):
    {
      "period": "day" | "week" | "month",
      "windows": [{"start": "04:00", "end": "07:00"}, ...],
      "allowed": {"rule": "all"|"odd"|"even"|"weekdays"|"interval",
                  "weekdays": [0..6], "interval": N, "anchor": "YYYY-MM-DD"},
      "zones": {"<zone>": {"name": str, "passes": int, "pass_seconds": float, "priority": int}}
    }

Ledger shape (persisted; reset when the period key changes):
    {"period_key": "2026-W49", "zones": {"<zone>": {"delivered": int, "last": epoch|null}}}
"""

from __future__ import annotations

from datetime import date, datetime, timedelta

from . import scheduler, windows

DEFAULT_SCHEDULE: dict = {
    "period": "week",
    "windows": [{"start": "04:00", "end": "07:00"}],
    "allowed": {"rule": "all", "weekdays": [], "interval": 1, "anchor": None},
    "zones": {},
}


# --------------------------------------------------------------------------- #
# Parsing / validation
# --------------------------------------------------------------------------- #
def _period(cfg: dict) -> windows.Period:
    try:
        return windows.Period(str(cfg.get("period", "week")))
    except ValueError:
        return windows.Period.WEEK


def parse_allowed(cfg: dict) -> windows.AllowedDays:
    a = cfg.get("allowed") or {}
    try:
        rule = windows.DayRule(str(a.get("rule", "all")))
    except ValueError:
        rule = windows.DayRule.ALL
    weekdays = frozenset(int(x) for x in (a.get("weekdays") or []) if 0 <= int(x) <= 6)
    interval = int(a.get("interval") or 1)
    anchor = None
    if a.get("anchor"):
        try:
            anchor = date.fromisoformat(str(a["anchor"]))
        except ValueError:
            anchor = None
    return windows.AllowedDays(rule=rule, weekdays=weekdays, interval=interval, anchor=anchor)


def parse_windows(cfg: dict) -> list[windows.TimeWindow]:
    out: list[windows.TimeWindow] = []
    for w in cfg.get("windows") or []:
        try:
            tw = windows.TimeWindow.from_hhmm(w["start"], w["end"])
        except (KeyError, ValueError, TypeError):
            continue
        if tw.end_min > tw.start_min:
            out.append(tw)
    return out


def validate(cfg: dict) -> dict:
    """Normalise a config into the canonical shape, dropping junk. Never raises."""
    clean = {
        "period": _period(cfg).value,
        "windows": [{"start": f"{tw.start_min // 60:02d}:{tw.start_min % 60:02d}",
                     "end": f"{tw.end_min // 60:02d}:{tw.end_min % 60:02d}"}
                    for tw in parse_windows(cfg)],
        "zones": {},
    }
    a = parse_allowed(cfg)
    clean["allowed"] = {
        "rule": a.rule.value,
        "weekdays": sorted(a.weekdays),
        "interval": max(1, a.interval),
        "anchor": a.anchor.isoformat() if a.anchor else None,
    }
    for zid, z in (cfg.get("zones") or {}).items():
        try:
            zi = int(zid)
        except (TypeError, ValueError):
            continue
        z = z or {}
        clean["zones"][str(zi)] = {
            "name": str(z.get("name", "")),
            "passes": max(0, int(z.get("passes", 0) or 0)),
            "pass_seconds": max(0.0, float(z.get("pass_seconds", 0) or 0)),
            "priority": int(z.get("priority", 0) or 0),
        }
    try:
        mpd = int(cfg.get("max_passes_per_day") or 0)
    except (TypeError, ValueError):
        mpd = 0
    if mpd > 0:
        clean["max_passes_per_day"] = mpd
    return clean


# --------------------------------------------------------------------------- #
# Period key (for ledger reset) and goals
# --------------------------------------------------------------------------- #
def period_key(d: date, period: windows.Period) -> str:
    start, _ = windows.period_bounds(d, period)
    if period is windows.Period.DAY:
        return start.isoformat()
    if period is windows.Period.WEEK:
        iso = start.isocalendar()
        return f"{iso[0]}-W{iso[1]:02d}"
    return f"{start.year}-{start.month:02d}"


def zone_goals(cfg: dict, ledger: dict | None = None) -> list[scheduler.ZoneGoal]:
    ledger = ledger or {}
    led_zones = ledger.get("zones", {}) if isinstance(ledger, dict) else {}
    goals: list[scheduler.ZoneGoal] = []
    for zid, z in (cfg.get("zones") or {}).items():
        try:
            zi = int(zid)
        except (TypeError, ValueError):
            continue
        led = led_zones.get(str(zi), {}) if isinstance(led_zones, dict) else {}
        goals.append(scheduler.ZoneGoal(
            zone=zi,
            name=str(z.get("name", "")),
            pass_seconds=float(z.get("pass_seconds", 0) or 0),
            target_passes=int(z.get("passes", 0) or 0),
            priority=int(z.get("priority", 0) or 0),
            delivered=int(led.get("delivered", 0) or 0),
            last_watered=led.get("last"),
        ))
    return goals


def _ordered_units(goals: list[scheduler.ZoneGoal]) -> list[tuple[int, float]]:
    order = [(z.zone, z.remaining, z.pass_seconds)
             for z in scheduler.order_zones(goals) if z.remaining > 0 and z.pass_seconds > 0]
    return windows.expand_passes(order)


def today_counts(ledger: dict | None, d: date) -> dict[int, int]:
    """Passes already credited today, per zone (from the ledger's day counters)."""
    out: dict[int, int] = {}
    zones = (ledger or {}).get("zones", {}) if isinstance(ledger, dict) else {}
    for zid, z in (zones or {}).items():
        if isinstance(z, dict) and z.get("day") == d.isoformat():
            try:
                out[int(zid)] = int(z.get("day_count", 0) or 0)
            except (TypeError, ValueError):
                continue
    return out


def cap_units(units: list[tuple[int, float]], cap: int | None,
              already: dict[int, int] | None = None) -> tuple[list[tuple[int, float]], list[tuple[int, float]]]:
    """Split units into (allowed today, held over) under a per-zone daily pass cap."""
    if not cap:
        return list(units), []
    used = dict(already or {})
    keep, hold = [], []
    for u in units:
        if used.get(u[0], 0) < cap:
            used[u[0]] = used.get(u[0], 0) + 1
            keep.append(u)
        else:
            hold.append(u)
    return keep, hold


# --------------------------------------------------------------------------- #
# Preview (for the panel) and "what runs now" (for the runner)
# --------------------------------------------------------------------------- #
def build_preview(cfg: dict, now: datetime, ledger: dict | None = None) -> dict:
    """Today's packed plan plus the period forecast, as JSON-friendly data."""
    period = _period(cfg)
    allowed = parse_allowed(cfg)
    daily = parse_windows(cfg)
    goals = zone_goals(cfg, ledger)
    names = {z.zone: z.name for z in goals}

    capacity = windows.remaining_period_capacity(now, period, allowed, daily)
    fc = scheduler.forecast(goals, capacity)

    today = windows.today_remaining_windows(now, allowed, daily)
    units, held = cap_units(_ordered_units(goals), cfg.get("max_passes_per_day"),
                            today_counts(ledger, now.date()))
    # Zones a condition holds or skips right now get nothing today; their passes carry.
    blocked = set(cfg.get("_blocked_today") or [])
    held += [u for u in units if u[0] in blocked]
    units = [u for u in units if u[0] not in blocked]
    assignments, leftover = windows.pack_windows(today, units)
    leftover = leftover + held

    return {
        "period": period.value,
        "period_key": period_key(now.date(), period),
        "allowed_today": allowed.allows(now.date()),
        "windows_today": [{"start": s.isoformat(timespec="minutes"),
                           "end": e.isoformat(timespec="minutes")} for (s, e) in today],
        "assignments": [{"zone": a.zone, "name": names.get(a.zone, ""),
                         "start": a.start.isoformat(timespec="minutes"),
                         "seconds": a.seconds} for a in assignments],
        "carry_passes": len(leftover),
        "capacity_seconds": capacity,
        "forecast": {
            "on_track": fc.on_track,
            "owed_seconds": fc.owed_seconds,
            "short_seconds": fc.short_seconds,
            "short_zones": fc.short_zones,
        },
    }


def build_week(cfg: dict, now: datetime, ledger: dict | None = None,
               effective=None) -> list[dict]:
    """Projected runs for each day of the current Mon-Sun week.

    Today is packed from `now` like build_preview; later days take whatever is
    still owed, packed into each day's full windows. `effective(d)` returns the
    plan config in force on date d (restriction tiers can change the days and
    hours); default is `cfg` unchanged. Earlier days in the week are marked past.
    Goals reset at period boundaries, so projection stops at the period's end.
    """
    eff = effective or (lambda d: cfg)
    goals = zone_goals(cfg, ledger)
    names = {z.zone: z.name for z in goals}
    owed = _ordered_units(goals)
    today = now.date()
    p_end = windows.period_bounds(today, _period(cfg))[1]
    week0 = today - timedelta(days=today.weekday())
    out: list[dict] = []
    for i in range(7):
        d = week0 + timedelta(days=i)
        c = eff(d)
        allowed = parse_allowed(c)
        daily = parse_windows(c)
        day = {"date": d.isoformat(), "past": d < today, "allowed": allowed.allows(d) and bool(daily),
               "windows": [{"start": f"{w.start_min // 60:02d}:{w.start_min % 60:02d}",
                            "end": f"{w.end_min // 60:02d}:{w.end_min % 60:02d}"} for w in daily],
               "runs": []}
        if d < today or d > p_end or not day["allowed"]:
            out.append(day)
            continue
        blocked: set = set()
        if d == today:
            wins = windows.today_remaining_windows(now, allowed, daily)
            already = today_counts(ledger, d)
            blocked = set(cfg.get("_blocked_today") or [])
        else:
            wins = [w.on(d) for w in sorted(daily, key=lambda x: x.start_min)]
            already = {}
        units, held = cap_units(owed, c.get("max_passes_per_day"), already)
        held += [u for u in units if u[0] in blocked]
        units = [u for u in units if u[0] not in blocked]
        placed, left = windows.pack_windows(wins, units)
        owed = left + held
        day["runs"] = [{"zone": a.zone, "name": names.get(a.zone, ""),
                        "start": a.start.isoformat(timespec="minutes"), "seconds": a.seconds} for a in placed]
        out.append(day)
    return out


def due_now(cfg: dict, now: datetime, ledger: dict | None = None,
            tolerance_seconds: float = 2.0) -> tuple[int, float] | None:
    """What the runner should have running right now, or None.

    Returns (zone, seconds) for the packed assignment whose run window [start,
    start+seconds) contains `now` (with a small negative tolerance for clock
    jitter). The runner starts that zone once and dedupes repeat ticks; on a later
    tick the next assignment becomes due. None means nothing should be running now.
    """
    for a in build_preview(cfg, now, ledger)["assignments"]:
        start = datetime.fromisoformat(a["start"])
        elapsed = (now - start).total_seconds()
        if -tolerance_seconds <= elapsed < a["seconds"]:
            return (a["zone"], a["seconds"])
    return None
