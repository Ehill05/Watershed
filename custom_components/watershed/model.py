"""Typed data model for the Irrigreen controller's local API.

Parsers are tolerant: unknown keys are ignored and missing ones get sensible
defaults, so firmware additions don't break parsing. Field names mirror the
controller's JSON where it helps, and are normalized where the raw names are terse.
Built from a real controller's responses (firmware 11.91).
"""

from __future__ import annotations

from dataclasses import dataclass, field


def _to_minutes(hhmm: str) -> int:
    """'02:17' -> 137. Returns 0 on anything unparseable."""
    try:
        h, m = str(hhmm).split(":")
        return int(h) * 60 + int(m)
    except (ValueError, AttributeError):
        return 0


# --- /system/info -----------------------------------------------------------
@dataclass
class SystemLimits:
    max_master_valves: int = 0
    max_flow_meters: int = 0
    max_rain_sensors: int = 0
    max_schedules: int = 0
    max_digital_zones: int = 0        # igsprinklers.per_setup
    max_revolutions: int = 0          # igsprinklers.revolutions
    max_points: int = 0               # igsprinklers.points
    max_valve_zones: int = 0          # valves.per_setup
    max_valve_runtime: int = 0        # valves.runtime

    @classmethod
    def from_api(cls, d: dict) -> "SystemLimits":
        ig = (d or {}).get("igsprinklers", {}) or {}
        v = (d or {}).get("valves", {}) or {}
        return cls(
            max_master_valves=(d or {}).get("mast_valv", 0),
            max_flow_meters=(d or {}).get("flow_met", 0),
            max_rain_sensors=(d or {}).get("rain_sens", 0),
            max_schedules=(d or {}).get("schedules", 0),
            max_digital_zones=ig.get("per_setup", 0),
            max_revolutions=ig.get("revolutions", 0),
            max_points=ig.get("points", 0),
            max_valve_zones=v.get("per_setup", 0),
            max_valve_runtime=v.get("runtime", 0),
        )


@dataclass
class ControllerInfo:
    number: str = ""
    timezone: str = ""
    battery: str = ""
    version: str = ""
    setups: int = 0
    manual_calibration: bool = False
    weather_adjust: float = 1.0
    eto_days: list[float] = field(default_factory=list)
    flow_meter_types: list[str] = field(default_factory=list)

    @classmethod
    def from_api(cls, d: dict) -> "ControllerInfo":
        d = d or {}
        def f(x, default=0.0):
            try:
                return float(x)
            except (TypeError, ValueError):
                return default
        return cls(
            number=str(d.get("number", "")),
            timezone=d.get("timezone", ""),
            battery=str(d.get("battery", "")),
            version=str(d.get("version", "")),
            setups=d.get("setups", 0),
            manual_calibration=bool(d.get("manual_calibration", False)),
            weather_adjust=f(d.get("weather_adjust", 1.0), 1.0),
            eto_days=[f(x) for x in d.get("eto_days", [])],
            flow_meter_types=list(d.get("flow_met_type", [])),
        )


@dataclass
class SystemInfo:
    controller: ControllerInfo
    limits: SystemLimits

    @classmethod
    def from_api(cls, d: dict) -> "SystemInfo":
        d = d or {}
        return cls(ControllerInfo.from_api(d.get("controller", {})),
                   SystemLimits.from_api(d.get("limits", {})))


# --- /system/zones_dashboard ------------------------------------------------
@dataclass
class Zone:
    zone: int
    name: str = ""
    water_adjust: float = 0.0
    status: str = "off"
    schedule_revs: list[int] = field(default_factory=list)  # revolutions per schedule slot (A..H)

    @property
    def is_running(self) -> bool:
        return self.status.lower() not in ("off", "", "idle")

    @property
    def total_scheduled_revs(self) -> int:
        return sum(self.schedule_revs)

    @classmethod
    def from_api(cls, d: dict) -> "Zone":
        return cls(
            zone=d.get("zone", 0),
            name=d.get("name", ""),
            water_adjust=float(d.get("water_adj", 0) or 0),
            status=d.get("status", "off"),
            schedule_revs=list(d.get("schedule_revs", [])),
        )


@dataclass
class ZonesDashboard:
    auto_water: bool = False
    water_adjust: float = 0.0
    zones: list[Zone] = field(default_factory=list)

    @classmethod
    def from_api(cls, d: dict) -> "ZonesDashboard":
        d = d or {}
        return cls(
            auto_water=bool(d.get("system_auto_water", 0)),
            water_adjust=float(d.get("system_water_adj", 0) or 0),
            zones=[Zone.from_api(z) for z in d.get("enabled_zones", [])],
        )


# --- /system/schedules ------------------------------------------------------
@dataclass
class Schedule:
    name: str
    type: str = ""              # odd_even | interval | ...
    cycle: list[int] = field(default_factory=list)
    start_time: str = ""        # "HH:MM"
    duration: str = ""          # "HH:MM"
    enabled: bool = False
    watering: bool = False
    interval: int = 0
    deleted: bool = False

    @property
    def start_minutes(self) -> int:
        return _to_minutes(self.start_time)

    @property
    def duration_minutes(self) -> int:
        return _to_minutes(self.duration)

    @property
    def active(self) -> bool:
        return not self.deleted

    @classmethod
    def from_api(cls, d: dict) -> "Schedule":
        return cls(
            name=d.get("name", ""),
            type=d.get("type", ""),
            cycle=list(d.get("cycle", [])),
            start_time=d.get("start_time", ""),
            duration=d.get("duration", ""),
            enabled=bool(d.get("enabled", False)),
            watering=bool(d.get("watering", False)),
            interval=d.get("interval", 0),
            deleted=bool(d.get("deleted", False)),
        )


@dataclass
class Schedules:
    schedules: list[Schedule] = field(default_factory=list)

    @property
    def active(self) -> list[Schedule]:
        return [s for s in self.schedules if s.active]

    @classmethod
    def from_api(cls, d: dict) -> "Schedules":
        return cls([Schedule.from_api(s) for s in (d or {}).get("schedules", [])])


# --- /device_status ---------------------------------------------------------
@dataclass
class Worker:
    cmd: str = "none"
    data: object = None
    desc: str | None = None

    @property
    def busy(self) -> bool:
        return self.cmd not in ("none", "", None)


@dataclass
class DeviceStatus:
    version: int = 0
    workers: list[Worker] = field(default_factory=list)
    master_valves: list[dict] = field(default_factory=list)
    sensors: list[dict] = field(default_factory=list)

    @property
    def idle(self) -> bool:
        return not any(w.busy for w in self.workers)

    @classmethod
    def from_api(cls, d: dict) -> "DeviceStatus":
        d = d or {}
        return cls(
            version=d.get("v", 0),
            workers=[Worker(cmd=w.get("cmd", "none"), data=w.get("cmdData"), desc=w.get("desc"))
                     for w in d.get("workers", [])],
            master_valves=list(d.get("masterValves", [])),
            sensors=list(d.get("sensors", [])),
        )


# --- /system/dashboard ------------------------------------------------------
@dataclass
class Dashboard:
    controller_id: str = ""
    version: str = ""
    enabled_zones: list[int] = field(default_factory=list)
    running_zones: list[int] = field(default_factory=list)
    running_schedules: list = field(default_factory=list)
    error_count: int = 0
    last_run: dict = field(default_factory=dict)
    watering_history_days: list = field(default_factory=list)
    watering_history_weeks: list = field(default_factory=list)

    @property
    def is_running(self) -> bool:
        return bool(self.running_zones or self.running_schedules)

    @classmethod
    def from_api(cls, d: dict) -> "Dashboard":
        d = d or {}
        return cls(
            controller_id=str(d.get("id", "")),
            version=str(d.get("version", "")),
            enabled_zones=list(d.get("enabled_zones", [])),
            running_zones=list(d.get("running_zones", [])),
            running_schedules=list(d.get("running_schedules", [])),
            error_count=d.get("error_count", 0),
            last_run=d.get("last_run", {}) or {},
            watering_history_days=list(d.get("watering_history_days", [])),
            watering_history_weeks=list(d.get("watering_history_weeks", [])),
        )


# --- /system_pref -----------------------------------------------------------
@dataclass
class SystemPref:
    auto_water_enabled: bool = False
    manual_cal: bool = False
    sensors: list[dict] = field(default_factory=list)      # per input: {} = unused, {"type": "rain"} ...
    master_valve_setup: list[int] = field(default_factory=list)  # per setup: 0 = no master valve

    @classmethod
    def from_api(cls, d: dict) -> "SystemPref":
        d = d or {}
        mv = d.get("mvSetupEnable", [])
        return cls(
            auto_water_enabled=bool(d.get("awEnabled", False)),
            manual_cal=bool(d.get("useManualCal", False)),
            sensors=[x if isinstance(x, dict) else {} for x in d.get("sensors", [])],
            master_valve_setup=[int(x) if isinstance(x, (int, float)) else 0 for x in mv] if isinstance(mv, list) else [],
        )


@dataclass
class ZonePref:
    """Per-zone settings from /sprinkler_pref/<zone>.

    Only the setting fields are kept. The record also carries a hardware
    descriptor (radio type and device id), motor calibration constants and a
    debug list; those are deliberately dropped here so they never reach HA
    state, the panel, logs or diagnostics.
    """
    zone: int
    name: str = ""
    start_angle_deg: float | None = None   # startAngle as a fraction of one revolution
    shape: int | None = None               # controller's shape/profile selector (meaning TBD)
    double_coverage: bool = False
    seed_until: int = 0                    # 0 = not seeding; otherwise an end time (epoch, TBC)
    xp_enabled: bool = False
    has_flow_restrictor: bool = False
    water_adjust: float | None = None
    plant: str = ""
    soil: str = ""
    sun: str = ""

    @classmethod
    def from_api(cls, zone: int, d: dict) -> "ZonePref":
        sa = d.get("startAngle") or {}
        try:
            angle = round(360.0 * float(sa["num"]) / float(sa["den"]), 1) if sa.get("den") else None
        except (KeyError, TypeError, ValueError, ZeroDivisionError):
            angle = None
        aw = d.get("aw") or {}
        zt = aw.get("zoneTypes") or {}
        wa = aw.get("waterAdj")
        return cls(
            zone=zone,
            name=str(d.get("userProvidedName") or ""),
            start_angle_deg=angle,
            shape=d.get("shape") if isinstance(d.get("shape"), int) else None,
            double_coverage=bool(d.get("doubleCoverage", False)),
            seed_until=int(d.get("seedUntil") or 0),
            xp_enabled=bool(d.get("xpEnabled", False)),
            has_flow_restrictor=bool(d.get("hasFlowRestrictor", False)),
            water_adjust=float(wa) if isinstance(wa, (int, float)) else None,
            plant=str(zt.get("plant") or ""),
            soil=str(zt.get("soil") or ""),
            sun=str(zt.get("sun") or ""),
        )


UM_PER_FT = 304800  # shape distances are micrometres


@dataclass
class ZoneShape:
    """A zone's stored outline from /shape/<zone>, in head-relative polar form.

    Each point is (angle_deg, dist_ft): angle is the controller's own angle
    (0 = the head's mechanical zero; raw units are 1/ang_den of a turn), dist is
    the throw distance. The shape's UUID is deliberately dropped.
    """
    zone: int
    ang_den: int = 437
    points: list[dict] = field(default_factory=list)   # [{"angle_deg": float, "dist_ft": float}]

    @classmethod
    def from_api(cls, zone: int, d: dict) -> "ZoneShape":
        den = d.get("angDen")
        den = den if isinstance(den, int) and den > 0 else 437
        pts = []
        for p in d.get("points") or []:
            if not isinstance(p, dict):
                continue
            a, r = p.get("ang"), p.get("dist")
            if isinstance(a, int) and isinstance(r, int) and 0 <= a < den and 0 <= r <= 50 * UM_PER_FT:
                pts.append({"angle_deg": round(360.0 * a / den, 2), "dist_ft": round(r / UM_PER_FT, 3)})
        return cls(zone=zone, ang_den=den, points=pts)
