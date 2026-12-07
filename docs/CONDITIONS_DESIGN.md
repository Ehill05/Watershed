# Conditions: mower, weather and sensors (design for the next builds)

Goal: Home Assistant owns everything that decides *whether, when and how much* to
water. Users link entities they already have to Watershed actions in the panel,
with no automations or scripts to write.

## One model for everything

A **condition** links one Home Assistant entity to a Watershed action:

```
condition = {
  id, name, kind: "mower" | "weather" | "sensor",
  entity: "<entity_id>",            # any HA entity (weather.*, sensor.*, binary_sensor.*, lawn_mower.* ...)
  attribute: null | "<attr>",       # optional, e.g. a forecast or temperature attribute
  test: {op: "is" | "is_not" | ">=" | "<=" | "between", value(s)},
  window: null | {lookahead_h} | {lookback_h},   # weather: forecast ahead or rain already fallen
  action: "hold" | "skip_today" | "stop_now" | "scale" | "add_passes",
  amount: null | percent | passes,
  zones: "all" | [zone, ...],
  if_unavailable: "ignore" | "hold",
  enabled: true
}
```

Actions:

| Action | What Watershed does |
|---|---|
| hold | Don't start anything while true; resume when it clears (the plan re-packs) |
| skip_today | Drop today's runs for the zones; passes carry forward (or count as met, see Rain credit) |
| stop_now | Stop the running zone immediately, then behave like hold |
| scale | Multiply the amount (pass goal or pass length) by `amount`% while true |
| add_passes | Add `amount` passes this period while true (heat, dry soil) |

Precedence: restriction tiers first (a condition can never water outside a tier);
then stop_now > hold > skip_today > scale/add_passes. Several scale rules multiply.

## Panel: the Conditions section (Plan tab, or its own tab if it grows)

Three sections are there by default, each with an empty preset card, plus a button
to add more:

### Mower
- Pick the mower entity (`lawn_mower.*` or any entity), the state(s) that mean
  "mowing" (picked from that entity's real states), and the action (default hold).
- Later: if the mower reports a position (zone or coordinates), map it to Watershed
  zones and **reorder or delay only the zones it's in** instead of holding everything.

### Weather
- Pick a `weather.*` entity. Presets you can edit or remove:
  - Rain expected: forecast precipitation ≥ X in within N h (optionally at ≥ P% chance) → skip_today or scale
  - Rain fell: precipitation ≥ X in in the last N h (from a gauge sensor or the weather entity) → skip_today
  - Freezing: temperature ≤ X → hold
  - Windy: wind speed ≥ X → hold
  - Hot: high ≥ X → add_passes or scale up

### Sensors
- Any entity, any state or number test, any action. Presets: soil moisture
  high → skip that zone, moisture low → add a pass, person/motion in the yard → stop_now.

### + Add sensor
- Pick any entity. The editor reads its type and offers only tests that fit
  (on/off for binary sensors, the real state list for enums, numeric comparisons
  for numbers, with the unit shown). Pick the action and the zones. Done: no
  automations.

Each card shows its live state: "Yarbo: docked · not holding", "Rain next 24 h:
0.4 in · would skip today".

## Where it shows up
- Header chip: "Held: Yarbo mowing", "Rain expected · −50%".
- Plan → Today: held or skipped runs greyed out with the reason; week view applies
  forecast rules to future days.
- Run sheet: warns if a condition would hold or stop the run (with Run anyway).
- Zone tiles: "held (soil wet)".
- Log: one INFO line when a condition starts or stops affecting watering.

## Starter packs (defaults, like the restriction templates)

Load a pack, map its entities, then edit freely. Values are starting points drawn
from extension-service guidance and the defaults of common smart controllers.

### Weather: "Standard lawn"
| Rule | Default | Action | Basis |
|---|---|---|---|
| Rain fell | >= 0.25 in in the last 24 h (gauge, or the weather entity) | skip the day; counts as watered | Rachio skips at 1/8 in over 48 h; extension advice is to skip after about 1/2 in. 1/4 in sits between. |
| Wet week | >= 1.0 in in the last 7 days | skip the day; counts as watered | Lawns need about 1 in a week, rain or irrigation. Needs a gauge with a weekly total; off if none. |
| Rain expected | >= 0.25 in forecast in the next 24 h, chance >= 70% | skip the day; carry forward | Hydrawise skips at 80% chance; Rachio at 1/8 in. Carry forward so a missed forecast isn't lost water. |
| Freezing | <= 35 F | hold | Rachio's freeze skip defaults to 32 F (range 32-45); 35 F adds margin for ground frost. |
| Windy | >= 15 mph | hold | EPA WaterSense: don't water when windy (no number given). Long-throw rotors drift. |
| Cool day | forecast high < 77 F | scale -30% | Hydrawise default. |
| Hot day | forecast high > 86 F | scale +30% | Hydrawise default. |

### Moisture: "Soil moisture probe" (one rule pair per probe and zone)
- Pick the soil type; the "wet" line starts at its field capacity (volumetric water
  content, Virginia Tech BSE-339): loamy sand 16%, sandy loam 21%, loam 27%,
  silt loam 30%, clay loam 29%.
- Soil wet: reading >= wet line -> skip the day for that zone; carry forward.
- Soil dry: reading <= 60% of the wet line -> add 1 pass (a starting point; adjust).
- Calibrate: consumer probes rarely read true VWC. Button "Set wet line from now",
  used about 24 h after a deep soak (the field-capacity method in UF/IFAS AE437).
- If the probe is unavailable: ignore (default).

### Mower: "Robot mower"
- Mowing / returning -> hold all zones until docked. Unavailable -> ignore.

### Yard activity
- Person or motion in the yard -> stop now, then hold 10 min (off by default; pick the zones).

## Import and export (sharing)
- Export a rule, a section or everything as a small JSON file. Restriction tiers
  get the same Export / Import buttons.
- Entity IDs are replaced by roles on export (`{weather}`, `{rain_gauge}`,
  `{mower}`, `{moisture:1}`), and zone numbers by roles where a rule names zones,
  so a shared file contains no one's entity names or layout.
- Import shows the rules, asks which of your entities fill each role (with
  suggestions by device class), and lets you merge or replace.
- Files carry a schema version; newer fields are ignored by older Watershed.

## Rain credit (user's choice, per rain rule)
Each rain rule (and any rule whose action is skip_today) has a setting for what the
skipped watering means:
- **Carry forward** (default): the skipped passes stay owed and the plan fits them
  into later allowed days this period.
- **Counts as watered**: the rain satisfies the goal and nothing is made up.
  - Until depth per pass is measured (spring catch-cup test): "rain >= X in counts as
    N passes", set by the user.
  - After: Watershed converts the rain depth to passes from the measured depth per
    pass, capped at what was owed today.
- **Partly**: counts as watered up to N passes, carries forward the rest.

The choice shows on the rule card ("Rain fell 0.5 in · counted as 2 passes") and in
the Plan week view.

## Engine notes
- Pure module `conditions.py` (tested like restrictions.py): evaluate(conditions,
  states, now) -> effect {hold, skip_zones, stop, scale, add}.
- The HA layer reads states with `hass.states.get` and forecasts with the
  `weather.get_forecasts` service (cached, refreshed every 30 min), and subscribes to
  state changes of linked entities so stop_now reacts in seconds, not on the next tick.
- Runner: checks the effect before every pass; stop_now uses the existing stop path.
- Storage: `watershed_conditions_<controller>`; WS: get/save conditions, test a
  condition against live state, list an entity's states for the editor.
- Works in dry run, so it can all be tested this winter against real entities.
