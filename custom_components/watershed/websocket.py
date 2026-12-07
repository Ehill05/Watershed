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

from homeassistant.util import dt as dt_util

from .backup import async_load_master, summarize
from .const import (
    DOMAIN, WS_BACKUP_DOWNLOAD, WS_BACKUP_SUMMARY, WS_CONTROL_STATUS,
    WS_GET_DATA, WS_GET_MAP, WS_GET_SCHEDULE, WS_RUN_ZONE, WS_SAVE_MAP,
    WS_SAVE_SCHEDULE, WS_SCHEDULE_PREVIEW, WS_STOP,
)
from .control import WatershedControlError
from . import plan as planmod
from .storage import (
    async_load_ledger, async_load_map, async_load_schedule,
    async_save_map, async_save_schedule,
)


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
        "control": _control_status(coordinator),
    }


def _control_status(coordinator) -> dict:
    control = getattr(coordinator, "control", None)
    if control is None:
        return {"status": "disabled", "enabled": False, "dry_run": True}
    return {"status": control.status, "enabled": control.enabled, "dry_run": control.dry_run}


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


@websocket_api.websocket_command({vol.Required("type"): WS_CONTROL_STATUS})
@websocket_api.async_response
async def _ws_control_status(hass: HomeAssistant, connection, msg) -> None:
    coordinator = _first_coordinator(hass)
    if coordinator is None:
        connection.send_error(msg["id"], "not_found", "No Irrigreen controller is set up.")
        return
    connection.send_result(msg["id"], _control_status(coordinator))


@websocket_api.require_admin
@websocket_api.websocket_command({
    vol.Required("type"): WS_RUN_ZONE,
    vol.Required("zone"): int,
})
@websocket_api.async_response
async def _ws_run_zone(hass: HomeAssistant, connection, msg) -> None:
    coordinator = _first_coordinator(hass)
    if coordinator is None:
        connection.send_error(msg["id"], "not_found", "No Irrigreen controller is set up.")
        return
    control = getattr(coordinator, "control", None)
    if control is None or not control.enabled:
        connection.send_error(msg["id"], "control_disabled",
                              "Watering control is off. Turn it on in the integration's options.")
        return
    try:
        desc = await control.async_head_descriptor(msg["zone"])
        result = await control.async_run_zone(desc["term"], desc["id"])
    except WatershedControlError as err:
        connection.send_error(msg["id"], "control_error", str(err))
        return
    connection.send_result(msg["id"], {
        "zone": msg["zone"], "sent": result.sent, "accepted": result.accepted,
        "status": result.status, "detail": result.detail,
    })


@websocket_api.require_admin
@websocket_api.websocket_command({vol.Required("type"): WS_STOP})
@websocket_api.async_response
async def _ws_stop(hass: HomeAssistant, connection, msg) -> None:
    coordinator = _first_coordinator(hass)
    if coordinator is None:
        connection.send_error(msg["id"], "not_found", "No Irrigreen controller is set up.")
        return
    control = getattr(coordinator, "control", None)
    if control is None or not control.enabled:
        connection.send_error(msg["id"], "control_disabled",
                              "Watering control is off. Turn it on in the integration's options.")
        return
    try:
        result = await control.async_stop()
    except WatershedControlError as err:
        connection.send_error(msg["id"], "control_error", str(err))
        return
    connection.send_result(msg["id"], {
        "sent": result.sent, "accepted": result.accepted,
        "status": result.status, "detail": result.detail,
    })


@websocket_api.websocket_command({vol.Required("type"): WS_GET_SCHEDULE})
@websocket_api.async_response
async def _ws_get_schedule(hass: HomeAssistant, connection, msg) -> None:
    coordinator = _first_coordinator(hass)
    if coordinator is None:
        connection.send_error(msg["id"], "not_found", "No Irrigreen controller is set up.")
        return
    saved = await async_load_schedule(hass, coordinator.controller_id)
    cfg = planmod.validate(saved) if saved else dict(planmod.DEFAULT_SCHEDULE)
    connection.send_result(msg["id"], {"schedule": cfg})


@websocket_api.require_admin
@websocket_api.websocket_command({
    vol.Required("type"): WS_SAVE_SCHEDULE,
    vol.Required("schedule"): dict,
})
@websocket_api.async_response
async def _ws_save_schedule(hass: HomeAssistant, connection, msg) -> None:
    coordinator = _first_coordinator(hass)
    if coordinator is None:
        connection.send_error(msg["id"], "not_found", "No Irrigreen controller is set up.")
        return
    cfg = planmod.validate(msg["schedule"])
    await async_save_schedule(hass, coordinator.controller_id, cfg)
    connection.send_result(msg["id"], {"schedule": cfg})


@websocket_api.websocket_command({vol.Required("type"): WS_SCHEDULE_PREVIEW})
@websocket_api.async_response
async def _ws_schedule_preview(hass: HomeAssistant, connection, msg) -> None:
    coordinator = _first_coordinator(hass)
    if coordinator is None:
        connection.send_error(msg["id"], "not_found", "No Irrigreen controller is set up.")
        return
    saved = await async_load_schedule(hass, coordinator.controller_id)
    cfg = planmod.validate(saved) if saved else dict(planmod.DEFAULT_SCHEDULE)
    ledger = await async_load_ledger(hass, coordinator.controller_id)
    # Naive local time: the plan/windows layer works in local wall-clock.
    preview = planmod.build_preview(cfg, dt_util.now().replace(tzinfo=None), ledger)
    connection.send_result(msg["id"], preview)


def async_register_ws(hass: HomeAssistant) -> None:
    websocket_api.async_register_command(hass, _ws_get_data)
    websocket_api.async_register_command(hass, _ws_get_map)
    websocket_api.async_register_command(hass, _ws_save_map)
    websocket_api.async_register_command(hass, _ws_backup_summary)
    websocket_api.async_register_command(hass, _ws_backup_download)
    websocket_api.async_register_command(hass, _ws_control_status)
    websocket_api.async_register_command(hass, _ws_run_zone)
    websocket_api.async_register_command(hass, _ws_stop)
    websocket_api.async_register_command(hass, _ws_get_schedule)
    websocket_api.async_register_command(hass, _ws_save_schedule)
    websocket_api.async_register_command(hass, _ws_schedule_preview)
