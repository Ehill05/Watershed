"""Coverage scheduling engine - pure logic, framework-free.

The controller waters in whole revolutions ("passes"), so everything here plans
and counts in passes, never minutes. The engine is deliberately clock- and
timezone-free: it works in *seconds of available window time* and leaves the
mapping of allowed-days/clock-windows to concrete time budgets to the caller
(the Home Assistant layer). That keeps the logic trivially testable and free of
timezone bugs.

Core ideas:
  - Each zone has a goal in passes for the current period (day or week), a
    measured (or estimated) seconds-per-pass, and a priority.
  - A ledger tracks passes delivered this period and when the zone last ran, so
    a window that ends mid-goal is resumed by the next window (carry-over).
  - Within a window, zones are ordered biggest-shortfall first, then priority,
    then least-recently-watered, and filled with whole passes until the window's
    time is used up.
  - A forecast compares passes still owed against the window time left in the
    period, so the caller can warn early instead of silently missing a goal.
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field


@dataclass
class ZoneGoal:
    zone: int
    name: str = ""
    pass_seconds: float = 0.0     # measured from a baseline run, or an estimate
    target_passes: int = 0        # passes owed for the current period
    priority: int = 0             # lower number = goes first
    # --- ledger (mutable; the HA layer persists this across restarts) ---
    delivered: int = 0
    last_watered: float | None = None   # epoch seconds, or None if not yet this period

    @property
    def remaining(self) -> int:
        return max(0, self.target_passes - self.delivered)

    @property
    def seconds_remaining(self) -> float:
        return self.remaining * self.pass_seconds

    @property
    def done(self) -> bool:
        return self.remaining == 0


def order_zones(zones: list[ZoneGoal]) -> list[ZoneGoal]:
    """Biggest shortfall first, then priority, then least-recently-watered.

    A zone never watered this period (last_watered is None) sorts ahead of any
    that has, so coverage spreads instead of repeatedly favouring the same zone.
    """
    return sorted(
        zones,
        key=lambda z: (-z.remaining, z.priority,
                       -1.0 if z.last_watered is None else z.last_watered),
    )


def plan_window(zones: list[ZoneGoal], window_seconds: float,
                max_passes_per_zone: int | None = None) -> list[tuple[int, int]]:
    """Fill one window with whole passes, in priority order.

    Returns [(zone, passes_to_run), ...] in the order they should run. Only whole
    passes that fit are scheduled; a zone whose single pass doesn't fit the time
    left is skipped. `max_passes_per_zone` optionally caps how many passes one
    zone may take in a single window, so a big zone can't monopolise it.
    """
    plan: list[tuple[int, int]] = []
    remaining = float(window_seconds)
    for z in order_zones(zones):
        if z.remaining <= 0 or z.pass_seconds <= 0:
            continue
        if remaining < z.pass_seconds:
            continue
        fits = int(remaining // z.pass_seconds)
        count = min(z.remaining, fits)
        if max_passes_per_zone is not None:
            count = min(count, max_passes_per_zone)
        if count > 0:
            plan.append((z.zone, count))
            remaining -= count * z.pass_seconds
    return plan


def next_action(zones: list[ZoneGoal], seconds_left: float) -> tuple[int, int] | None:
    """What to start right now, given the time left before the window closes.

    Returns (zone, passes) for the highest-priority zone whose next pass fits, or
    None if nothing more fits. Callers typically start the zone, let it run, then
    call again - so a window is driven one zone at a time with live re-evaluation.
    """
    for z in order_zones(zones):
        if z.remaining > 0 and z.pass_seconds > 0 and seconds_left >= z.pass_seconds:
            return (z.zone, min(z.remaining, int(seconds_left // z.pass_seconds)))
    return None


@dataclass
class CoveragePlan:
    """Result of a forecast over the whole period."""
    owed_seconds: float
    capacity_seconds: float
    on_track: bool
    short_seconds: float
    per_zone_owed: dict[int, float] = field(default_factory=dict)
    short_zones: list[int] = field(default_factory=list)


def forecast(zones: list[ZoneGoal], capacity_seconds: float) -> CoveragePlan:
    """Compare passes still owed against the window time left in the period.

    `capacity_seconds` is the total of all remaining allowed-window time in the
    period (the HA layer computes it from allowed days/windows and 'now').
    on_track is False when the owed time exceeds capacity; short_zones lists the
    zones that wouldn't be reached if coverage runs strictly in priority order.
    """
    per_zone = {z.zone: z.seconds_remaining for z in zones if z.remaining > 0}
    owed = sum(per_zone.values())
    short = owed - capacity_seconds

    # Which zones fall off the end if we fill capacity in priority order.
    short_zones: list[int] = []
    budget = capacity_seconds
    for z in order_zones(zones):
        if z.remaining <= 0:
            continue
        need = z.seconds_remaining
        if need <= budget:
            budget -= need
        else:
            # partially or fully short
            if budget < z.pass_seconds:
                short_zones.append(z.zone)
            budget = 0.0
    return CoveragePlan(
        owed_seconds=owed,
        capacity_seconds=capacity_seconds,
        on_track=short <= 0,
        short_seconds=max(0.0, short),
        per_zone_owed=per_zone,
        short_zones=short_zones,
    )


def record_passes(zone: ZoneGoal, now: float, passes: int = 1) -> None:
    """Credit completed passes to a zone's ledger. Only completed passes count."""
    if passes <= 0:
        return
    zone.delivered += passes
    zone.last_watered = now


def reset_period(zones: list[ZoneGoal]) -> None:
    """Start a new period: clear delivered counts (last_watered is kept as history)."""
    for z in zones:
        z.delivered = 0


def passes_for_depth(depth_inches: float, depth_per_pass_inches: float) -> int:
    """Convert a water-depth goal to whole passes, rounding up.

    `depth_per_pass_inches` comes from a zone's baseline (gallons per pass over
    the zone's area). Returns 0 if the per-pass depth isn't known yet, so the
    caller can fall back to a pass goal and say so.
    """
    if depth_per_pass_inches <= 0 or depth_inches <= 0:
        return 0
    return math.ceil(depth_inches / depth_per_pass_inches)
