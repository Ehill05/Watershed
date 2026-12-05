"""Read-only sensors for the Irrigreen controller."""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass

from homeassistant.components.sensor import SensorDeviceClass, SensorEntity, SensorEntityDescription
from homeassistant.const import EntityCategory, UnitOfVolume
from homeassistant.util import dt as dt_util
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity_platform import AddEntitiesCallback

from . import WatershedConfigEntry
from .api import WatershedData
from .coordinator import WatershedCoordinator
from .entity import WatershedEntity


@dataclass(frozen=True, kw_only=True)
class WatershedSensorDescription(SensorEntityDescription):
    value_fn: Callable[[WatershedData], object]


def _active_schedule_count(data: WatershedData) -> int:
    return len(data.schedules)


def _running_zone_count(data: WatershedData) -> int:
    return len(data.dashboard.running_zones)


def _last_run_time(data: WatershedData):
    ts = (data.dashboard.last_run or {}).get("time_stamp")
    return dt_util.parse_datetime(ts) if isinstance(ts, str) else None


def _last_run_gallons(data: WatershedData):
    actual = (data.dashboard.last_run or {}).get("actual") or {}
    g = actual.get("gallons")
    return g if isinstance(g, (int, float)) else None


SENSORS: tuple[WatershedSensorDescription, ...] = (
    WatershedSensorDescription(
        key="firmware",
        translation_key="firmware",
        entity_category=EntityCategory.DIAGNOSTIC,
        value_fn=lambda d: d.system_info.controller.version,
    ),
    WatershedSensorDescription(
        key="enabled_zones",
        translation_key="enabled_zones",
        native_unit_of_measurement="zones",
        value_fn=lambda d: len(d.dashboard.enabled_zones),
    ),
    WatershedSensorDescription(
        key="running_zones",
        translation_key="running_zones",
        native_unit_of_measurement="zones",
        value_fn=_running_zone_count,
    ),
    WatershedSensorDescription(
        key="active_schedules",
        translation_key="active_schedules",
        value_fn=_active_schedule_count,
    ),
    WatershedSensorDescription(
        key="error_count",
        translation_key="error_count",
        entity_category=EntityCategory.DIAGNOSTIC,
        value_fn=lambda d: d.dashboard.error_count,
    ),
    WatershedSensorDescription(
        key="last_run",
        translation_key="last_run",
        device_class=SensorDeviceClass.TIMESTAMP,
        value_fn=_last_run_time,
    ),
    WatershedSensorDescription(
        key="last_run_water",
        translation_key="last_run_water",
        device_class=SensorDeviceClass.WATER,
        native_unit_of_measurement=UnitOfVolume.GALLONS,
        value_fn=_last_run_gallons,
    ),
    WatershedSensorDescription(
        key="weather_adjust",
        translation_key="weather_adjust",
        entity_category=EntityCategory.DIAGNOSTIC,
        value_fn=lambda d: d.system_info.controller.weather_adjust,
    ),
)


async def async_setup_entry(
    hass: HomeAssistant, entry: WatershedConfigEntry, async_add_entities: AddEntitiesCallback
) -> None:
    coordinator = entry.runtime_data
    entities: list[SensorEntity] = [WatershedSensor(coordinator, d) for d in SENSORS]
    # one water-adjust sensor per zone
    for zone in coordinator.data.zones:
        entities.append(WatershedZoneWaterAdjust(coordinator, zone.zone, zone.name))
    async_add_entities(entities)


class WatershedSensor(WatershedEntity, SensorEntity):
    entity_description: WatershedSensorDescription

    def __init__(self, coordinator: WatershedCoordinator, description: WatershedSensorDescription) -> None:
        super().__init__(coordinator)
        self.entity_description = description
        self._attr_unique_id = f"{coordinator.controller_id}_{description.key}"

    @property
    def native_value(self):
        return self.entity_description.value_fn(self.coordinator.data)


class WatershedZoneWaterAdjust(WatershedEntity, SensorEntity):
    _attr_entity_category = EntityCategory.DIAGNOSTIC
    _attr_native_unit_of_measurement = "x"

    def __init__(self, coordinator: WatershedCoordinator, zone: int, name: str) -> None:
        super().__init__(coordinator)
        self._zone = zone
        self._attr_unique_id = f"{coordinator.controller_id}_zone{zone}_water_adjust"
        self._attr_name = f"{name or f'Zone {zone}'} water adjust"

    @property
    def native_value(self):
        for z in self.coordinator.data.zones:
            if z.zone == self._zone:
                return z.water_adjust
        return None
