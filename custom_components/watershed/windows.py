"""Scheduling-policy layer: periods, allowed-day restrictions, and time windows.

`scheduler.py` decides *what* to run (which zones, how many passes) in a
timezone-free way; `executor.py` makes it happen. This module is the missing
*when*: it turns watering restrictions and clock windows into concrete time
budgets and a right-aligned daily plan, still as pure logic (datetime in,
plain data out) so it stays trivially testable.

What it provides:
  * Period = DAY | WEEK | MONTH, with `period_bounds` for ledger reset and for
    summing how much window time is left in the current period.
  * AllowedDays restrictions: all / odd / even (by day-of-month) / specific
    weekdays / every-N-days interval. `allows(date)` is the gate.
  * TimeWindow list per day (e.g. 04:00-07:00 and 20:00-22:00).
  * `today_remaining_windows(now, ...)` - the windows still open today, clipped
    to start no earlier than `now`, on an allowed day.
  * `pack_windows(...)` - packs atomic pass-units into those windows, **right-
    aligned so each window finishes as close to its end as possible**, spilling
    across windows; whatever doesn't fit today is returned as leftover to carry
    to the next allowed day.
  * `remaining_period_capacity(...)` - total window-seconds left in the period
    from `now` on allowed days, to feed `scheduler.forecast`.

Design notes:
  * "Multiple passes per day, variable zones/time" falls out of packing *atomic
    units*: the caller expands each zone's owed passes into one unit per pass
    (zone, pass_seconds), ordered however the coverage scheduler wants, and the
    packer spreads them across windows and days on pass boundaries.
  * Odd/even is by calendar day-of-month (the common municipal rule). If a
    jurisdiction means something else, swap `AllowedDays.allows`.
  * All datetimes are naive local; the HA layer passes local `now`. Nothing here
    imports Home Assistant.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import date, datetime, timedelta
from enum import Enum


class Period(str, Enum):
    DAY = "day"
    WEEK = "week"
    MONTH = "month"


def period_bounds(d: date, period: Period) -> tuple[date, date]:
    """Inclusive (first, last) date of the period containing `d`.

    WEEK is Monday-Sunday (ISO). MONTH is the calendar month.
    """
    if period is Period.DAY:
        return (d, d)
    if period is Period.WEEK:
        start = d - timedelta(days=d.weekday())
        return (start, start + timedelta(days=6))
    if period is Period.MONTH:
        start = d.replace(day=1)
        if start.month == 12:
            nxt = start.replace(year=start.year + 1, month=1)
        else:
            nxt = start.replace(month=start.month + 1)
        return (start, nxt - timedelta(days=1))
    raise ValueError(f"unknown period {period!r}")


class DayRule(str, Enum):
    ALL = "all"
    ODD = "odd"            # odd day-of-month
    EVEN = "even"          # even day-of-month
    WEEKDAYS = "weekdays"  # a set of weekday numbers (Mon=0 .. Sun=6)
    INTERVAL = "interval"  # every N days from an anchor date


@dataclass
class AllowedDays:
    rule: DayRule = DayRule.ALL
    weekdays: frozenset[int] = field(default_factory=frozenset)  # for WEEKDAYS
    interval: int = 1                                            # for INTERVAL
    anchor: date | None = None                                   # for INTERVAL

    def allows(self, d: date) -> bool:
        if self.rule is DayRule.ALL:
            return True
        if self.rule is DayRule.ODD:
            return d.day % 2 == 1
        if self.rule is DayRule.EVEN:
            return d.day % 2 == 0
        if self.rule is DayRule.WEEKDAYS:
            return d.weekday() in self.weekdays
        if self.rule is DayRule.INTERVAL:
            if self.interval <= 0 or self.anchor is None:
                return False
            return (d - self.anchor).days % self.interval == 0
        return False


@dataclass(frozen=True)
class TimeWindow:
    """A clock window within a day, in minutes since midnight."""
    start_min: int
    end_min: int

    @classmethod
    def from_hhmm(cls, start: str, end: str) -> "TimeWindow":
        return cls(_hhmm(start), _hhmm(end))

    @property
    def length_seconds(self) -> float:
        return max(0, self.end_min - self.start_min) * 60.0

    def on(self, d: date) -> tuple[datetime, datetime]:
        """Concrete (start, end) datetimes for this window on date `d`."""
        base = datetime(d.year, d.month, d.day)
        return (base + timedelta(minutes=self.start_min),
                base + timedelta(minutes=self.end_min))


def _hhmm(s: str) -> int:
    h, m = str(s).split(":")
    return int(h) * 60 + int(m)


def today_remaining_windows(now: datetime, allowed: AllowedDays,
                            daily: list[TimeWindow]) -> list[tuple[datetime, datetime]]:
    """Windows still open today on an allowed day, each clipped to start >= now.

    Returns [] if today isn't allowed or all windows have passed. A window that
    `now` is inside is included, starting at `now`.
    """
    d = now.date()
    if not allowed.allows(d):
        return []
    out: list[tuple[datetime, datetime]] = []
    for w in sorted(daily, key=lambda x: x.start_min):
        start, end = w.on(d)
        if end <= now:
            continue
        out.append((max(start, now), end))
    return out


@dataclass
class Assignment:
    """One atomic unit placed in a window."""
    zone: int
    start: datetime
    seconds: float


def pack_windows(windows: list[tuple[datetime, datetime]],
                 units: list[tuple[int, float]],
                 ) -> tuple[list[Assignment], list[tuple[int, float]]]:
    """Pack atomic (zone, seconds) units into windows, right-aligned per window.

    Units are consumed in order. Each window takes as many leading units as fit
    in its length, then those units are scheduled back-to-back so the **last one
    ends exactly at the window end** (finish as close to the window end as
    possible); if that would start before the window's (already now-clipped)
    start, it's clamped to the start. Units that fit no remaining window are
    returned as leftover, in order, to carry to the next allowed day.
    """
    assignments: list[Assignment] = []
    i = 0
    n = len(units)
    for (wstart, wend) in windows:
        capacity = (wend - wstart).total_seconds()
        if capacity <= 0:
            continue
        # Take leading units that fit this window.
        taken: list[tuple[int, float]] = []
        used = 0.0
        while i < n:
            zone, secs = units[i]
            if used + secs > capacity + 1e-9:
                break
            taken.append((zone, secs))
            used += secs
            i += 1
        if not taken:
            continue
        # Right-align: last unit ends at wend; clamp the first start to wstart.
        first_start = wend - timedelta(seconds=used)
        if first_start < wstart:
            first_start = wstart
        t = first_start
        for (zone, secs) in taken:
            assignments.append(Assignment(zone=zone, start=t, seconds=secs))
            t = t + timedelta(seconds=secs)
    leftover = list(units[i:])
    return assignments, leftover


def remaining_period_capacity(now: datetime, period: Period,
                              allowed: AllowedDays, daily: list[TimeWindow]) -> float:
    """Total window-seconds left in the current period, from `now`, on allowed days.

    Today counts only window time still ahead of `now`; later allowed days count
    their full windows. Feed this to `scheduler.forecast` as `capacity_seconds`.
    """
    _, last = period_bounds(now.date(), period)
    total = 0.0
    # Today's remaining windows.
    for (s, e) in today_remaining_windows(now, allowed, daily):
        total += (e - s).total_seconds()
    # Future allowed days in the period.
    d = now.date() + timedelta(days=1)
    full_day = sum(w.length_seconds for w in daily)
    while d <= last:
        if allowed.allows(d):
            total += full_day
        d += timedelta(days=1)
    return total


def expand_passes(order: list[tuple[int, int, float]]) -> list[tuple[int, float]]:
    """Expand [(zone, passes, pass_seconds), ...] into atomic per-pass units.

    Keeps the caller's zone order; each zone contributes `passes` units of
    `pass_seconds`. This is what `pack_windows` consumes, so passes spread across
    windows and days on pass boundaries.
    """
    units: list[tuple[int, float]] = []
    for (zone, passes, pass_seconds) in order:
        for _ in range(max(0, int(passes))):
            units.append((zone, float(pass_seconds)))
    return units
