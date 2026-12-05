"""Shared entity base for Irrigreen entities."""

from __future__ import annotations

from homeassistant.helpers.device_registry import DeviceInfo
from homeassistant.helpers.update_coordinator import CoordinatorEntity

from .const import DOMAIN, MANUFACTURER
from .coordinator import WatershedCoordinator


class WatershedEntity(CoordinatorEntity[WatershedCoordinator]):
    """Common device info + availability for all Irrigreen entities."""

    _attr_has_entity_name = True

    def __init__(self, coordinator: WatershedCoordinator) -> None:
        super().__init__(coordinator)
        cid = coordinator.controller_id
        info = coordinator.data.system_info.controller if coordinator.data else None
        self._attr_device_info = DeviceInfo(
            identifiers={(DOMAIN, cid)},
            manufacturer=MANUFACTURER,
            name="Irrigreen Smart Controller",
            model="Smart Controller 2",
            sw_version=info.version if info else None,
            configuration_url=f"http://{coordinator.host}",
        )
