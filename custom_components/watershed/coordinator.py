"""Polling coordinator for the Watershed integration.

Self-healing on IP changes: the controller's address can move (DHCP), so when a
fetch fails the coordinator scans the subnet for the controller's id and adopts
whatever IP it's on now, persisting it. The configured IP stays the fast path;
rediscovery only runs on failure, rate-limited.
"""

from __future__ import annotations

import logging
import time
from datetime import timedelta

from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant
from homeassistant.helpers.aiohttp_client import async_get_clientsession
from homeassistant.helpers.update_coordinator import DataUpdateCoordinator, UpdateFailed

from .api import WatershedApi, WatershedApiError, WatershedData
from .const import CONF_HOST, DEFAULT_SCAN_INTERVAL, DOMAIN
from .discovery import async_discover_host

_LOGGER = logging.getLogger(__name__)

# Don't rescan the subnet more often than this, even if every poll fails.
RESCAN_MIN_INTERVAL = 60.0


class WatershedCoordinator(DataUpdateCoordinator[WatershedData]):
    """Fetches a fresh controller snapshot on an interval, re-finding it if it moves."""

    def __init__(self, hass: HomeAssistant, entry: ConfigEntry) -> None:
        self.entry = entry
        self.host: str = entry.data[CONF_HOST]
        self._session = async_get_clientsession(hass)
        self.api = WatershedApi(self.host, self._session)
        self._last_scan = 0.0
        # Snapshot options so the update-listener can tell an options change (which
        # should reload) from a host-only persist here (which should not).
        self._last_options = dict(entry.options)
        super().__init__(
            hass,
            _LOGGER,
            name=f"{DOMAIN} ({self.host})",
            update_interval=timedelta(seconds=DEFAULT_SCAN_INTERVAL),
        )

    async def _async_update_data(self) -> WatershedData:
        try:
            return await self.api.async_get_data()
        except WatershedApiError as err:
            # The configured IP failed - unreachable, or a different device now
            # sits there. Try to find the controller by id and adopt its new IP.
            new_host = await self._async_rediscover()
            if new_host and new_host != self.host:
                _LOGGER.info("Controller %s moved to %s; adopting", self.entry.unique_id, new_host)
                self._adopt_host(new_host)
                try:
                    return await self.api.async_get_data()
                except WatershedApiError as err2:
                    raise UpdateFailed(str(err2)) from err2
            raise UpdateFailed(str(err)) from err

    async def _async_rediscover(self) -> str | None:
        now = time.monotonic()
        if now - self._last_scan < RESCAN_MIN_INTERVAL:
            return None
        self._last_scan = now
        controller_id = self.entry.unique_id
        if not controller_id:
            return None
        return await async_discover_host(self._session, self.host, controller_id)

    def _adopt_host(self, new_host: str) -> None:
        self.host = new_host
        self.api = WatershedApi(new_host, self._session)
        if self.entry.data.get(CONF_HOST) != new_host:
            # Persist the new IP. Options are unchanged, so the update listener
            # (see __init__.py) will see no option change and won't reload.
            self.hass.config_entries.async_update_entry(
                self.entry, data={**self.entry.data, CONF_HOST: new_host})

    @property
    def controller_id(self) -> str:
        data = self.data
        if data and data.system_info.controller.number:
            return data.system_info.controller.number
        return self.entry.unique_id or self.host
