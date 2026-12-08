"""Diagnostics download (Settings > Devices & services > Watershed > Download diagnostics).

Made to be shared in a bug report, so it leaves out anything that identifies the
controller, the home or an account: the controller's number and ID, its address,
its time zone, device IDs, any key or URL, and every map coordinate (the map is
reduced to counts). What stays is what helps find a problem: firmware version,
the state Watershed read, its settings, and counts.
"""

from __future__ import annotations

import json
from dataclasses import asdict, is_dataclass
from typing import Any

from homeassistant.components.diagnostics import async_redact_data
from homeassistant.config_entries import ConfigEntry
from homeassistant.const import __version__ as HA_VERSION
from homeassistant.core import HomeAssistant
from homeassistant.loader import async_get_integration

from .backup import async_load_master, summarize
from .const import DOMAIN
from .storage import async_load_conditions, async_load_map, async_load_restrictions

REDACT = {
    "host", "controller_id", "number", "timezone", "uid", "deviceId", "headId", "serial",
    "mac", "ssid", "token", "password", "key", "url", "lat", "lng", "latitude", "longitude",
    "entity", "entity_id",
}


def _plain(obj: Any) -> Any:
    return asdict(obj) if is_dataclass(obj) else obj


def _map_counts(layout: dict) -> dict:
    sat = layout.get("satellite") if isinstance(layout.get("satellite"), dict) else {}
    heads = layout.get("heads") or []
    return {
        "yard_areas": len(layout.get("boundaries") or []),
        "obstacles": len(layout.get("obstacles") or []),
        "heads": len(heads),
        "heads_without_zone": sum(1 for h in heads if isinstance(h, dict) and h.get("zone") is None),
        "zone_shapes": len(layout.get("zones") or {}),
        "profiles": len(layout.get("profiles") or []),
        "imagery_sources_added": len(sat.get("sources") or []),
        "size_bytes": len(json.dumps(layout, separators=(",", ":"))),
    }


async def async_get_config_entry_diagnostics(hass: HomeAssistant, entry: ConfigEntry) -> dict[str, Any]:
    coordinator = entry.runtime_data
    cid = coordinator.controller_id
    integration = await async_get_integration(hass, DOMAIN)
    control = getattr(coordinator, "control", None)
    conditions = await async_load_conditions(hass, cid)
    rules = (conditions or {}).get("rules", []) if isinstance(conditions, dict) else []
    program = await async_load_restrictions(hass, cid) or {}
    return {
        "versions": {"watershed": str(integration.version), "home_assistant": HA_VERSION},
        "entry": {"options": dict(entry.options)},
        "polling": {
            "last_update_success": coordinator.last_update_success,
            "interval_seconds": coordinator.update_interval.total_seconds() if coordinator.update_interval else None,
            "failures_in_a_row": getattr(coordinator, "_failures", 0),
        },
        "control": {
            "enabled": bool(control and control.enabled),
            "dry_run": bool(control.dry_run) if control else True,
            "status": getattr(control, "status", None),
        },
        "controller_state": async_redact_data(_plain(coordinator.data), REDACT) if coordinator.data else None,
        "master_backup": summarize(await async_load_master(hass, cid)),
        "map": _map_counts(await async_load_map(hass, cid)),
        "restrictions": {"tiers": len(program.get("tiers") or []), "active": program.get("active") is not None},
        "conditions": {"rules": len(rules),
                       "actions": sorted({r.get("action") for r in rules if isinstance(r, dict) and r.get("action")})},
    }
