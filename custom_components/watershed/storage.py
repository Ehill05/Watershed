"""Local persistence for the map layout (heads, yard boundary, zone shapes).

This is the user's own design data - where their heads sit, the yard outline, the
zone polygons they draw - kept in Home Assistant's storage, not on the controller.
Nothing here talks to the controller.
"""

from __future__ import annotations

from typing import Any

from homeassistant.core import HomeAssistant
from homeassistant.helpers.storage import Store

from .const import DOMAIN

STORAGE_VERSION = 1


def _default_map() -> dict[str, Any]:
    return {
        "heads": [],        # [{zone, x, y}] in feet
        "boundaries": [],   # [{points: [{lat, lng}]}] - one or more yard areas
        "zones": {},        # {zone: [{x, y}, ...]} polygon vertices in feet
        "background": {"type": "grid", "url": "", "width_ft": 120},
        "updated": None,
    }


def _store(hass: HomeAssistant, controller_id: str) -> Store:
    key = f"{DOMAIN}_map_{controller_id}"
    return Store(hass, STORAGE_VERSION, key)


async def async_load_map(hass: HomeAssistant, controller_id: str) -> dict[str, Any]:
    data = await _store(hass, controller_id).async_load()
    if not isinstance(data, dict):
        return _default_map()
    base = _default_map()
    base.update(data)
    return base


async def async_save_map(hass: HomeAssistant, controller_id: str, layout: dict[str, Any]) -> None:
    await _store(hass, controller_id).async_save(layout)
