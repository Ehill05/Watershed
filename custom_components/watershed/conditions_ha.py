"""Home Assistant side of conditions: read entities and forecasts, keep the Effect fresh.

conditions.py is pure; this module turns each rule's entity into a reading in the
units the rules use (°F, inches, mph, %), fetches weather forecasts through Home
Assistant's own `weather.get_forecasts` service (so Watershed adds no cloud service
of its own), and reacts to state changes of entities that have a stop_now rule.
"""

from __future__ import annotations

import logging
import time
from datetime import datetime, timedelta

from homeassistant.core import Event, HomeAssistant, callback
from homeassistant.helpers.event import async_track_state_change_event
from homeassistant.util import dt as dt_util

from . import conditions as cmod

_LOGGER = logging.getLogger(__name__)
FORECAST_TTL = 30 * 60


def _f(v):
    try:
        return float(v)
    except (TypeError, ValueError):
        return None


def to_inches(v, unit: str | None):
    v = _f(v)
    if v is None:
        return None
    u = (unit or "in").lower()
    return v / 25.4 if u == "mm" else v / 2.54 if u == "cm" else v


def to_f(v, unit: str | None):
    v = _f(v)
    if v is None:
        return None
    return v * 9 / 5 + 32 if (unit or "").upper().endswith("C") else v


def to_mph(v, unit: str | None):
    v = _f(v)
    if v is None:
        return None
    u = (unit or "mph").lower().replace(" ", "")
    return {"km/h": v * 0.621371, "kmh": v * 0.621371, "m/s": v * 2.23694, "kn": v * 1.15078, "ft/s": v * 0.681818}.get(u, v)


class ConditionsManager:
    def __init__(self, hass: HomeAssistant, rules: list[dict]) -> None:
        self.hass = hass
        self.rules = cmod.validate(rules)
        self.effect = cmod.Effect()
        self.readings: dict[str, dict] = {}
        self.holds_until: dict[str, float] = {}
        self._forecasts: dict[str, tuple[float, list, list]] = {}
        self._unsub = None
        self.on_stop = None            # callback(reason, zones) set by __init__
        self._active: dict[str, bool] = {}

    # ---- rules -------------------------------------------------------------
    def set_rules(self, rules: list[dict]) -> None:
        self.rules = cmod.validate(rules)
        self._resubscribe()

    # ---- forecasts ---------------------------------------------------------
    async def _forecast(self, entity: str) -> tuple[list, list]:
        cached = self._forecasts.get(entity)
        if cached and time.monotonic() - cached[0] < FORECAST_TTL:
            return cached[1], cached[2]
        out = {}
        for kind in ("hourly", "daily"):
            try:
                resp = await self.hass.services.async_call(
                    "weather", "get_forecasts", {"entity_id": entity, "type": kind},
                    blocking=True, return_response=True)
                out[kind] = ((resp or {}).get(entity) or {}).get("forecast") or []
            except Exception as err:  # the weather integration may not support a type
                _LOGGER.debug("forecast %s for %s unavailable: %s", kind, entity, err)
                out[kind] = []
        self._forecasts[entity] = (time.monotonic(), out["hourly"], out["daily"])
        return out["hourly"], out["daily"]

    @staticmethod
    def _within(items: list, now: datetime, hours: int) -> list:
        end = now + timedelta(hours=hours)
        sel = []
        for it in items:
            t = dt_util.parse_datetime(str(it.get("datetime", "")))
            if t is None:
                continue
            t = dt_util.as_local(t).replace(tzinfo=None)
            if now - timedelta(hours=1) <= t < end:
                sel.append(it)
        return sel

    async def _reading(self, r: dict, now: datetime) -> dict:
        unavailable = {"value": None, "available": False}
        ent = r.get("entity")
        if not ent:
            return unavailable
        st = self.hass.states.get(ent)
        if st is None or st.state in ("unavailable", "unknown"):
            return unavailable
        attrs = st.attributes
        m = r.get("metric")
        if r["kind"] != "weather" or m is None:
            raw = attrs.get(r["attribute"]) if r.get("attribute") else st.state
            num = _f(raw)
            return {"value": num if num is not None else raw, "available": raw is not None,
                    "unit": attrs.get("unit_of_measurement")}
        is_weather = ent.startswith("weather.")
        if m == "condition":
            return {"value": st.state, "available": True}
        if m == "temperature":
            v = to_f(attrs.get("temperature"), attrs.get("temperature_unit")) if is_weather else to_f(st.state, attrs.get("unit_of_measurement"))
            return {"value": v, "available": v is not None, "unit": "°F"}
        if m == "wind":
            v = to_mph(attrs.get("wind_speed"), attrs.get("wind_speed_unit")) if is_weather else to_mph(st.state, attrs.get("unit_of_measurement"))
            return {"value": v, "available": v is not None, "unit": "mph"}
        if m == "rain_fell":
            if is_weather:      # a forecast entity doesn't report rain that fell
                return unavailable
            v = to_inches(st.state, attrs.get("unit_of_measurement"))
            return {"value": v, "available": v is not None, "unit": "in"}
        if not is_weather:
            return unavailable
        hourly, daily = await self._forecast(ent)
        punit = attrs.get("precipitation_unit")
        if m in ("rain_forecast", "rain_chance"):
            items = self._within(hourly, now, r["window_h"]) or self._within(daily, now, max(24, r["window_h"]))[:max(1, r["window_h"] // 24)]
            if not items:
                return unavailable
            rain = sum(to_inches(i.get("precipitation") or 0, punit) or 0 for i in items)
            chance = max((_f(i.get("precipitation_probability")) or 0 for i in items), default=0)
            if m == "rain_chance":
                return {"value": chance, "available": True, "unit": "%"}
            if r.get("min_chance") is not None and chance < r["min_chance"]:
                return {"value": 0.0, "available": True, "unit": "in", "note": f"{rain:.2f} in at {chance:.0f}% (below {r['min_chance']}%)"}
            return {"value": round(rain, 2), "available": True, "unit": "in", "note": f"{chance:.0f}% chance"}
        if m == "forecast_high":
            today = [i for i in daily if (t := dt_util.parse_datetime(str(i.get("datetime", "")))) and dt_util.as_local(t).date() == now.date()]
            src = today or daily[:1]
            if src:
                v = to_f(src[0].get("temperature"), attrs.get("temperature_unit"))
            else:
                temps = [to_f(i.get("temperature"), attrs.get("temperature_unit")) for i in self._within(hourly, now, 24)]
                temps = [t for t in temps if t is not None]
                v = max(temps) if temps else None
            return {"value": v, "available": v is not None, "unit": "°F"}
        return unavailable

    # ---- evaluation --------------------------------------------------------
    async def async_update(self, now: datetime | None = None) -> cmod.Effect:
        now = now or dt_util.now().replace(tzinfo=None)
        readings = {}
        for r in self.rules:
            try:
                readings[r["id"]] = await self._reading(r, now)
            except Exception as err:
                _LOGGER.warning("condition %s: could not read %s: %s", r["name"], r.get("entity"), err)
                readings[r["id"]] = {"value": None, "available": False}
        self.readings = readings
        eff = cmod.evaluate(self.rules, readings, now, self.holds_until)
        ts = now.timestamp()
        for r in self.rules:
            if r["action"] == "stop_now" and eff.live.get(r["id"], {}).get("why") == "stopping":
                self.holds_until[r["id"]] = ts + r["hold_minutes"] * 60
        for rid, live in eff.live.items():
            was = self._active.get(rid, False)
            if live["active"] != was:
                name = next((r["name"] for r in self.rules if r["id"] == rid), rid)
                _LOGGER.info("condition %s: %s", name, live["why"] if live["active"] else "cleared")
            self._active[rid] = live["active"]
        self.effect = eff
        return eff

    async def async_check(self, rule: dict, now: datetime | None = None) -> dict:
        """Evaluate one draft rule against live state (for the editor's preview)."""
        now = now or dt_util.now().replace(tzinfo=None)
        r = cmod.clean_rule(rule) or {}
        rd = await self._reading(r, now) if r else {"value": None, "available": False}
        eff = cmod.evaluate([r], {r["id"]: rd}, now) if r else cmod.Effect()
        return {"reading": rd, "live": eff.live.get(r.get("id"), {})}

    # ---- fast reaction for stop_now rules ----------------------------------
    def _resubscribe(self) -> None:
        if self._unsub:
            self._unsub()
            self._unsub = None
        ents = sorted({r["entity"] for r in self.rules if r["action"] == "stop_now" and r["enabled"] and r.get("entity")})
        if ents:
            self._unsub = async_track_state_change_event(self.hass, ents, self._on_state)

    @callback
    def _on_state(self, event: Event) -> None:
        self.hass.async_create_background_task(self._react(), "watershed_condition_react")

    async def _react(self) -> None:
        eff = await self.async_update()
        if eff.stop and self.on_stop:
            for reason, zones in eff.stop:
                await self.on_stop(reason, zones)

    def start(self) -> None:
        self._resubscribe()

    def stop(self) -> None:
        if self._unsub:
            self._unsub()
            self._unsub = None
