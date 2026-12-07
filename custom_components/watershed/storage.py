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


# --- watering schedule config (the user's plan) ---------------------------
def _schedule_store(hass: HomeAssistant, controller_id: str) -> Store:
    return Store(hass, STORAGE_VERSION, f"{DOMAIN}_schedule_{controller_id}")


async def async_load_schedule(hass: HomeAssistant, controller_id: str) -> dict[str, Any] | None:
    data = await _schedule_store(hass, controller_id).async_load()
    return data if isinstance(data, dict) else None


async def async_save_schedule(hass: HomeAssistant, controller_id: str, cfg: dict[str, Any]) -> None:
    await _schedule_store(hass, controller_id).async_save(cfg)


# --- coverage ledger (passes delivered this period; survives restarts) -----
def _ledger_store(hass: HomeAssistant, controller_id: str) -> Store:
    return Store(hass, STORAGE_VERSION, f"{DOMAIN}_ledger_{controller_id}")


async def async_load_ledger(hass: HomeAssistant, controller_id: str) -> dict[str, Any]:
    data = await _ledger_store(hass, controller_id).async_load()
    return data if isinstance(data, dict) else {"period_key": None, "zones": {}}


async def async_save_ledger(hass: HomeAssistant, controller_id: str, ledger: dict[str, Any]) -> None:
    await _ledger_store(hass, controller_id).async_save(ledger)


# --- water-restriction tiers (the user's town levels; see restrictions.py) --
def _restrictions_store(hass: HomeAssistant, controller_id: str) -> Store:
    return Store(hass, STORAGE_VERSION, f"{DOMAIN}_restrictions_{controller_id}")


async def async_load_restrictions(hass: HomeAssistant, controller_id: str) -> dict[str, Any] | None:
    data = await _restrictions_store(hass, controller_id).async_load()
    return data if isinstance(data, dict) else None


async def async_save_restrictions(hass: HomeAssistant, controller_id: str, program: dict[str, Any]) -> None:
    await _restrictions_store(hass, controller_id).async_save(program)


# --- conditions (rules linking HA entities to watering; see conditions.py) --
def _conditions_store(hass: HomeAssistant, controller_id: str) -> Store:
    return Store(hass, STORAGE_VERSION, f"{DOMAIN}_conditions_{controller_id}")


async def async_load_conditions(hass: HomeAssistant, controller_id: str) -> list[dict[str, Any]]:
    data = await _conditions_store(hass, controller_id).async_load()
    return data.get("rules", []) if isinstance(data, dict) else []


async def async_save_conditions(hass: HomeAssistant, controller_id: str, rules: list[dict[str, Any]]) -> None:
    await _conditions_store(hass, controller_id).async_save({"rules": rules})
