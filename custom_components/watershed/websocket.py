"""WebSocket API the sidebar panel calls for a full live snapshot.

One read command for now: it returns the coordinator's current snapshot as plain
JSON so the panel can render the dashboard, schedules and (later) map data in one
round trip. Command/write operations are added in the control phase.
"""

from __future__ import annotations

from dataclasses import asdict

import voluptuous as vol

from homeassistant.components import websocket_api
from homeassistant.core import HomeAssistant

from .backup import async_load_master, summarize
from .const import DOMAIN, WS_BACKUP_DOWNLOAD, WS_BACKUP_SUMMARY, WS_GET_DATA, WS_GET_MAP, WS_SAVE_MAP
from .storage import async_load_map, async_save_map


def _first_coordinator(hass: HomeAssistant):
    entries = [e for e in hass.config_entries.async_entries(DOMAIN)
               if getattr(e, "runtime_data", None) is not None]
    return entries[0].runtime_data if entries else None


def _snapshot(coordinator) -> dict:
    data = coordinator.data
    return {
        "controller_id": coordinator.controller_id,
        "host": coordinator.host,
        "system_info": asdict(data.system_info),
        "dashboard": asdict(data.dashboard),
        "zones": [asdict(z) for z in data.zones],
        "schedules": [asdict(s) for s in data.schedules],
        "device_status": asdict(data.device_status),
        "system_pref": asdict(data.system_pref),
        "zone_prefs": {str(n): asdict(p) for n, p in data.zone_prefs.items()},
        "zone_shapes": {str(n): asdict(p) for n, p in data.zone_shapes.items()},
        "idle": data.device_status.idle,
        "running": data.dashboard.is_running,
        "run_log": coordinator.run_log.summary() if getattr(coordinator, "run_log", None) else {"zones": {}, "active": {}},
    }


@websocket_api.websocket_command({vol.Required("type"): WS_GET_DATA})
@websocket_api.async_response
async def _ws_get_data(hass: HomeAssistant, connection, msg) -> None:
    coordinator = _first_coordinator(hass)
    if coordinator is None:
        connection.send_error(msg["id"], "not_found", "No Irrigreen controller is set up.")
        return
    if coordinator.data is None:
        connection.send_error(msg["id"], "not_ready", "No data from the controller yet.")
        return
    connection.send_result(msg["id"], _snapshot(coordinator))


@websocket_api.websocket_command({vol.Required("type"): WS_GET_MAP})
@websocket_api.async_response
async def _ws_get_map(hass: HomeAssistant, connection, msg) -> None:
    coordinator = _first_coordinator(hass)
    if coordinator is None:
        connection.send_error(msg["id"], "not_found", "No Irrigreen controller is set up.")
        return
    layout = await async_load_map(hass, coordinator.controller_id)
    connection.send_result(msg["id"], layout)


@websocket_api.websocket_command({vol.Required("type"): WS_SAVE_MAP, vol.Required("map"): dict})
@websocket_api.async_response
async def _ws_save_map(hass: HomeAssistant, connection, msg) -> None:
    coordinator = _first_coordinator(hass)
    if coordinator is None:
        connection.send_error(msg["id"], "not_found", "No Irrigreen controller is set up.")
        return
    await async_save_map(hass, coordinator.controller_id, msg["map"])
    connection.send_result(msg["id"], {"saved": True})


@websocket_api.websocket_command({vol.Required("type"): WS_BACKUP_SUMMARY})
@websocket_api.async_response
async def _ws_backup_summary(hass: HomeAssistant, connection, msg) -> None:
    coordinator = _first_coordinator(hass)
    if coordinator is None:
        connection.send_error(msg["id"], "not_found", "No Irrigreen controller is set up.")
        return
    connection.send_result(msg["id"], summarize(await async_load_master(hass, coordinator.controller_id)))


@websocket_api.require_admin
@websocket_api.websocket_command({vol.Required("type"): WS_BACKUP_DOWNLOAD})
@websocket_api.async_response
async def _ws_backup_download(hass: HomeAssistant, connection, msg) -> None:
    coordinator = _first_coordinator(hass)
    if coordinator is None:
        connection.send_error(msg["id"], "not_found", "No Irrigreen controller is set up.")
        return
    backup = await async_load_master(hass, coordinator.controller_id)
    if backup is None:
        connection.send_error(msg["id"], "not_ready", "The master backup hasn't been taken yet.")
        return
    connection.send_result(msg["id"], backup)


def async_register_ws(hass: HomeAssistant) -> None:
    websocket_api.async_register_command(hass, _ws_get_data)
    websocket_api.async_register_command(hass, _ws_get_map)
    websocket_api.async_register_command(hass, _ws_save_map)
    websocket_api.async_register_command(hass, _ws_backup_summary)
    websocket_api.async_register_command(hass, _ws_backup_download)
