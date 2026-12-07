"""Watering runner: the trigger that drives the saved plan on the controller.

Ties the plan to the executor on a clock. On each tick it asks plan.due_now what
should be running right now, and if a zone is due it runs one pass via the
executor, then credits the coverage ledger and persists it. The ledger resets when
the period rolls over, so pass goals are counted per day/week/month and carry-over
survives restarts.

Safety:
  * does nothing unless watering control is enabled (dry-run still just logs);
  * a busy guard means ticks never overlap a run in flight;
  * each due assignment is one pass, credited only when the run reports ok, so a
    failed or refused command doesn't advance the ledger.

Framework-light and unit-tested (test_runner.py) with fakes; the HA layer calls
async_run_once on an interval and supplies the cfg/ledger providers.
"""

from __future__ import annotations

import logging
from datetime import datetime
from typing import Awaitable, Callable

from . import plan as planmod
from . import control as ctl
from .executor import Strategy, WateringExecutor, ZoneRun

_LOGGER = logging.getLogger(__name__)


class WateringRunner:
    def __init__(self, control: ctl.WatershedControl, executor: WateringExecutor, *,
                 get_cfg: Callable[[], dict | None],
                 load_ledger: Callable[[], Awaitable[dict]],
                 save_ledger: Callable[[dict], Awaitable[None]],
                 strategy: Strategy = Strategy.RUN_DESC,
                 logger: logging.Logger | None = None) -> None:
        self._control = control
        self._executor = executor
        self._get_cfg = get_cfg
        self._load_ledger = load_ledger
        self._save_ledger = save_ledger
        self._strategy = strategy
        self._log = logger or _LOGGER
        self._busy = False

    @property
    def busy(self) -> bool:
        return self._busy

    async def async_run_once(self, now: datetime) -> dict | None:
        """One tick. Returns a small record of what it did, or None if nothing."""
        if self._busy:
            return None
        if not self._control.enabled:
            return None
        cfg = self._get_cfg()
        if not cfg or not cfg.get("zones"):
            return None

        ledger = await self._load_ledger()
        ledger = self._roll_period(cfg, now, ledger)

        due = planmod.due_now(cfg, now, ledger)
        if due is None:
            return None
        zone, seconds = due

        self._busy = True
        try:
            # Resolve the head descriptor (term, id) live; never stored.
            try:
                desc = await self._control.async_head_descriptor(zone)
            except ctl.WatershedControlError as err:
                self._log.warning("runner: no descriptor for zone %s: %s", zone, err)
                return {"zone": zone, "ran": False, "detail": str(err)}

            run = ZoneRun(zone=zone, head_id=int(desc["id"]), seconds=float(seconds),
                          term=int(desc.get("term", zone)))
            reports = await self._executor.run_plan([run], self._strategy)
            ok = bool(reports and reports[0].ok)
            if ok:
                self._credit(ledger, zone, now)
                await self._save_ledger(ledger)
            return {"zone": zone, "ran": ok, "seconds": seconds,
                    "detail": reports[0].detail if reports else "no report"}
        finally:
            self._busy = False

    # --- ledger helpers ----------------------------------------------------- #
    def _roll_period(self, cfg: dict, now: datetime, ledger: dict) -> dict:
        key = planmod.period_key(now.date(), planmod._period(cfg))
        if not isinstance(ledger, dict):
            ledger = {}
        if ledger.get("period_key") != key:
            self._log.debug("runner: new period %s (was %s); resetting ledger",
                            key, ledger.get("period_key"))
            ledger = {"period_key": key, "zones": {}}
        ledger.setdefault("zones", {})
        return ledger

    def _credit(self, ledger: dict, zone: int, now: datetime) -> None:
        z = ledger["zones"].setdefault(str(zone), {"delivered": 0, "last": None})
        z["delivered"] = int(z.get("delivered", 0)) + 1
        z["last"] = now.timestamp()
