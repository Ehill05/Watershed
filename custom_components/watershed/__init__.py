"""The Watershed integration - read-only for now."""

from __future__ import annotations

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
from . import restrictions as rmod
from .control import WatershedControl
from .coordinator import WatershedCoordinator
from .executor import WateringExecutor
from .panel import async_register_panel, async_remove_panel
from .runlog import RunLog
from .runner import WateringRunner
from .storage import async_load_ledger, async_load_restrictions, async_load_schedule, async_save_ledger
from .websocket import async_register_ws

# How often the runner checks whether a zone is due. One pass is minutes long, so
# minute granularity is plenty, and each tick is cheap (and a no-op when control is off).
RUNNER_INTERVAL = timedelta(seconds=60)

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
    coordinator.restrictions = rmod.validate(await async_load_restrictions(hass, cid) or rmod.EMPTY_PROGRAM)

    async def _runner_tick(_now) -> None:
        if not coordinator.control.enabled or runner.busy:
            return
        saved = await async_load_schedule(hass, cid)
        cfg = planmod.validate(saved) if saved else None
        if cfg:
            # The active restriction tier reshapes the days and hours the plan may use.
            today = dt_util.now().replace(tzinfo=None).date()
            cfg = rmod.effective_schedule(cfg, coordinator.restrictions, today)[0]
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
