"""Conditions: link Home Assistant entities (mower, weather, sensors) to watering.

A condition says "when <entity reading> passes <test>, do <action> to <zones>". The
HA layer turns each rule's entity into a reading (a number or a state, plus whether
it's available); everything here is pure logic so it can be unit-tested
(test_conditions.py).

Actions:
  hold        don't start anything for the zones while true; resume when it clears
  skip_today  no watering today for the zones; passes carry forward or count as watered
  stop_now    stop a running zone now, then hold for `hold_minutes`
  scale       multiply this period's pass goal by `amount`% while true
  add_passes  add `amount` passes to this period's goal while true

Restriction tiers always come first: conditions only make watering stricter or change
the amount inside what the tier allows.
"""

from __future__ import annotations

import copy
import json
import re
from dataclasses import dataclass, field
from datetime import datetime

KINDS = ("mower", "weather", "sensor")
ACTIONS = ("hold", "skip_today", "stop_now", "scale", "add_passes")
OPS = (">=", "<=", "between", "is", "is_not")
CREDIT = ("carry", "watered", "partly")
# What a weather rule reads (the HA layer computes these, in °F, in, mph, %).
WEATHER_METRICS = ("rain_forecast", "rain_chance", "rain_fell", "temperature", "forecast_high", "wind", "condition")
UNITS = {"rain_forecast": "in", "rain_fell": "in", "rain_chance": "%", "temperature": "°F",
         "forecast_high": "°F", "wind": "mph"}
SCHEMA = 1
_ID = re.compile(r"[^A-Za-z0-9_-]")
_ENTITY = re.compile(r"^([a-z_]+\.[a-z0-9_]+|\{[a-z_]+(:\d+)?\})$")

# Field capacity (volumetric water content %) by soil texture, Virginia Tech BSE-339.
FIELD_CAPACITY = {"loamy_sand": 16, "sandy_loam": 21, "loam": 27, "silt_loam": 30, "clay_loam": 29}


# --------------------------------------------------------------------------- #
# Validation
# --------------------------------------------------------------------------- #
def _num(v, default=None):
    try:
        return float(v)
    except (TypeError, ValueError):
        return default


def clean_rule(r: dict, idx: int = 0, seen: set | None = None) -> dict | None:
    if not isinstance(r, dict):
        return None
    seen = seen if seen is not None else set()
    rid = _ID.sub("", str(r.get("id") or ""))[:24] or f"c{idx + 1}"
    while rid in seen:
        rid += "x"
    seen.add(rid)
    kind = r.get("kind") if r.get("kind") in KINDS else "sensor"
    entity = str(r.get("entity") or "").strip()
    if entity and not _ENTITY.match(entity):
        entity = ""
    metric = r.get("metric") if kind == "weather" and r.get("metric") in WEATHER_METRICS else None
    t = r.get("test") if isinstance(r.get("test"), dict) else {}
    op = t.get("op") if t.get("op") in OPS else ">="
    if op in ("is", "is_not"):
        vals = t.get("values") if isinstance(t.get("values"), list) else [t.get("value")]
        test = {"op": op, "values": [str(v) for v in vals if v not in (None, "")][:12]}
    else:
        test = {"op": op, "value": _num(t.get("value"), 0.0)}
        if op == "between":
            test["value2"] = _num(t.get("value2"), test["value"])
            if test["value2"] < test["value"]:
                test["value"], test["value2"] = test["value2"], test["value"]
    action = r.get("action") if r.get("action") in ACTIONS else "hold"
    zones = r.get("zones")
    zones = "all" if zones in (None, "all") or not isinstance(zones, list) else sorted({int(z) for z in zones if str(z).isdigit()}) or "all"
    cr = r.get("credit") if isinstance(r.get("credit"), dict) else {}
    credit = {"mode": cr.get("mode") if cr.get("mode") in CREDIT else "carry",
              "passes": max(0, int(_num(cr.get("passes"), 1) or 0))}
    return {
        "id": rid,
        "name": str(r.get("name") or f"Rule {idx + 1}")[:60],
        "kind": kind,
        "entity": entity,
        "attribute": (str(r.get("attribute"))[:40] if r.get("attribute") else None),
        "metric": metric,
        "window_h": int(min(168, max(1, _num(r.get("window_h"), 24)))),
        "min_chance": (int(min(100, max(0, _num(r.get("min_chance"), 0)))) if r.get("min_chance") not in (None, "") else None),
        "test": test,
        "action": action,
        "amount": _num(r.get("amount"), 100.0 if action == "scale" else 1.0),
        "hold_minutes": int(min(240, max(0, _num(r.get("hold_minutes"), 10)))),
        "zones": zones,
        "credit": credit,
        "if_unavailable": "hold" if r.get("if_unavailable") == "hold" else "ignore",
        "enabled": r.get("enabled", True) is not False,
    }


def validate(rules) -> list[dict]:
    seen: set = set()
    out = []
    for i, r in enumerate((rules if isinstance(rules, list) else [])[:40]):
        c = clean_rule(r, i, seen)
        if c:
            out.append(c)
    return out


# --------------------------------------------------------------------------- #
# Tests and evaluation
# --------------------------------------------------------------------------- #
def passes_test(test: dict, value) -> bool | None:
    """Whether a reading passes a rule's test. None when the reading can't be judged."""
    op = test.get("op")
    if op in ("is", "is_not"):
        if value is None:
            return None
        hit = str(value).lower() in {v.lower() for v in test.get("values", [])}
        return hit if op == "is" else not hit
    v = _num(value)
    if v is None:
        return None
    if op == ">=":
        return v >= test["value"]
    if op == "<=":
        return v <= test["value"]
    if op == "between":
        return test["value"] <= v <= test["value2"]
    return None


@dataclass
class Effect:
    """What the conditions do to watering right now."""
    hold_all: list[str] = field(default_factory=list)            # reasons
    hold_zones: dict[int, list[str]] = field(default_factory=dict)
    skip_all: list[str] = field(default_factory=list)
    skip_zones: dict[int, list[str]] = field(default_factory=dict)
    stop: list[tuple[str, object]] = field(default_factory=list)  # (reason, "all" | [zones])
    scale: float = 1.0
    scale_reasons: list[str] = field(default_factory=list)
    add_passes: dict = field(default_factory=dict)               # zone|"all" -> passes
    credits: list[dict] = field(default_factory=list)            # [{rule, zones, passes}]
    live: dict[str, dict] = field(default_factory=dict)           # rule id -> live status

    def holds(self, zone: int) -> list[str]:
        return self.hold_all + self.hold_zones.get(zone, [])

    def skips(self, zone: int) -> list[str]:
        return self.skip_all + self.skip_zones.get(zone, [])

    def blocked(self, zone: int) -> list[str]:
        return self.holds(zone) + self.skips(zone)

    def to_dict(self) -> dict:
        return {"hold_all": self.hold_all, "hold_zones": {str(k): v for k, v in self.hold_zones.items()},
                "skip_all": self.skip_all, "skip_zones": {str(k): v for k, v in self.skip_zones.items()},
                "stop": [r for r, _ in self.stop], "scale": round(self.scale, 3), "scale_reasons": self.scale_reasons,
                "add_passes": {str(k): v for k, v in self.add_passes.items()}, "live": self.live}


def _fmt(value, unit: str | None) -> str:
    v = _num(value)
    if v is None:
        return str(value)
    s = f"{v:.2f}" if unit == "in" else f"{v:.0f}"
    return f"{s} {unit}" if unit else s


def evaluate(rules: list[dict], readings: dict[str, dict], now: datetime | None = None,
             holds_until: dict[str, float] | None = None) -> Effect:
    """Combine every enabled rule into one Effect.

    readings[rule_id] = {"value": number|str|None, "available": bool, "unit": str|None}.
    holds_until[rule_id] = epoch seconds a stop_now rule keeps holding after it clears.
    """
    eff = Effect()
    holds_until = holds_until or {}
    ts = (now or datetime.now()).timestamp()
    for r in rules:
        rd = readings.get(r["id"], {"value": None, "available": False})
        unit = rd.get("unit") or (UNITS.get(r["metric"]) if r.get("metric") else None)
        live = {"value": rd.get("value"), "text": _fmt(rd.get("value"), unit) if rd.get("available") else "unavailable",
                "active": False, "why": ""}
        if not r["enabled"]:
            live["why"] = "rule off"
            eff.live[r["id"]] = live
            continue
        ok = passes_test(r["test"], rd.get("value")) if rd.get("available") else None
        lingering = holds_until.get(r["id"], 0) > ts
        if ok is None and not lingering:
            if r["if_unavailable"] == "hold" and not rd.get("available"):
                ok = True
                live["why"] = "unavailable · holding"
            else:
                live["why"] = "unavailable · ignored" if not rd.get("available") else "no reading"
                eff.live[r["id"]] = live
                continue
        if not ok and not lingering:
            live["why"] = "not active"
            eff.live[r["id"]] = live
            continue
        reason = r["name"]
        live["active"] = True
        zones = r["zones"]
        act = r["action"]
        if act == "hold" or (act == "stop_now" and lingering and not ok):
            (eff.hold_all.append(reason) if zones == "all" else [eff.hold_zones.setdefault(z, []).append(reason) for z in zones])
            live["why"] = "holding" if act == "hold" else f"holding {r['hold_minutes']} min after"
        elif act == "stop_now":
            eff.stop.append((reason, zones))
            (eff.hold_all.append(reason) if zones == "all" else [eff.hold_zones.setdefault(z, []).append(reason) for z in zones])
            live["why"] = "stopping"
        elif act == "skip_today":
            (eff.skip_all.append(reason) if zones == "all" else [eff.skip_zones.setdefault(z, []).append(reason) for z in zones])
            live["why"] = "skipping today"
            if r["credit"]["mode"] != "carry":
                eff.credits.append({"rule": r["id"], "zones": zones, "passes": r["credit"]["passes"],
                                    "mode": r["credit"]["mode"]})
        elif act == "scale":
            f = max(0.0, r["amount"]) / 100.0
            eff.scale *= f
            eff.scale_reasons.append(f"{reason} ({r['amount'] - 100:+.0f}%)")
            live["why"] = f"{r['amount'] - 100:+.0f}% this period"
        elif act == "add_passes":
            key = "all" if zones == "all" else tuple(zones)
            for z in (["all"] if zones == "all" else zones):
                eff.add_passes[z] = eff.add_passes.get(z, 0) + int(r["amount"])
            live["why"] = f"+{int(r['amount'])} pass{'es' if r['amount'] != 1 else ''}"
        eff.live[r["id"]] = live
    return eff


def apply_to_plan(cfg: dict, eff: Effect) -> dict:
    """The plan config with this period's pass goals scaled / topped up by conditions.

    A scaled goal keeps at least 1 pass for zones that had any (unless scaled to 0%).
    Skips and holds are applied when packing/running, not here.
    """
    if eff.scale == 1.0 and not eff.add_passes:
        return cfg
    out = copy.deepcopy(cfg)
    for zid, z in (out.get("zones") or {}).items():
        p = int(z.get("passes", 0) or 0)
        if p <= 0:
            continue
        q = round(p * eff.scale)
        if eff.scale > 0:
            q = max(1, q)
        q += eff.add_passes.get("all", 0) + eff.add_passes.get(int(zid), 0)
        z["passes"] = max(0, q)
    return out


def shape_plan(cfg: dict | None, eff: Effect) -> dict | None:
    """The plan config as conditions shape it right now: goals scaled / topped up, and
    the zones held or skipped today listed under `_blocked_today` (plan.py skips them
    today and carries their passes)."""
    if not cfg:
        return cfg
    out = apply_to_plan(cfg, eff)
    zones = [int(z) for z in (cfg.get("zones") or {}) if str(z).isdigit()]
    blocked = sorted(blocked_zones_today(eff, zones))
    if blocked:
        out = dict(out) if out is not cfg else copy.deepcopy(cfg)
        out["_blocked_today"] = blocked
    return out


def rain_credit(ledger: dict, cfg: dict, credit: dict, now: datetime) -> dict[int, int]:
    """Count a skip rule's rain credit toward the period goal (not the daily cap).
    Returns passes credited per zone, never more than each zone still owes."""
    ledger.setdefault("zones", {})
    done = {}
    for zid, z in (cfg.get("zones") or {}).items():
        if not str(zid).isdigit() or (credit["zones"] != "all" and int(zid) not in credit["zones"]):
            continue
        led = ledger["zones"].setdefault(str(zid), {"delivered": 0, "last": None})
        owed = max(0, int(z.get("passes", 0) or 0) - int(led.get("delivered", 0) or 0))
        n = min(owed, int(credit.get("passes", 0) or 0))
        if n:
            led["delivered"] = int(led.get("delivered", 0) or 0) + n
            led["rain_credit"] = int(led.get("rain_credit", 0) or 0) + n
            done[int(zid)] = n
    return done


def blocked_zones_today(eff: Effect, zones: list[int]) -> set[int]:
    """Zones that mustn't start right now (held or skipped)."""
    return {z for z in zones if eff.blocked(z)}


# --------------------------------------------------------------------------- #
# Starter packs (load, map entities, then edit)
# --------------------------------------------------------------------------- #
def _rule(**kw) -> dict:
    return kw


PACKS: dict[str, dict] = {
    "weather_standard": {
        "label": "Weather: standard lawn",
        "roles": {"weather": "Weather forecast entity (weather.*)",
                  "rain_gauge": "Rain gauge, rain in the last 24 h (optional)",
                  "rain_week": "Rain gauge, rain in the last 7 days (optional)"},
        "rules": [
            _rule(id="rain_fell", name="Rain fell", kind="weather", entity="{rain_gauge}", metric="rain_fell", window_h=24,
                  test={"op": ">=", "value": 0.25}, action="skip_today", credit={"mode": "watered", "passes": 2}),
            _rule(id="wet_week", name="Wet week", kind="weather", entity="{rain_week}", metric="rain_fell", window_h=168,
                  test={"op": ">=", "value": 1.0}, action="skip_today", credit={"mode": "watered", "passes": 2}),
            _rule(id="rain_expected", name="Rain expected", kind="weather", entity="{weather}", metric="rain_forecast",
                  window_h=24, min_chance=70, test={"op": ">=", "value": 0.25}, action="skip_today",
                  credit={"mode": "carry", "passes": 0}),
            _rule(id="freezing", name="Freezing", kind="weather", entity="{weather}", metric="temperature",
                  test={"op": "<=", "value": 35}, action="hold"),
            _rule(id="windy", name="Windy", kind="weather", entity="{weather}", metric="wind",
                  test={"op": ">=", "value": 15}, action="hold"),
            _rule(id="cool_day", name="Cool day", kind="weather", entity="{weather}", metric="forecast_high",
                  test={"op": "<=", "value": 77}, action="scale", amount=70),
            _rule(id="hot_day", name="Hot day", kind="weather", entity="{weather}", metric="forecast_high",
                  test={"op": ">=", "value": 86}, action="scale", amount=130),
        ],
    },
    "moisture_probe": {
        "label": "Soil moisture probe (one zone)",
        "roles": {"moisture": "Soil moisture sensor (%)"},
        "options": {"zone": "Zone the probe is in", "soil": "Soil type"},
        "rules": [
            _rule(id="soil_wet", name="Soil wet", kind="sensor", entity="{moisture}",
                  test={"op": ">=", "value": "{wet}"}, action="skip_today", zones="{zones}", credit={"mode": "carry", "passes": 0}),
            _rule(id="soil_dry", name="Soil dry", kind="sensor", entity="{moisture}",
                  test={"op": "<=", "value": "{dry}"}, action="add_passes", amount=1, zones="{zones}"),
        ],
    },
    "robot_mower": {
        "label": "Robot mower",
        "roles": {"mower": "Mower entity (lawn_mower.* or any)"},
        "rules": [
            _rule(id="mowing", name="Mowing", kind="mower", entity="{mower}",
                  test={"op": "is", "values": ["mowing", "returning"]}, action="hold"),
        ],
    },
    "yard_activity": {
        "label": "Someone in the yard",
        "roles": {"presence": "Motion or presence sensor"},
        "rules": [
            _rule(id="yard_activity", name="Someone in the yard", kind="sensor", entity="{presence}",
                  test={"op": "is", "values": ["on", "home", "detected"]}, action="stop_now", hold_minutes=10, enabled=False),
        ],
    },
}


def pack_list() -> list[dict]:
    return [{"id": k, "label": v["label"], "roles": v["roles"], "options": v.get("options", {})} for k, v in PACKS.items()]


def from_pack(pack_id: str, mapping: dict, existing: list[dict] | None = None, options: dict | None = None) -> list[dict]:
    """Rules for a pack with its roles filled. Rules whose role is left empty are dropped.
    New ids never clash with `existing`."""
    p = PACKS.get(pack_id)
    if p is None:
        raise KeyError(pack_id)
    options = options or {}
    soil = options.get("soil") if options.get("soil") in FIELD_CAPACITY else "loam"
    wet = float(options.get("wet") or FIELD_CAPACITY[soil])
    zone = options.get("zone")
    taken = {r["id"] for r in (existing or [])}
    out = []
    for r in copy.deepcopy(p["rules"]):
        ent = r.get("entity", "")
        if ent.startswith("{"):
            ent = str(mapping.get(ent.strip("{}"), "") or "")
            if not ent:
                continue
            r["entity"] = ent
        t = r.get("test", {})
        if t.get("value") == "{wet}":
            t["value"] = wet
        elif t.get("value") == "{dry}":
            t["value"] = round(wet * 0.6, 1)
        if r.get("zones") == "{zones}":
            r["zones"] = [int(zone)] if str(zone).isdigit() else "all"
            if str(zone).isdigit():
                r["id"] = f"{r['id']}_{zone}"
                r["name"] = f"{r['name']} (zone {zone})"
        while r["id"] in taken:
            r["id"] += "x"
        taken.add(r["id"])
        out.append(r)
    return validate(out)


# --------------------------------------------------------------------------- #
# Export / import (sharing without anyone's entity names or layout)
# --------------------------------------------------------------------------- #
_ROLE_BY_KIND = {"mower": "mower", "weather": "weather", "sensor": "sensor"}


def export(rules: list[dict]) -> dict:
    """Rules as a shareable document: entities become roles ({weather}, {sensor:1}...),
    zone lists become zone roles ({zone:1}...)."""
    ents: dict[str, str] = {}
    zones: dict[int, str] = {}
    out = []
    for r in validate(rules):
        r = copy.deepcopy(r)
        e = r.get("entity")
        if e and not e.startswith("{"):
            if e not in ents:
                base = "rain_gauge" if r.get("metric") == "rain_fell" else _ROLE_BY_KIND[r["kind"]]
                n = sum(1 for v in ents.values() if v.startswith("{" + base)) + 1
                ents[e] = "{" + base + (f":{n}" if n > 1 or base == "sensor" else "") + "}"
            r["entity"] = ents[e]
        if isinstance(r["zones"], list):
            r["zones"] = [zones.setdefault(z, f"{{zone:{len(zones) + 1}}}") for z in r["zones"]]
        out.append(r)
    return {"watershed": "conditions", "schema": SCHEMA, "rules": out}


def roles_in(doc: dict) -> dict:
    """The entity and zone roles an imported document needs filled."""
    ents, zs = set(), set()
    for r in (doc.get("rules") or []) if isinstance(doc, dict) else []:
        e = str(r.get("entity") or "")
        if e.startswith("{"):
            ents.add(e.strip("{}"))
        for z in r.get("zones") if isinstance(r.get("zones"), list) else []:
            if str(z).startswith("{"):
                zs.add(str(z).strip("{}"))
    return {"entities": sorted(ents), "zones": sorted(zs)}


def import_doc(doc, mapping: dict, existing: list[dict] | None = None, replace: bool = False) -> list[dict]:
    """Rules from a shared document with roles filled from `mapping`
    ({"weather": "weather.home", "zone:1": 3, ...}). Unmapped entity roles drop the rule;
    unmapped zone roles drop that zone (a rule left with no zones is dropped)."""
    if isinstance(doc, str):
        doc = json.loads(doc)
    if not isinstance(doc, dict) or doc.get("watershed") != "conditions":
        raise ValueError("not a Watershed conditions file")
    existing = [] if replace else list(existing or [])
    taken = {r["id"] for r in existing}
    new = []
    for r in doc.get("rules") or []:
        if not isinstance(r, dict):
            continue
        r = dict(r)
        e = str(r.get("entity") or "")
        if e.startswith("{"):
            e = str(mapping.get(e.strip("{}"), "") or "")
            if not e:
                continue
            r["entity"] = e
        if isinstance(r.get("zones"), list):
            zs = []
            for z in r["zones"]:
                if str(z).startswith("{"):
                    m = mapping.get(str(z).strip("{}"))
                    if str(m).isdigit():
                        zs.append(int(m))
                elif str(z).isdigit():
                    zs.append(int(z))
            if not zs:
                continue
            r["zones"] = zs
        rid = _ID.sub("", str(r.get("id") or "imported"))[:24] or "imported"
        while rid in taken:
            rid += "x"
        taken.add(rid)
        r["id"] = rid
        new.append(r)
    return validate(existing + new)
