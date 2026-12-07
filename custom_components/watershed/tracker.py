"""Record a position entity's track for locating heads.

Any entity with latitude/longitude attributes works: an RTK mower's device_tracker
(Yarbo, or any other brand's integration), or a handheld RTK receiver reporting to
Home Assistant (ESPHome, MQTT, GPSD). Recording runs in Home Assistant, not the
browser, so it keeps going while you're in the mower's own app driving it. Only what Home Assistant already has is read; nothing
is sent to the mower. Tracks live in memory and are dropped on restart.
"""

from __future__ import annotations

import time

from homeassistant.core import Event, HomeAssistant, callback
from homeassistant.helpers.event import async_track_state_change_event

MAX_POINTS = 6000
MAX_SECONDS = 30 * 60


def _scalar(v) -> bool:
    return isinstance(v, (int, float, str)) and not isinstance(v, bool)


_FIX_WORDS = ("fix", "rtk", "quality", "solution", "carr_soln", "gnss_status")
_ACC_NAMES = ("gps_accuracy", "accuracy", "horizontal_accuracy", "h_accuracy", "hacc", "position_accuracy")


def fix_attribute(attrs: dict) -> str | None:
    """The attribute that looks like an RTK fix/quality value, if the entity has one."""
    for word in _FIX_WORDS:
        for k in attrs:
            if word in k.lower() and _scalar(attrs[k]) and k.lower() not in _ACC_NAMES:
                return k
    return None


def accuracy(attrs: dict) -> float | None:
    """Horizontal accuracy in metres, from whichever common attribute the entity uses."""
    for k in _ACC_NAMES:
        v = attrs.get(k)
        if isinstance(v, (int, float)) and not isinstance(v, bool):
            return float(v)
    return None


class TrackRecorder:
    def __init__(self, hass: HomeAssistant) -> None:
        self.hass = hass
        self.entity: str | None = None
        self.points: list[dict] = []
        self.started = 0.0
        self.fix_attr: str | None = None
        self.fix_entity: str | None = None
        self._unsub = None

    @property
    def recording(self) -> bool:
        return self._unsub is not None

    def _add(self, st) -> None:
        if st is None:
            return
        a = st.attributes
        lat, lng = a.get("latitude"), a.get("longitude")
        if not isinstance(lat, (int, float)) or not isinstance(lng, (int, float)):
            return
        p = {"t": round(time.time(), 2), "lat": float(lat), "lng": float(lng)}
        acc = accuracy(a)
        if acc is not None:
            p["acc"] = acc
        if self.fix_entity:
            fs = self.hass.states.get(self.fix_entity)
            if fs is not None:
                p["fix"] = str(fs.state)
        elif self.fix_attr and _scalar(a.get(self.fix_attr)):
            p["fix"] = str(a[self.fix_attr])
        last = self.points[-1] if self.points else None
        if last and last["lat"] == p["lat"] and last["lng"] == p["lng"] and last.get("fix") == p.get("fix"):
            return
        self.points.append(p)
        if len(self.points) >= MAX_POINTS or time.time() - self.started > MAX_SECONDS:
            self.stop()

    @callback
    def _on_state(self, event: Event) -> None:
        self._add(event.data.get("new_state"))

    def start(self, entity: str, fix_entity: str | None = None) -> None:
        self.stop()
        self.entity = entity
        self.fix_entity = fix_entity or None
        self.points = []
        self.started = time.time()
        st = self.hass.states.get(entity)
        self.fix_attr = fix_attribute(st.attributes) if st else None
        self._unsub = async_track_state_change_event(self.hass, [entity], self._on_state)
        self._add(st)

    def stop(self) -> None:
        if self._unsub:
            self._unsub()
            self._unsub = None

    def status(self, with_points: bool = False) -> dict:
        fixes: dict[str, int] = {}
        for p in self.points:
            if "fix" in p:
                fixes[p["fix"]] = fixes.get(p["fix"], 0) + 1
        out = {"recording": self.recording, "entity": self.entity, "count": len(self.points),
               "seconds": round((self.points[-1]["t"] - self.points[0]["t"]) if len(self.points) > 1 else 0),
               "fix_attribute": self.fix_entity or self.fix_attr, "fix_values": fixes,
               "has_accuracy": any("acc" in p for p in self.points)}
        if with_points:
            out["points"] = self.points
        return out
