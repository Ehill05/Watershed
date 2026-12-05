"""The Watershed integration - read-only for now."""

from __future__ import annotations

from homeassistant.config_entries import ConfigEntry
from homeassistant.const import Platform
from homeassistant.core import HomeAssistant

from .backup import MasterBackup
from .const import DOMAIN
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


async def async_unload_entry(hass: HomeAssistant, entry: WatershedConfigEntry) -> bool:
    unloaded = await hass.config_entries.async_unload_platforms(entry, PLATFORMS)
    # Remove the sidebar panel when the last controller goes away.
    remaining = [e for e in hass.config_entries.async_entries(DOMAIN) if e.entry_id != entry.entry_id]
    if not remaining:
        async_remove_panel(hass)
    return unloaded
