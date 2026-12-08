"""Async read-only client for the Irrigreen controller's local HTTP API.

Uses Home Assistant's shared aiohttp session. Read-only: it only GETs status and
info endpoints and parses them with the shared model. No command/write methods
exist here yet - those are added after spring validation, behind safety guards.
"""

from __future__ import annotations

import asyncio
import logging
import time
from dataclasses import dataclass, field

import aiohttp

_LOGGER = logging.getLogger(__name__)

from .model import (
    SystemInfo, Dashboard, ZonesDashboard, Schedules, DeviceStatus, SystemPref, Zone, Schedule, ZonePref, ZoneShape,
)

TIMEOUT = aiohttp.ClientTimeout(total=8)
# Zone settings change rarely; read them on start-up and then every 15 minutes,
# one zone at a time, to keep traffic close to what the app itself generates.
ZONE_PREF_INTERVAL = 15 * 60  # also covers zone shapes
# Firmware info, the controller's own schedules and its system settings change rarely
# (and Watershed re-reads them at once after changing one), so they aren't re-read on
# every poll: the live-state reads are.
SLOW_INTERVAL = 5 * 60


class WatershedApiError(Exception):
    """Raised when the controller can't be reached or returns something unusable."""


@dataclass
class WatershedData:
    """One snapshot of the controller, as the coordinator serves it to entities."""
    system_info: SystemInfo
    dashboard: Dashboard
    zones_dashboard: ZonesDashboard
    schedules: list[Schedule]
    device_status: DeviceStatus
    system_pref: SystemPref
    zone_prefs: dict[int, ZonePref] = field(default_factory=dict)
    zone_shapes: dict[int, ZoneShape] = field(default_factory=dict)

    @property
    def zones(self) -> list[Zone]:
        return self.zones_dashboard.zones


class WatershedApi:
    def __init__(self, host: str, session: aiohttp.ClientSession) -> None:
        self._host = host
        self._session = session
        self._zone_prefs: dict[int, ZonePref] = {}
        self._zone_shapes: dict[int, ZoneShape] = {}
        self._zone_prefs_at = 0.0
        self._slow: dict[str, dict] = {}   # last good /system/info, /system/schedules, /system_pref
        self._slow_at = 0.0

    def invalidate_slow(self) -> None:
        """Re-read firmware info, schedules and system settings on the next poll."""
        self._slow_at = 0.0

    async def _get(self, path: str) -> dict:
        url = f"http://{self._host}{path}"
        try:
            async with self._session.get(url, timeout=TIMEOUT) as resp:
                resp.raise_for_status()
                return await resp.json(content_type=None)
        except (aiohttp.ClientError, asyncio.TimeoutError) as err:
            raise WatershedApiError(f"{path}: {err}") from err

    async def async_get_raw(self, path: str) -> dict:
        """One read, unparsed - used only for the master backup."""
        return await self._get(path)

    async def async_ping(self) -> dict:
        """Cheap reachability/identity check used by the config flow."""
        return await self._get("/ping")

    async def async_get_data(self) -> WatershedData:
        """Fetch the read endpoints concurrently and return a parsed snapshot.

        The live-state endpoints (dashboard, zones, device status) are required;
        if the controller can't serve any of them the fetch fails and Home
        Assistant retries. The rest - firmware info, schedules, system prefs -
        are best-effort: a controller that 404s one of them (some firmware/boot
        states don't serve every path locally) still sets up, with that piece
        defaulting empty, rather than blocking the whole integration.
        """
        slow_due = not self._slow_at or time.monotonic() - self._slow_at > SLOW_INTERVAL
        async def _skip() -> None:
            return None
        info, dash, zones, scheds, dev, pref = await asyncio.gather(
            self._get("/system/info") if slow_due else _skip(),
            self._get("/system/dashboard"),
            self._get("/system/zones_dashboard"),
            self._get("/system/schedules") if slow_due else _skip(),
            self._get("/device_status"),
            self._get("/system_pref") if slow_due else _skip(),
            return_exceptions=True,
        )

        # Required live state: fail (and let HA retry) only if a core read is unusable.
        for path, result in (("/system/dashboard", dash),
                             ("/system/zones_dashboard", zones),
                             ("/device_status", dev)):
            if isinstance(result, Exception):
                raise WatershedApiError(f"{path}: {result}")

        def _opt(result, default, path):
            if isinstance(result, Exception):
                _LOGGER.debug("optional read %s unavailable: %s", path, result)
                return default
            return result

        if slow_due:
            # a read that fails keeps its last good value (or empty, the first time)
            for path, res in (("/system/info", info), ("/system/schedules", scheds), ("/system_pref", pref)):
                got = _opt(res, None, path)
                if got is not None:
                    self._slow[path] = got
            self._slow_at = time.monotonic()
        info = self._slow.get("/system/info", {})
        scheds = self._slow.get("/system/schedules", {})
        pref = self._slow.get("/system_pref", {})

        # A reply in a shape the parser doesn't expect (e.g. new firmware) is reported
        # as a controller problem HA retries, not an unexpected crash with a traceback.
        try:
            zone_list = ZonesDashboard.from_api(zones).zones
            if not self._zone_prefs_at or time.monotonic() - self._zone_prefs_at > ZONE_PREF_INTERVAL:
                await self._refresh_zone_prefs([z.zone for z in zone_list])
            return WatershedData(
                system_info=SystemInfo.from_api(info),
                dashboard=Dashboard.from_api(dash),
                zones_dashboard=ZonesDashboard.from_api(zones),
                schedules=Schedules.from_api(scheds).active,
                device_status=DeviceStatus.from_api(dev),
                system_pref=SystemPref.from_api(pref),
                zone_prefs=dict(self._zone_prefs),
                zone_shapes=dict(self._zone_shapes),
            )
        except (TypeError, ValueError, KeyError, AttributeError) as err:
            raise WatershedApiError(f"unexpected reply from the controller: {type(err).__name__}: {err}") from err

    def invalidate_zone_prefs(self) -> None:
        """Re-read zone settings on the next poll (after Watershed changes one)."""
        self._zone_prefs_at = 0.0

    async def _refresh_zone_prefs(self, zone_numbers: list[int]) -> None:
        """Read /sprinkler_pref/<n> and /shape/<n> sequentially. A read that fails keeps its last value."""
        for n in zone_numbers:
            if not isinstance(n, int) or not 1 <= n <= 16:
                continue
            try:
                self._zone_prefs[n] = ZonePref.from_api(n, await self._get(f"/sprinkler_pref/{n}"))
            except WatershedApiError:
                pass
            try:
                self._zone_shapes[n] = ZoneShape.from_api(n, await self._get(f"/shape/{n}"))
            except WatershedApiError:
                pass
        self._zone_prefs_at = time.monotonic()
