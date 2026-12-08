"""The Watershed integration - read-only for now."""

from __future__ import annotations

import logging
from datetime import timedelta

from homeassistant.config_entries import ConfigEntry
from homeassistant.const import Platform
from homeassistant.core import HomeAssistant

from homeassistant.helpers.aiohttp_client import async_get_clientsession
from homeassistant.helpers.event import async_track_time_interval
from homeassistant.util import dt as dt_util

from .backup import MasterBackup
from .const import (
    CONF_CONTROL_DRY_RUN, CONF_ENABLE_CONTROL, DEFAULT_CONTROL_DRY_RUN,
    DEFAULT_ENABLE_CONTROL, DOMAIN,
)
from . import plan as planmod
from . import conditions as cmod
from . import restrictions as rmod
from .conditions_ha import ConditionsManager
from .control import WatershedControl
from .coordinator import WatershedCoordinator
from .executor import WateringExecutor
from .panel import async_register_panel, async_remove_panel
from .runlog import RunLog
from .runner import WateringRunner
from .storage import (
    async_load_conditions, async_load_ledger, async_load_restrictions, async_load_schedule,
    async_save_ledger,
)
from .websocket import async_register_ws

# How often the runner checks whether a zone is due. One pass is minutes long, so
# minute granularity is plenty, and each tick is cheap (and a no-op when control is off).
RUNNER_INTERVAL = timedelta(seconds=60)

_LOGGER = logging.getLogger(__name__)

PLATFORMS: list[Platform] = [Platform.SENSOR, Platform.BINARY_SENSOR]

type WatershedConfigEntry = ConfigEntry[WatershedCoordinator]


async def async_setup_entry(hass: HomeAssistant, entry: WatershedConfigEntry) -> bool:
    coordinator = WatershedCoordinator(hass, entry)
    await coordinator.async_config_entry_first_refresh()
    entry.runtime_data = coordinator
    await hass.config_entries.async_forward_entry_setups(entry, PLATFORMS)

    # Watering control: always attached so the panel can report its state, but
    # inert unless opted in via options (and dry-run until that's cleared too).
    enabled = entry.options.get(CONF_ENABLE_CONTROL, DEFAULT_ENABLE_CONTROL)
    dry_run = entry.options.get(CONF_CONTROL_DRY_RUN, DEFAULT_CONTROL_DRY_RUN)
    coordinator.control = WatershedControl(
        coordinator.host, async_get_clientsession(hass),
        enabled=enabled, dry_run=dry_run,
    )
    # Reload when the options (the control gates) change.
    entry.async_on_unload(entry.add_update_listener(_async_reload_on_options))

    # Watering runner: drives the saved plan on a clock. Inert until control is
    # enabled; the tick is a cheap no-op otherwise.
    executor = WateringExecutor(coordinator.control)
    cfg_holder: dict = {"cfg": None}
    cid = coordinator.controller_id
    runner = WateringRunner(
        coordinator.control, executor,
        get_cfg=lambda: cfg_holder["cfg"],
        load_ledger=lambda: async_load_ledger(hass, cid),
        save_ledger=lambda ledger: async_save_ledger(hass, cid, ledger),
    )
    coordinator.runner = runner
    runner.on_change = coordinator.poke
    coordinator.restrictions = rmod.validate(await async_load_restrictions(hass, cid) or rmod.EMPTY_PROGRAM)

    # Conditions: HA entities (mower, weather, sensors) that hold, skip, stop or
    # change watering. Read every tick; stop_now rules also react to state changes.
    conds = ConditionsManager(hass, await async_load_conditions(hass, cid))
    coordinator.conditions = conds

    async def _condition_stop(reason: str, zones) -> None:
        cur = runner.current
        if not cur or (zones != "all" and cur["zone"] not in zones):
            return
        _LOGGER.info("condition %s: stopping zone %s", reason, cur["zone"])
        runner.request_stop()
        if coordinator.control.enabled:
            try:
                await coordinator.control.async_stop()
            except Exception as err:  # the runner's stop still ends the run
                _LOGGER.warning("condition stop: %s", err)
            coordinator.poke()

    conds.on_stop = _condition_stop
    conds.start()
    entry.async_on_unload(conds.stop)

    async def _runner_tick(_now) -> None:
        now = dt_util.now().replace(tzinfo=None)
        try:
            eff = await conds.async_update(now)
        except Exception as err:
            _LOGGER.warning("conditions: update failed: %s", err)
            eff = cmod.Effect()
        if eff.stop:
            for reason, zones in eff.stop:
                await _condition_stop(reason, zones)
        if not coordinator.control.enabled or runner.busy:
            return
        saved = await async_load_schedule(hass, cid)
        cfg = planmod.validate(saved) if saved else None
        if cfg:
            # The active restriction tier reshapes the days and hours the plan may use.
            cfg = rmod.effective_schedule(cfg, coordinator.restrictions, now.date())[0]
            # Rain credit from skip rules, once per rule per day.
            today = now.date().isoformat()
            if eff.credits:
                # Remembered in the ledger, so a restart doesn't count the same rain twice.
                ledger = runner._roll_period(cfg, now, await async_load_ledger(hass, cid))
                done = ledger.get("credited") if isinstance(ledger.get("credited"), dict) else {}
                rules_done = set(done.get("rules", [])) if done.get("day") == today else set()
                pending = [c for c in eff.credits if c["rule"] not in rules_done]
                for c in pending:
                    got = cmod.rain_credit(ledger, cfg, c, now)
                    rules_done.add(c["rule"])
                    _LOGGER.info("condition %s: counted %s", c["rule"], got or "nothing (no passes owed)")
                if pending:
                    ledger["credited"] = {"day": today, "rules": sorted(rules_done)}
                    await async_save_ledger(hass, cid, ledger)
            # Conditions scale the goals and keep held/skipped zones out of today.
            cfg = cmod.shape_plan(cfg, eff)
        cfg_holder["cfg"] = cfg
        if cfg_holder["cfg"]:
            # Naive local time: the plan/windows layer works in local wall-clock.
            # Background task: Home Assistant doesn't wait on it at startup or shutdown.
            entry.async_create_background_task(
                hass, runner.async_run_once(dt_util.now().replace(tzinfo=None)), "watershed_runner_tick")

    entry.async_on_unload(async_track_time_interval(hass, _runner_tick, RUNNER_INTERVAL))

    # One-time master backup of the controller's original zones and settings.
    coordinator.master_backup = MasterBackup(hass, coordinator)
    await coordinator.master_backup.async_start()

    # Watch the controller's own runs so the panel can estimate how far along a zone is.
    coordinator.run_log = RunLog(hass, coordinator)
    entry.async_on_unload(await coordinator.run_log.async_start())

    # Backend API + sidebar panel (registered once, shared across entries).
    async_register_ws(hass)
    await async_register_panel(hass)
    return True


async def _async_reload_on_options(hass: HomeAssistant, entry: WatershedConfigEntry) -> None:
    """Reload when the options (control gates) change.

    This listener also fires when the coordinator persists a rediscovered IP into
    entry.data; that isn't an options change, so skip the reload in that case to
    avoid tearing the entry down mid-poll.
    """
    coordinator = getattr(entry, "runtime_data", None)
    if coordinator is not None and getattr(coordinator, "_last_options", None) == dict(entry.options):
        return
    await hass.config_entries.async_reload(entry.entry_id)


async def async_unload_entry(hass: HomeAssistant, entry: WatershedConfigEntry) -> bool:
    unloaded = await hass.config_entries.async_unload_platforms(entry, PLATFORMS)
    # Remove the sidebar panel when the last controller goes away.
    remaining = [e for e in hass.config_entries.async_entries(DOMAIN) if e.entry_id != entry.entry_id]
    if not remaining:
        async_remove_panel(hass)
    return unloaded
