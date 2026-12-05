"""Observed run history: when each zone started and stopped, as seen by polling.

Watershed doesn't start zones itself yet. It watches the controller's own runs so the
panel can estimate how far through a run a zone is ("about 6 min left"). Kept in Home
Assistant's private storage; it records times only - no controller IDs beyond the
storage key, nothing about your network.

The start/stop logic lives in RunHistory, which has no Home Assistant dependencies so
it can be tested on its own. RunLog wires it to the coordinator and storage.
"""

from __future__ import annotations

import logging
from datetime import datetime, timedelta
from statistics import median
from typing import Any

from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers.storage import Store
from homeassistant.util import dt as dt_util

from .const import DOMAIN

_LOGGER = logging.getLogger(__name__)

STORE_VERSION = 1
KEEP_PER_ZONE = 20          # newest runs kept per zone
MIN_RUN = 20                # seconds; shorter blips aren't runs
STALE = timedelta(minutes=3)  # no poll for this long: Home Assistant was down, so we don't know the end
TYPICAL_OF = 5              # typical duration = median of this many recent runs
AFTER_UPDATE = timedelta(minutes=20)  # runs starting this soon after a firmware change are the
                                      # controller's own checks, not watering - left out


def _label(value: Any) -> str | None:
    """A short, plain label for a running-schedule entry, whatever shape it comes in."""
    if isinstance(value, dict):
        for key in ("id", "name", "schedule", "slot"):
            if value.get(key) not in (None, ""):
                return str(value[key])[:24]
        return None
    if isinstance(value, (int, str)) and str(value) != "":
        return str(value)[:24]
    return None


def running_zone_numbers(dashboard_running: list, zones: list) -> set[int]:
    """Zones the controller reports as running, from either place it reports them."""
    out: set[int] = set()
    for item in dashboard_running or []:
        n = item.get("zone") if isinstance(item, dict) else item
        if isinstance(n, int) and 0 < n < 1000:
            out.add(n)
    for z in zones or []:
        if getattr(z, "is_running", False):
            out.add(z.zone)
    return out


class RunHistory:
    """Pure start/stop bookkeeping. `observe` is called once per poll."""

    def __init__(self, data: dict | None = None) -> None:
        data = data if isinstance(data, dict) else {}
        self.zones: dict[str, list[dict]] = {k: list(v) for k, v in (data.get("zones") or {}).items() if isinstance(v, list)}
        self.active: dict[str, dict] = {k: dict(v) for k, v in (data.get("active") or {}).items() if isinstance(v, dict)}
        self.fw: str | None = data.get("fw")            # controller firmware last seen
        self.fw_at: str | None = data.get("fw_at")      # when it last changed

    def as_dict(self) -> dict:
        return {"zones": self.zones, "active": self.active, "fw": self.fw, "fw_at": self.fw_at}

    def observe(self, running: set[int], schedule: str | None, now: datetime, firmware: str | None = None) -> bool:
        """Update from one poll. Returns True when something worth saving changed."""
        changed = False
        iso = now.isoformat()
        if firmware:
            if self.fw and firmware != self.fw:          # an update: anything running now is a check
                self.fw_at = iso
                for cur in self.active.values():
                    cur["maint"] = True
                changed = True
            if firmware != self.fw:
                self.fw = firmware
                changed = True
        recent_update = bool(self.fw_at) and now - datetime.fromisoformat(self.fw_at) < AFTER_UPDATE
        for n in running:
            key = str(n)
            cur = self.active.get(key)
            if cur and now - datetime.fromisoformat(cur["seen"]) > STALE:
                self._close(key, cur, now)          # a gap we can't account for: close what we knew
                cur = None
            if cur is None:
                self.active[key] = {"start": iso, "seen": iso, "sched": schedule}
                if recent_update:
                    self.active[key]["maint"] = True
                changed = True
            else:
                cur["seen"] = iso
        for key in [k for k in self.active if int(k) not in running]:
            self._close(key, self.active[key], now)
            changed = True
        return changed

    def _close(self, key: str, cur: dict, now: datetime) -> None:
        start, seen = datetime.fromisoformat(cur["start"]), datetime.fromisoformat(cur["seen"])
        # it stopped somewhere between the last poll that saw it and this one; when that
        # gap is long (Home Assistant was down), the last sighting is the safer end
        end = seen if now - seen > STALE else seen + (now - seen) / 2
        secs = int((end - start).total_seconds())
        self.active.pop(key, None)
        if secs >= MIN_RUN and not cur.get("maint"):
            runs = self.zones.setdefault(key, [])
            runs.append({"start": cur["start"], "secs": secs, "sched": cur.get("sched")})
            del runs[:-KEEP_PER_ZONE]

    def summary(self) -> dict:
        zones = {}
        for key, runs in self.zones.items():
            recent = runs[-TYPICAL_OF:]
            by_sched: dict[str, list[int]] = {}
            for r in runs:
                if r.get("sched"):
                    by_sched.setdefault(r["sched"], []).append(r["secs"])
            zones[key] = {
                "count": len(runs),
                "typical_secs": int(median(r["secs"] for r in recent)) if recent else None,
                "by_sched": {s: int(median(v[-TYPICAL_OF:])) for s, v in by_sched.items()},
                "recent": list(reversed(runs[-5:])),
            }
        return {"zones": zones, "active": {k: {"start": v["start"], "sched": v.get("sched")} for k, v in self.active.items()}}


class RunLog:
    """Feeds coordinator polls into RunHistory and keeps it in private storage."""

    def __init__(self, hass: HomeAssistant, coordinator) -> None:
        self.hass = hass
        self.coordinator = coordinator
        self.history = RunHistory()
        self._store: Store | None = None

    async def async_start(self) -> callback:
        self._store = Store(self.hass, STORE_VERSION, f"{DOMAIN}_runlog_{self.coordinator.controller_id}", private=True)
        self.history = RunHistory(await self._store.async_load())
        self._on_update()
        return self.coordinator.async_add_listener(self._on_update)

    @callback
    def _on_update(self) -> None:
        data = self.coordinator.data
        if data is None or not self.coordinator.last_update_success:
            return                                   # an outage isn't the zone stopping
        running = running_zone_numbers(data.dashboard.running_zones, data.zones)
        scheds = data.dashboard.running_schedules or []
        fw = data.system_info.controller.version or None
        if self.history.observe(running, _label(scheds[0]) if scheds else None, dt_util.utcnow(), fw) and self._store:
            self._store.async_delay_save(self.history.as_dict, 5)

    def summary(self) -> dict:
        return self.history.summary()
