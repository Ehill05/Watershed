"""WebSocket API the sidebar panel calls for a full live snapshot.

One read command for now: it returns the coordinator's current snapshot as plain
JSON so the panel can render the dashboard, schedules and (later) map data in one
round trip. Command/write operations are added in the control phase.
"""

from __future__ import annotations

from functools import wraps

import json
import time

from dataclasses import asdict

import voluptuous as vol

from homeassistant.components import websocket_api
from homeassistant.core import HomeAssistant
from homeassistant.exceptions import Unauthorized

from homeassistant.util import dt as dt_util

from .backup import async_load_master, summarize
from .const import (
    CONF_EDITORS, DOMAIN, WS_BACKUP_DOWNLOAD, WS_BACKUP_SUMMARY, WS_CHECK_MANUAL, WS_CONTROL_STATUS,
    WS_GET_DATA, WS_REFRESH, WS_GET_MAP, WS_GET_RESTRICTIONS, WS_GET_SCHEDULE, WS_RESTRICTIONS_PREVIEW,
    WS_RUN_ZONE, WS_SAVE_MAP, WS_SAVE_RESTRICTIONS, WS_SAVE_SCHEDULE, WS_SCHEDULE_PREVIEW,
    WS_SCHEDULE_WEEK, WS_SET_TIER, WS_SET_ZONE_PREF, WS_STOP,
    WS_CHECK_RULE, WS_EXPORT_CONDITIONS, WS_FIND_ENTITIES, WS_GET_CONDITIONS, WS_IMPORT_CONDITIONS,
    WS_LOAD_PACK, WS_SAVE_CONDITIONS, WS_LOCATE_TAPE, WS_LOCATE_TRACK, WS_TRACK,
)
from .control import WatershedControlError
from . import conditions as cmod
from . import locate as lmod
from .tracker import TrackRecorder
from . import plan as planmod
from . import restrictions as rmod
from .storage import (
    async_load_ledger, async_load_map, async_load_schedule,
    async_save_conditions, async_save_map, async_save_restrictions, async_save_schedule,
)


def _now():
    # Naive local time: the plan/windows/restrictions layers work in local wall-clock.
    return dt_util.now().replace(tzinfo=None)


def _program(coordinator) -> dict:
    return getattr(coordinator, "restrictions", None) or rmod.validate(rmod.EMPTY_PROGRAM)


async def _plan_ctx(hass, coordinator):
    saved = await async_load_schedule(hass, coordinator.controller_id)
    cfg = planmod.validate(saved) if saved else dict(planmod.DEFAULT_SCHEDULE)
    ledger = await async_load_ledger(hass, coordinator.controller_id)
    return cfg, ledger


def _effect(coordinator) -> "cmod.Effect":
    conds = getattr(coordinator, "conditions", None)
    return conds.effect if conds else cmod.Effect()


def _conditions_status(coordinator) -> dict:
    eff = _effect(coordinator)
    d = eff.to_dict()
    d["count"] = len(getattr(getattr(coordinator, "conditions", None), "rules", []) or [])
    return d


def _active_run(coordinator) -> dict | None:
    runner = getattr(coordinator, "runner", None)
    cur = getattr(runner, "current", None) if runner else None
    return dict(cur) if cur else None


def can_edit(hass: HomeAssistant, user) -> bool:
    """Admins, plus the users an admin listed as editors in Watershed's options."""
    if user is None:
        return False
    if user.is_admin:
        return True
    return any(user.id in (e.options.get(CONF_EDITORS) or []) for e in hass.config_entries.async_entries(DOMAIN))


def require_editor(func):
    """Like websocket_api.require_admin, but also lets Watershed's editors through."""
    @wraps(func)
    def with_editor(hass: HomeAssistant, connection, msg) -> None:
        if not can_edit(hass, connection.user):
            raise Unauthorized
        func(hass, connection, msg)
    return with_editor


def _first_coordinator(hass: HomeAssistant):
    entries = [e for e in hass.config_entries.async_entries(DOMAIN)
               if getattr(e, "runtime_data", None) is not None]
    return entries[0].runtime_data if entries else None


def _snapshot(coordinator) -> dict:
    data = coordinator.data
    return {
        "controller_id": coordinator.controller_id,
        "host": coordinator.host,
        "updated": coordinator.last_ok.isoformat() if getattr(coordinator, "last_ok", None) else None,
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
        "active_run": _active_run(coordinator),
        "restrictions": rmod.status(_program(coordinator), _now()),
        "conditions": _conditions_status(coordinator),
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
    connection.send_result(msg["id"], {**_snapshot(coordinator), "can_edit": can_edit(hass, connection.user)})


# A manual refresh re-reads everything (about 20 requests), so taps closer together
# than this share one read.
REFRESH_MIN_GAP = 10.0


@websocket_api.websocket_command({vol.Required("type"): WS_REFRESH})
@websocket_api.async_response
async def _ws_refresh(hass: HomeAssistant, connection, msg) -> None:
    """Re-read everything from the controller now (the panel's Refresh button)."""
    coordinator = _first_coordinator(hass)
    if coordinator is None:
        connection.send_error(msg["id"], "not_found", "No Irrigreen controller is set up.")
        return
    now = time.monotonic()
    if now - getattr(coordinator, "manual_refresh_at", 0.0) >= REFRESH_MIN_GAP:
        coordinator.manual_refresh_at = now
        coordinator.api.invalidate_slow()
        coordinator.api.invalidate_zone_prefs()
        await coordinator.async_refresh()
    if not coordinator.last_update_success or coordinator.data is None:
        connection.send_error(msg["id"], "unreachable", "Couldn't reach the controller. Check that it's powered on and connected.")
        return
    connection.send_result(msg["id"], {**_snapshot(coordinator), "can_edit": can_edit(hass, connection.user)})


@websocket_api.websocket_command({vol.Required("type"): WS_GET_MAP})
@websocket_api.async_response
async def _ws_get_map(hass: HomeAssistant, connection, msg) -> None:
    coordinator = _first_coordinator(hass)
    if coordinator is None:
        connection.send_error(msg["id"], "not_found", "No Irrigreen controller is set up.")
        return
    layout = await async_load_map(hass, coordinator.controller_id)
    if not can_edit(hass, connection.user):
        layout = map_for_viewer(layout)
    connection.send_result(msg["id"], layout)


# A saved map is a few hundred KB even for a big yard with many profiles.
MAX_MAP_BYTES = 4_000_000


def map_for_viewer(layout: dict) -> dict:
    """The map as a non-admin sees it: imagery sources that need a key are left out.

    The key would otherwise be readable by every Home Assistant user. Those viewers
    get the built-in maps instead.
    """
    out = dict(layout)
    sat = out.get("satellite")
    if isinstance(sat, dict):
        sat = dict(sat)
        srcs = sat.get("sources") if isinstance(sat.get("sources"), list) else []
        kept = [x for x in srcs if not (isinstance(x, dict) and x.get("key"))]
        sat["sources"] = kept
        if sat.get("key"):                           # the older single custom source, with a key
            sat.pop("key", None)
            sat.pop("url", None)
        if sat.get("layer") not in {x.get("id") for x in kept if isinstance(x, dict)} | {"osm", "esri", "usgs"}:
            sat["layer"] = "osm"
        out["satellite"] = sat
    return out


@require_editor
@websocket_api.websocket_command({vol.Required("type"): WS_SAVE_MAP, vol.Required("map"): dict})
@websocket_api.async_response
async def _ws_save_map(hass: HomeAssistant, connection, msg) -> None:
    coordinator = _first_coordinator(hass)
    if coordinator is None:
        connection.send_error(msg["id"], "not_found", "No Irrigreen controller is set up.")
        return
    if len(json.dumps(msg["map"], separators=(",", ":"))) > MAX_MAP_BYTES:
        connection.send_error(msg["id"], "too_large", "The map is too large to save (over 4 MB).")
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


@websocket_api.websocket_command({
    vol.Required("type"): WS_CHECK_MANUAL,
    vol.Required("seconds"): vol.All(vol.Coerce(float), vol.Range(min=0, max=4 * 3600)),
})
@websocket_api.async_response
async def _ws_check_manual(hass: HomeAssistant, connection, msg) -> None:
    coordinator = _first_coordinator(hass)
    if coordinator is None:
        connection.send_error(msg["id"], "not_found", "No Irrigreen controller is set up.")
        return
    connection.send_result(msg["id"], rmod.check_manual(_program(coordinator), _now(), msg["seconds"]))


@require_editor
@websocket_api.websocket_command({
    vol.Required("type"): WS_RUN_ZONE,
    vol.Required("zone"): vol.All(int, vol.Range(min=1, max=64)),
    vol.Optional("seconds"): vol.All(vol.Coerce(float), vol.Range(min=10, max=4 * 3600)),
    vol.Optional("passes", default=0): vol.All(int, vol.Range(min=0, max=20)),
    vol.Optional("override", default=False): bool,
})
@websocket_api.async_response
async def _ws_run_zone(hass: HomeAssistant, connection, msg) -> None:
    """Run a zone. With `seconds`, runs for that long (and stops), counting `passes`
    toward the plan; checks the active restriction tier first unless `override`."""
    coordinator = _first_coordinator(hass)
    if coordinator is None:
        connection.send_error(msg["id"], "not_found", "No Irrigreen controller is set up.")
        return
    control = getattr(coordinator, "control", None)
    if control is None or not control.enabled:
        connection.send_error(msg["id"], "control_disabled",
                              "Watering control is off. Turn it on in the integration's options.")
        return
    seconds = msg.get("seconds")
    if seconds is None:
        # Legacy: start the zone's stored routine and return (no timer).
        try:
            desc = await control.async_head_descriptor(msg["zone"])
            result = await control.async_run_zone(desc["term"], desc["id"])
        except WatershedControlError as err:
            connection.send_error(msg["id"], "control_error", str(err))
            return
        coordinator.poke()
        connection.send_result(msg["id"], {
            "zone": msg["zone"], "sent": result.sent, "accepted": result.accepted,
            "status": result.status, "detail": result.detail,
        })
        return
    chk = rmod.check_manual(_program(coordinator), _now(), seconds)
    if not chk["allowed"] and not msg["override"]:
        connection.send_error(msg["id"], "restricted", chk["reason"])
        return
    held = _effect(coordinator).holds(msg["zone"])
    if held and not msg["override"]:
        connection.send_error(msg["id"], "held", "Held by a condition: " + ", ".join(held))
        return
    runner = getattr(coordinator, "runner", None)
    if runner is None or not runner.claim():
        connection.send_error(msg["id"], "busy", "Something is already watering. Stop it first.")
        return
    # Background task: a run can last many minutes, and Home Assistant shouldn't wait
    # on it to finish starting up or shutting down.
    hass.async_create_background_task(
        runner.async_run_manual(msg["zone"], seconds, msg["passes"], _now(), claimed=True),
        f"watershed_manual_run_zone_{msg['zone']}")
    coordinator.poke()
    connection.send_result(msg["id"], {"zone": msg["zone"], "started": True, "seconds": seconds,
                                       "dry_run": control.dry_run, "overrode": not chk["allowed"]})


@require_editor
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
    runner = getattr(coordinator, "runner", None)
    if runner is not None:
        runner.request_stop()          # ends a timed run; the executor then stops the head
    try:
        result = await control.async_stop()
    except WatershedControlError as err:
        connection.send_error(msg["id"], "control_error", str(err))
        return
    coordinator.poke()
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


@require_editor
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
    cfg, ledger = await _plan_ctx(hass, coordinator)
    now = _now()
    eff, tier = rmod.effective_schedule(cfg, _program(coordinator), now.date())
    ce = _effect(coordinator)
    preview = planmod.build_preview(cmod.shape_plan(eff, ce), now, ledger)
    preview["tier"] = tier["name"] if tier else None
    preview["conditions"] = ce.to_dict()
    connection.send_result(msg["id"], preview)


def _week_payload(cfg: dict, ledger: dict, program: dict, now, ce=None) -> dict:
    if ce is not None:
        cfg = cmod.shape_plan(cfg, ce)
    eff_fn = lambda d: rmod.effective_schedule(cfg, program, d)[0]
    week = planmod.build_week(cfg, now, ledger, eff_fn)
    goals = {z.zone: z for z in planmod.zone_goals(cfg, ledger)}
    planned = {}
    for day in week:
        for r in day["runs"]:
            planned[r["zone"]] = planned.get(r["zone"], 0) + 1
    zones = [{"zone": zn, "name": g.name, "target": g.target_passes, "delivered": g.delivered,
              "planned": planned.get(zn, 0)} for zn, g in sorted(goals.items())]
    return {"days": week, "zones": zones}


@websocket_api.websocket_command({vol.Required("type"): WS_SCHEDULE_WEEK})
@websocket_api.async_response
async def _ws_schedule_week(hass: HomeAssistant, connection, msg) -> None:
    coordinator = _first_coordinator(hass)
    if coordinator is None:
        connection.send_error(msg["id"], "not_found", "No Irrigreen controller is set up.")
        return
    cfg, ledger = await _plan_ctx(hass, coordinator)
    payload = _week_payload(cfg, ledger, _program(coordinator), _now(), _effect(coordinator))
    payload["conditions"] = _effect(coordinator).to_dict()
    connection.send_result(msg["id"], payload)


@websocket_api.websocket_command({vol.Required("type"): WS_GET_RESTRICTIONS})
@websocket_api.async_response
async def _ws_get_restrictions(hass: HomeAssistant, connection, msg) -> None:
    coordinator = _first_coordinator(hass)
    if coordinator is None:
        connection.send_error(msg["id"], "not_found", "No Irrigreen controller is set up.")
        return
    prog = _program(coordinator)
    connection.send_result(msg["id"], {"program": prog, "templates": rmod.template_list(),
                                       "status": rmod.status(prog, _now())})


async def _store_program(hass, coordinator, program: dict) -> dict:
    clean = rmod.validate(program)
    await async_save_restrictions(hass, coordinator.controller_id, clean)
    coordinator.restrictions = clean
    return clean


@require_editor
@websocket_api.websocket_command({
    vol.Required("type"): WS_SAVE_RESTRICTIONS,
    vol.Optional("program"): dict,
    vol.Optional("template"): str,
})
@websocket_api.async_response
async def _ws_save_restrictions(hass: HomeAssistant, connection, msg) -> None:
    """Save the whole program, or (with `template`) replace the tiers with a template's."""
    coordinator = _first_coordinator(hass)
    if coordinator is None:
        connection.send_error(msg["id"], "not_found", "No Irrigreen controller is set up.")
        return
    prog = msg.get("program") or _program(coordinator)
    if msg.get("template"):
        try:
            prog = rmod.from_template(prog, msg["template"])
        except KeyError:
            connection.send_error(msg["id"], "not_found", "Unknown template.")
            return
    clean = await _store_program(hass, coordinator, prog)
    connection.send_result(msg["id"], {"program": clean, "status": rmod.status(clean, _now())})


@require_editor
@websocket_api.websocket_command({
    vol.Required("type"): WS_SET_TIER,
    vol.Optional("tier"): vol.Any(None, str),
})
@websocket_api.async_response
async def _ws_set_tier(hass: HomeAssistant, connection, msg) -> None:
    """Tap a tier: make it the active one (None = no restrictions)."""
    coordinator = _first_coordinator(hass)
    if coordinator is None:
        connection.send_error(msg["id"], "not_found", "No Irrigreen controller is set up.")
        return
    prog = dict(_program(coordinator))
    tid = msg.get("tier")
    if tid is not None and not any(t["id"] == tid for t in prog["tiers"]):
        connection.send_error(msg["id"], "not_found", "No such tier.")
        return
    prog["active"] = tid
    clean = await _store_program(hass, coordinator, prog)
    connection.send_result(msg["id"], {"program": clean, "status": rmod.status(clean, _now())})


@websocket_api.websocket_command({
    vol.Required("type"): WS_RESTRICTIONS_PREVIEW,
    vol.Optional("tier"): vol.Any(None, str),
    vol.Optional("program"): dict,
})
@websocket_api.async_response
async def _ws_restrictions_preview(hass: HomeAssistant, connection, msg) -> None:
    """This week's plan as it would look under a tier (without making it active)."""
    coordinator = _first_coordinator(hass)
    if coordinator is None:
        connection.send_error(msg["id"], "not_found", "No Irrigreen controller is set up.")
        return
    prog = rmod.validate(msg["program"]) if msg.get("program") else dict(_program(coordinator))
    prog["active"] = msg.get("tier")
    cfg, ledger = await _plan_ctx(hass, coordinator)
    now = _now()
    payload = _week_payload(cfg, ledger, prog, now)
    payload["in_season"] = rmod.in_season(prog, now.date())
    connection.send_result(msg["id"], payload)


@require_editor
@websocket_api.websocket_command({
    vol.Required("type"): WS_SET_ZONE_PREF,
    vol.Required("zone"): vol.All(int, vol.Range(min=1, max=64)),
    vol.Optional("double_coverage"): bool,
    vol.Optional("seed_until"): vol.All(int, vol.Range(min=0)),
    vol.Optional("flow_restrictor"): bool,
})
@websocket_api.async_response
async def _ws_set_zone_pref(hass: HomeAssistant, connection, msg) -> None:
    """Change a zone's Double coverage / Seeding on the controller.

    Gated like watering (off / dry run / live). A live write needs the master
    backup to exist first, so the original settings are always recoverable.
    """
    coordinator = _first_coordinator(hass)
    if coordinator is None or coordinator.data is None:
        connection.send_error(msg["id"], "not_found", "No Irrigreen controller is set up.")
        return
    control = getattr(coordinator, "control", None)
    if control is None or not control.enabled:
        connection.send_error(msg["id"], "control_disabled",
                              "Changing zone settings needs watering control on in the integration's options.")
        return
    pref = coordinator.data.zone_prefs.get(msg["zone"])
    if pref is None:
        connection.send_error(msg["id"], "not_ready", "This zone's settings haven't been read yet; try again shortly.")
        return
    if not control.dry_run and await async_load_master(hass, coordinator.controller_id) is None:
        connection.send_error(msg["id"], "no_backup",
                              "The master backup hasn't been taken yet, so Watershed won't change controller settings.")
        return
    double = msg.get("double_coverage", pref.double_coverage)
    seed = msg.get("seed_until", pref.seed_until)
    flow = msg.get("flow_restrictor")
    if flow is not None and ("double_coverage" in msg or "seed_until" in msg):
        connection.send_error(msg["id"], "invalid", "Change the flow restrictor on its own.")
        return
    now = dt_util.now().timestamp()
    if flow is None and seed and not (now < seed <= now + 366 * 86400):
        connection.send_error(msg["id"], "invalid", "Seeding must end in the future, within a year.")
        return
    try:
        if flow is not None:      # the app's own flow-restrictor write (separate body)
            result = await control.async_set_flow_restrictor(msg["zone"], flow)
        else:
            result = await control.async_set_zone_pref(msg["zone"], double, seed)
    except WatershedControlError as err:
        connection.send_error(msg["id"], "control_error", str(err))
        return
    if result.accepted:
        coordinator.api.invalidate_zone_prefs()
        await coordinator.async_request_refresh()
    connection.send_result(msg["id"], {"zone": msg["zone"], "sent": result.sent, "accepted": result.accepted,
                                       "dry_run": result.detail == "dry-run", "detail": result.detail,
                                       "double_coverage": double, "seed_until": seed, "flow_restrictor": flow})


# --------------------------------------------------------------------------- #
# Conditions
# --------------------------------------------------------------------------- #
def _conds(hass, connection, msg):
    coordinator = _first_coordinator(hass)
    if coordinator is None or getattr(coordinator, "conditions", None) is None:
        connection.send_error(msg["id"], "not_found", "No Irrigreen controller is set up.")
        return None, None
    return coordinator, coordinator.conditions


async def _conditions_payload(coordinator) -> dict:
    conds = coordinator.conditions
    await conds.async_update(_now())
    readings = {k: {kk: vv for kk, vv in v.items() if kk in ("value", "available", "unit", "note")}
                for k, v in conds.readings.items()}
    return {"rules": conds.rules, "effect": conds.effect.to_dict(), "readings": readings,
            "packs": cmod.pack_list(), "soils": cmod.FIELD_CAPACITY,
            "metrics": list(cmod.WEATHER_METRICS)}


async def _store_rules(hass, coordinator, rules) -> dict:
    clean = cmod.validate(rules)
    await async_save_conditions(hass, coordinator.controller_id, clean)
    coordinator.conditions.set_rules(clean)
    return await _conditions_payload(coordinator)


@websocket_api.websocket_command({vol.Required("type"): WS_GET_CONDITIONS})
@websocket_api.async_response
async def _ws_get_conditions(hass: HomeAssistant, connection, msg) -> None:
    coordinator, conds = _conds(hass, connection, msg)
    if conds is not None:
        connection.send_result(msg["id"], await _conditions_payload(coordinator))


@require_editor
@websocket_api.websocket_command({vol.Required("type"): WS_SAVE_CONDITIONS, vol.Required("rules"): list})
@websocket_api.async_response
async def _ws_save_conditions(hass: HomeAssistant, connection, msg) -> None:
    coordinator, conds = _conds(hass, connection, msg)
    if conds is not None:
        connection.send_result(msg["id"], await _store_rules(hass, coordinator, msg["rules"]))


@require_editor
@websocket_api.websocket_command({
    vol.Required("type"): WS_LOAD_PACK, vol.Required("pack"): str,
    vol.Optional("mapping", default={}): dict, vol.Optional("options", default={}): dict,
})
@websocket_api.async_response
async def _ws_load_pack(hass: HomeAssistant, connection, msg) -> None:
    coordinator, conds = _conds(hass, connection, msg)
    if conds is None:
        return
    try:
        new = cmod.from_pack(msg["pack"], msg["mapping"], conds.rules, msg["options"])
    except KeyError:
        connection.send_error(msg["id"], "unknown_pack", "No such starter pack.")
        return
    if not new:
        connection.send_error(msg["id"], "nothing_mapped", "Pick at least one entity for the pack.")
        return
    payload = await _store_rules(hass, coordinator, conds.rules + new)
    payload["added"] = [r["id"] for r in new]
    connection.send_result(msg["id"], payload)


@websocket_api.websocket_command({vol.Required("type"): WS_EXPORT_CONDITIONS,
                                  vol.Optional("ids"): [str]})
@websocket_api.async_response
async def _ws_export_conditions(hass: HomeAssistant, connection, msg) -> None:
    coordinator, conds = _conds(hass, connection, msg)
    if conds is None:
        return
    rules = [r for r in conds.rules if not msg.get("ids") or r["id"] in msg["ids"]]
    connection.send_result(msg["id"], cmod.export(rules))


@require_editor
@websocket_api.websocket_command({
    vol.Required("type"): WS_IMPORT_CONDITIONS, vol.Required("doc"): vol.Any(dict, str),
    vol.Optional("mapping"): dict, vol.Optional("replace", default=False): bool,
})
@websocket_api.async_response
async def _ws_import_conditions(hass: HomeAssistant, connection, msg) -> None:
    """Without `mapping`: returns the roles the file needs. With it: imports."""
    coordinator, conds = _conds(hass, connection, msg)
    if conds is None:
        return
    import json as _json
    try:
        doc = _json.loads(msg["doc"]) if isinstance(msg["doc"], str) else msg["doc"]
        if not isinstance(doc, dict) or doc.get("watershed") != "conditions":
            raise ValueError("not a Watershed conditions file")
        if msg.get("mapping") is None:
            connection.send_result(msg["id"], {"roles": cmod.roles_in(doc),
                                               "rules": [{"name": r.get("name"), "kind": r.get("kind")} for r in doc.get("rules", []) if isinstance(r, dict)]})
            return
        rules = cmod.import_doc(doc, msg["mapping"], conds.rules, msg["replace"])
    except (ValueError, TypeError) as err:
        connection.send_error(msg["id"], "bad_file", str(err))
        return
    connection.send_result(msg["id"], await _store_rules(hass, coordinator, rules))


@websocket_api.websocket_command({vol.Required("type"): WS_CHECK_RULE, vol.Required("rule"): dict})
@websocket_api.async_response
async def _ws_check_rule(hass: HomeAssistant, connection, msg) -> None:
    """Live preview for the rule editor: what this draft rule reads and does right now."""
    coordinator, conds = _conds(hass, connection, msg)
    if conds is None:
        return
    res = await conds.async_check(msg["rule"], _now())
    rd = res["reading"]
    connection.send_result(msg["id"], {"reading": {k: v for k, v in rd.items() if k in ("value", "available", "unit", "note")},
                                       "live": res["live"]})


# --------------------------------------------------------------------------- #
# Locating heads: tape measure, or any RTK device (locate.py, tracker.py)
# --------------------------------------------------------------------------- #
@websocket_api.websocket_command({
    vol.Required("type"): WS_LOCATE_TAPE, vol.Required("refs"): list, vol.Optional("ties", default=[]): list,
    vol.Required("head"): dict, vol.Required("distances"): dict,
})
@websocket_api.async_response
async def _ws_locate_tape(hass: HomeAssistant, connection, msg) -> None:
    """Where a head is from tape distances. Read-only: the panel decides whether to move it."""
    try:
        res = lmod.tape_locate(msg["refs"], msg["ties"], msg["head"], msg["distances"])
    except (KeyError, TypeError, ValueError) as err:
        connection.send_error(msg["id"], "bad_input", str(err))
        return
    connection.send_result(msg["id"], res)


def _recorder(hass) -> TrackRecorder:
    data = hass.data.setdefault(DOMAIN, {})
    if "_track" not in data:
        data["_track"] = TrackRecorder(hass)
    return data["_track"]


@require_editor
@websocket_api.websocket_command({
    vol.Required("type"): WS_TRACK, vol.Required("action"): vol.In(["start", "stop", "status", "clear"]),
    vol.Optional("entity"): str, vol.Optional("fix_entity"): vol.Any(None, str),
    vol.Optional("points", default=False): bool,
})
@websocket_api.async_response
async def _ws_track(hass: HomeAssistant, connection, msg) -> None:
    """Record a position entity's track in Home Assistant (keeps going while you drive)."""
    rec = _recorder(hass)
    if msg["action"] == "start":
        ent = msg.get("entity") or ""
        st = hass.states.get(ent)
        if st is None or not isinstance(st.attributes.get("latitude"), (int, float)):
            connection.send_error(msg["id"], "no_position", "That entity doesn't report a latitude and longitude.")
            return
        rec.start(ent, msg.get("fix_entity"))
    elif msg["action"] == "stop":
        rec.stop()
    elif msg["action"] == "clear":
        rec.stop()
        rec.points = []
    connection.send_result(msg["id"], rec.status(with_points=msg["points"]))


@websocket_api.websocket_command({
    vol.Required("type"): WS_LOCATE_TRACK, vol.Required("guess"): dict,
    vol.Optional("max_acc", default=0.15): vol.Coerce(float), vol.Optional("keep"): [str],
    vol.Optional("offset_m"): vol.Any(None, vol.Coerce(float)),
})
@websocket_api.async_response
async def _ws_locate_track(hass: HomeAssistant, connection, msg) -> None:
    """The head from the recorded track (X-marks). Read-only."""
    rec = _recorder(hass)
    keep = set(msg["keep"]) if msg.get("keep") else None
    res = lmod.xmarks(rec.points, msg["guess"], max_acc=msg["max_acc"], keep=keep, offset_m=msg.get("offset_m"))
    res["status"] = rec.status()
    connection.send_result(msg["id"], res)


_DOMAINS = {
    "tracker": (),   # any domain, as long as it reports a position (see below)
    "mower": ("lawn_mower", "vacuum", "sensor", "binary_sensor", "input_select", "input_boolean", "switch", "device_tracker"),
    "weather": ("weather", "sensor"),
    "sensor": ("sensor", "binary_sensor", "input_boolean", "input_number", "input_select", "switch", "person",
               "device_tracker", "lawn_mower", "climate", "cover", "lock"),
}


@websocket_api.websocket_command({
    vol.Required("type"): WS_FIND_ENTITIES, vol.Optional("kind", default="sensor"): vol.In(list(_DOMAINS)),
    vol.Optional("query", default=""): str, vol.Optional("entity"): str,
})
@websocket_api.async_response
async def _ws_find_entities(hass: HomeAssistant, connection, msg) -> None:
    """Entities to pick for a rule, with what kind of test fits each (number vs state)."""
    def info(st) -> dict:
        try:
            float(st.state); numeric = True
        except (TypeError, ValueError):
            numeric = False
        a = st.attributes
        states = a.get("options") or (["on", "off"] if st.domain in ("binary_sensor", "input_boolean", "switch") else None)
        if st.domain == "lawn_mower":
            states = ["mowing", "docked", "paused", "returning", "error"]
        return {"entity_id": st.entity_id, "name": a.get("friendly_name") or st.entity_id, "state": st.state,
                "unit": a.get("unit_of_measurement"), "device_class": a.get("device_class"),
                "numeric": numeric and st.domain not in ("binary_sensor",), "states": states,
                "domain": st.domain}
    if msg.get("entity"):
        st = hass.states.get(msg["entity"])
        connection.send_result(msg["id"], {"entities": [info(st)] if st else []})
        return
    q = msg["query"].lower().strip()
    doms = _DOMAINS[msg["kind"]]
    out = []
    for st in hass.states.async_all():
        if (doms and st.domain not in doms) or st.entity_id.startswith(DOMAIN):
            continue
        if msg["kind"] == "tracker" and not isinstance(st.attributes.get("latitude"), (int, float)):
            continue
        name = str(st.attributes.get("friendly_name") or "")
        if q and q not in st.entity_id.lower() and q not in name.lower():
            continue
        out.append(info(st))
    out.sort(key=lambda e: ((e["domain"] != doms[0]) if doms else (e["domain"] != "device_tracker"), e["name"].lower()))
    connection.send_result(msg["id"], {"entities": out[:60]})


def async_register_ws(hass: HomeAssistant) -> None:
    websocket_api.async_register_command(hass, _ws_get_data)
    websocket_api.async_register_command(hass, _ws_refresh)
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
    websocket_api.async_register_command(hass, _ws_schedule_week)
    websocket_api.async_register_command(hass, _ws_get_restrictions)
    websocket_api.async_register_command(hass, _ws_save_restrictions)
    websocket_api.async_register_command(hass, _ws_set_tier)
    websocket_api.async_register_command(hass, _ws_restrictions_preview)
    websocket_api.async_register_command(hass, _ws_check_manual)
    websocket_api.async_register_command(hass, _ws_set_zone_pref)
    for cmd in (_ws_get_conditions, _ws_save_conditions, _ws_load_pack, _ws_export_conditions,
                _ws_import_conditions, _ws_check_rule, _ws_find_entities,
                _ws_locate_tape, _ws_track, _ws_locate_track):
        websocket_api.async_register_command(hass, cmd)
