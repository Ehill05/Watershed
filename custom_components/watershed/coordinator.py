"""Polling coordinator for the Watershed integration."""

from __future__ import annotations

import logging
from datetime import timedelta

from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant
from homeassistant.helpers.aiohttp_client import async_get_clientsession
from homeassistant.helpers.update_coordinator import DataUpdateCoordinator, UpdateFailed

from .api import WatershedApi, WatershedApiError, WatershedData
from .const import CONF_HOST, DEFAULT_SCAN_INTERVAL, DOMAIN

_LOGGER = logging.getLogger(__name__)


class WatershedCoordinator(DataUpdateCoordinator[WatershedData]):
    """Fetches a fresh controller snapshot on an interval."""

    def __init__(self, hass: HomeAssistant, entry: ConfigEntry) -> None:
        self.host: str = entry.data[CONF_HOST]
        self.api = WatershedApi(self.host, async_get_clientsession(hass))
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
            raise UpdateFailed(str(err)) from err

    @property
    def controller_id(self) -> str:
        data = self.data
        if data and data.system_info.controller.number:
            return data.system_info.controller.number
        return self.host
