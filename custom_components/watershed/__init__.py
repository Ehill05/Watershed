"""The Watershed integration - read-only for now."""

from __future__ import annotations

from homeassistant.config_entries import ConfigEntry
from homeassistant.const import Platform
from homeassistant.core import HomeAssistant

from homeassistant.helpers.aiohttp_client import async_get_clientsession

from .backup import MasterBackup
from .const import (
    CONF_CONTROL_DRY_RUN, CONF_ENABLE_CONTROL, DEFAULT_CONTROL_DRY_RUN,
    DEFAULT_ENABLE_CONTROL, DOMAIN,
)
from .control import WatershedControl
from .coordinator import WatershedCoordinator
from .panel import async_register_panel, async_remove_panel
from .runlog import RunLog
from .websocket import async_register_ws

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
