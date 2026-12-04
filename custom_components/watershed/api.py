"""Async read-only client for the Irrigreen controller's local HTTP API.

Uses Home Assistant's shared aiohttp session. Read-only: it only GETs status and
info endpoints and parses them with the shared model. No command/write methods
exist here yet - those are added after spring validation, behind safety guards.
"""

from __future__ import annotations

import asyncio
from dataclasses import dataclass

import aiohttp

from .model import (
    SystemInfo, Dashboard, ZonesDashboard, Schedules, DeviceStatus, SystemPref, Zone, Schedule,
)

TIMEOUT = aiohttp.ClientTimeout(total=8)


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

    @property
    def zones(self) -> list[Zone]:
        return self.zones_dashboard.zones


class WatershedApi:
    def __init__(self, host: str, session: aiohttp.ClientSession) -> None:
        self._host = host
        self._session = session

    async def _get(self, path: str) -> dict:
        url = f"http://{self._host}{path}"
        try:
            async with self._session.get(url, timeout=TIMEOUT) as resp:
                resp.raise_for_status()
                return await resp.json(content_type=None)
        except (aiohttp.ClientError, asyncio.TimeoutError) as err:
            raise WatershedApiError(f"{path}: {err}") from err

    async def async_ping(self) -> dict:
        """Cheap reachability/identity check used by the config flow."""
        return await self._get("/ping")

    async def async_get_data(self) -> WatershedData:
        """Fetch the read endpoints concurrently and return a parsed snapshot."""
        info, dash, zones, scheds, dev, pref = await asyncio.gather(
            self._get("/system/info"),
            self._get("/system/dashboard"),
            self._get("/system/zones_dashboard"),
            self._get("/system/schedules"),
            self._get("/device_status"),
            self._get("/system_pref"),
        )
        return WatershedData(
            system_info=SystemInfo.from_api(info),
            dashboard=Dashboard.from_api(dash),
            zones_dashboard=ZonesDashboard.from_api(zones),
            schedules=Schedules.from_api(scheds).active,
            device_status=DeviceStatus.from_api(dev),
            system_pref=SystemPref.from_api(pref),
        )
