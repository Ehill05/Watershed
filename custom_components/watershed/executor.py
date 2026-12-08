"""Watering executor - turns a plan into controller commands over time.

The scheduler (scheduler.py) decides *what* to run; this drives the controller to
actually do it, one zone at a time, with a stop/exit fail-safe around everything.
It is deliberately framework-light: `sleep` and `monotonic` are injected, so the
whole driver is unit-testable with a fake clock and a fake control object, and it
carries no Home Assistant imports.

Three strategies, matching the three mechanisms the capture revealed:

  RUN_DESC   - run the zone's *stored* shape now (`/job/schedule/start` run_desc),
               wait the target duration, then stop. Flash-free. The simplest and
               most certain path; the default.

  LIVE_PLAY  - programming-mode play of a *supplied* pattern without persisting it
               (`/job/programming/start` goto_point -> `.../point` x N ->
               `.../action play`). Flash-free, and the route to "load a pattern in
               and out" (e.g. seeded-area only). PRIMARY once validated in spring;
               whether `play` consumes the fed RAM points or the stored shape is
               the open question the spring test settles.

  SWAP_SHAPE - backup for LIVE_PLAY: read+save the stored shape, write the pattern
               shape, run_desc, then restore the original. Costs two flash writes
               per swap, so it takes a back seat - used only if LIVE_PLAY proves
               unusable.
               WARNING: flash memory wears out with repeated writes. Do not make
               this the everyday method (12 passes a night is about 8,700 writes a
               year). It is capped at MAX_SHAPE_WRITES_PER_DAY; past that a swap is
               refused, not silently allowed.

Fail-safe: every zone run ends in a stop (`action exit_all` + `/job/exit`), and the
loop checks `should_stop()` between steps so an abort or a crash leaves nothing
running. This complements the controller's own idle-retract (the head retracts if
no movement is commanded for a while), so a dropped HA process stops watering on
its own.
"""

from __future__ import annotations

import asyncio
from datetime import date
import logging
import time
from dataclasses import dataclass, field
from enum import Enum
from typing import Awaitable, Callable

from . import control as ctl

_LOGGER = logging.getLogger(__name__)


class Strategy(str, Enum):
    RUN_DESC = "run_desc"
    LIVE_PLAY = "live_play"
    SWAP_SHAPE = "swap_shape"


@dataclass
class ZoneRun:
    """One zone's work for this window."""
    zone: int
    head_id: int
    seconds: float                       # how long to water (passes * pass_seconds)
    term: int | None = None              # defaults to zone if not set
    pattern: list[tuple[int, int]] = field(default_factory=list)  # (angle_num, dist_um) for play/swap
    start_angle_num: int = 0
    ang_den: int = ctl.DEFAULT_ANG_DEN

    @property
    def term_or_zone(self) -> int:
        return self.zone if self.term is None else self.term


@dataclass
class RunReport:
    """What actually happened, for logging and the panel."""
    zone: int
    strategy: str
    seconds: float
    sent: bool
    ok: bool
    detail: str = ""


# Flash-wear guard for SWAP_SHAPE: two writes per swap, so this allows 5 swaps a day,
# counted for the whole controller (not per zone) until we know whether shapes live in
# the controller's flash or in each head's (docs/TO_VERIFY.md).
MAX_SHAPE_WRITES_PER_DAY = 10


class WateringExecutor:
    def __init__(self, control: ctl.WatershedControl, *,
                 sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
                 monotonic: Callable[[], float] = time.monotonic,
                 logger: logging.Logger | None = None) -> None:
        self._c = control
        self._sleep = sleep
        self._now = monotonic
        self._log = logger or _LOGGER
        self._shape_writes: tuple[str, int] = ("", 0)   # (local date, writes that day)
        self._swap_warned = False

    async def run_plan(self, runs: list[ZoneRun], strategy: Strategy = Strategy.RUN_DESC, *,
                       should_stop: Callable[[], bool] | None = None,
                       on_zone_done: Callable[[ZoneRun, RunReport], None] | None = None,
                       ) -> list[RunReport]:
        """Run each zone in order. Always stops the current zone before the next."""
        should_stop = should_stop or (lambda: False)
        reports: list[RunReport] = []
        for r in runs:
            if should_stop():
                break
            try:
                report = await self._run_zone(r, strategy, should_stop)
            except ctl.WatershedControlError as err:
                self._log.warning("zone %s run failed: %s", r.zone, err)
                report = RunReport(zone=r.zone, strategy=strategy.value, seconds=0.0,
                                   sent=False, ok=False, detail=str(err))
            finally:
                # Belt and braces: never leave a zone running between entries.
                await self._safe_stop(r)
            reports.append(report)
            if on_zone_done:
                on_zone_done(r, report)
        return reports

    async def _run_zone(self, r: ZoneRun, strategy: Strategy,
                        should_stop: Callable[[], bool]) -> RunReport:
        if strategy is Strategy.RUN_DESC:
            return await self._run_desc(r, should_stop)
        if strategy is Strategy.LIVE_PLAY:
            return await self._live_play(r, should_stop)
        if strategy is Strategy.SWAP_SHAPE:
            return await self._swap_shape(r, should_stop)
        raise ctl.WatershedControlError(f"unknown strategy {strategy!r}")

    async def _run_desc(self, r: ZoneRun, should_stop: Callable[[], bool]) -> RunReport:
        res = await self._c.async_run_zone(r.term_or_zone, r.head_id)
        if not (res.accepted or res.detail == "dry-run"):
            return RunReport(r.zone, Strategy.RUN_DESC.value, 0.0, res.sent, res.ok, res.detail)
        await self._wait(r.seconds, should_stop)
        return RunReport(r.zone, Strategy.RUN_DESC.value, r.seconds, res.sent, True, res.detail)

    async def _live_play(self, r: ZoneRun, should_stop: Callable[[], bool]) -> RunReport:
        if not r.pattern:
            raise ctl.WatershedControlError(f"zone {r.zone}: LIVE_PLAY needs a pattern")
        term = r.term_or_zone
        first_a, first_d = r.pattern[0]
        await self._c.async_goto_point(term, r.head_id, first_d, first_a, r.ang_den)
        for (a, d) in r.pattern[1:]:
            if should_stop():
                break
            await self._c.async_move_point(term, d, a, r.ang_den)
        res = await self._c.async_zone_action(term, ctl.ACTION_PLAY)
        if not (res.accepted or res.detail == "dry-run"):
            return RunReport(r.zone, Strategy.LIVE_PLAY.value, 0.0, res.sent, res.ok, res.detail)
        await self._wait(r.seconds, should_stop)
        return RunReport(r.zone, Strategy.LIVE_PLAY.value, r.seconds, res.sent, True, res.detail)

    async def _swap_shape(self, r: ZoneRun, should_stop: Callable[[], bool]) -> RunReport:
        if not r.pattern:
            raise ctl.WatershedControlError(f"zone {r.zone}: SWAP_SHAPE needs a pattern")
        term = r.term_or_zone
        day = date.today().isoformat()
        used = self._shape_writes[1] if self._shape_writes[0] == day else 0
        if getattr(self._c, "enabled", True) and not getattr(self._c, "dry_run", False):   # only real writes count
            if used + 2 > MAX_SHAPE_WRITES_PER_DAY:
                raise ctl.WatershedControlError(
                    f"zone {r.zone}: shape swap refused - today's limit of {MAX_SHAPE_WRITES_PER_DAY} "
                    "controller flash writes is used up (flash wears out with repeated writes)")
            if not self._swap_warned:
                self._swap_warned = True
                self._log.warning("Shape swap writes the controller's flash memory twice per pass; "
                                  "flash wears out with repeated writes. Limit: %s writes a day.",
                                  MAX_SHAPE_WRITES_PER_DAY)
            self._shape_writes = (day, used + 2)
        # Save the stored shape so we can put it back (flash write #1 is the new shape).
        original = None
        try:
            original = await self._c.async_read_shape_raw(r.zone)
        except ctl.WatershedControlError as err:
            self._log.warning("zone %s: could not read shape to restore later: %s", r.zone, err)
        await self._c.async_write_shape(term, r.start_angle_num, r.pattern, r.ang_den)
        try:
            res = await self._c.async_run_zone(term, r.head_id)
            if res.accepted or res.detail == "dry-run":
                await self._wait(r.seconds, should_stop)
        finally:
            await self._safe_stop(r)
            if original is not None:
                await self._restore_shape(term, original)  # flash write #2
        return RunReport(r.zone, Strategy.SWAP_SHAPE.value, r.seconds, True, True,
                         "restored" if original is not None else "no-restore")

    async def _restore_shape(self, term: int, original: dict) -> None:
        shape = original.get("shape") if isinstance(original, dict) else None
        if not isinstance(shape, dict):
            return
        pts = [(p["ang"], p["dist"]) for p in shape.get("points", [])
               if isinstance(p, dict) and "ang" in p and "dist" in p]
        start = original.get("startAngleNum", 0)
        den = shape.get("angDen", ctl.DEFAULT_ANG_DEN)
        try:
            await self._c.async_write_shape(term, start, pts, den)
        except ctl.WatershedControlError as err:
            self._log.error("zone restore failed for term %s: %s", term, err)

    async def _wait(self, seconds: float, should_stop: Callable[[], bool], step: float = 1.0) -> None:
        """Sleep in small steps so an abort takes effect within ~`step` seconds."""
        end = self._now() + max(0.0, seconds)
        while self._now() < end:
            if should_stop():
                return
            await self._sleep(min(step, max(0.0, end - self._now())))

    async def _safe_stop(self, r: ZoneRun) -> None:
        """Stop a zone and exit the job; never raises."""
        for call in (
            lambda: self._c.async_zone_action(r.term_or_zone, ctl.ACTION_EXIT_ALL),
            self._c.async_stop,
        ):
            try:
                await call()
            except ctl.WatershedControlError as err:
                self._log.debug("stop step failed for zone %s: %s", r.zone, err)
