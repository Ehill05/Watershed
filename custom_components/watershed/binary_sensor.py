"""Read-only binary sensors: system running, controller idle, per-zone running."""

from __future__ import annotations

from homeassistant.components.binary_sensor import BinarySensorEntity, BinarySensorDeviceClass
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity_platform import AddEntitiesCallback

from . import WatershedConfigEntry
from .coordinator import WatershedCoordinator
from .entity import WatershedEntity


async def async_setup_entry(
    hass: HomeAssistant, entry: WatershedConfigEntry, async_add_entities: AddEntitiesCallback
) -> None:
    coordinator = entry.runtime_data
    entities: list[BinarySensorEntity] = [WatershedSystemRunning(coordinator)]
    for zone in coordinator.data.zones:
        entities.append(WatershedZoneRunning(coordinator, zone.zone, zone.name))
    async_add_entities(entities)


class WatershedSystemRunning(WatershedEntity, BinarySensorEntity):
    _attr_translation_key = "system_running"
    _attr_device_class = BinarySensorDeviceClass.RUNNING

    def __init__(self, coordinator: WatershedCoordinator) -> None:
        super().__init__(coordinator)
        self._attr_unique_id = f"{coordinator.controller_id}_system_running"

    @property
    def is_on(self) -> bool:
        return self.coordinator.data.dashboard.is_running


class WatershedZoneRunning(WatershedEntity, BinarySensorEntity):
    _attr_device_class = BinarySensorDeviceClass.RUNNING

    def __init__(self, coordinator: WatershedCoordinator, zone: int, name: str) -> None:
        super().__init__(coordinator)
        self._zone = zone
        self._attr_unique_id = f"{coordinator.controller_id}_zone{zone}_running"
        self._attr_name = f"{name or f'Zone {zone}'} running"

    @property
    def is_on(self) -> bool:
        return self._zone in self.coordinator.data.dashboard.running_zones
