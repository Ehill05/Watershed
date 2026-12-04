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

from .const import DOMAIN, WS_GET_DATA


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
        "idle": data.device_status.idle,
        "running": data.dashboard.is_running,
    }


@websocket_api.websocket_command({vol.Required("type"): WS_GET_DATA})
@websocket_api.async_response
async def _ws_get_data(hass: HomeAssistant, connection, msg) -> None:
    entries = [e for e in hass.config_entries.async_entries(DOMAIN)
               if getattr(e, "runtime_data", None) is not None]
    if not entries:
        connection.send_error(msg["id"], "not_found", "No Irrigreen controller is set up.")
        return
    coordinator = entries[0].runtime_data
    if coordinator.data is None:
        connection.send_error(msg["id"], "not_ready", "No data from the controller yet.")
        return
    connection.send_result(msg["id"], _snapshot(coordinator))


def async_register_ws(hass: HomeAssistant) -> None:
    websocket_api.async_register_command(hass, _ws_get_data)
