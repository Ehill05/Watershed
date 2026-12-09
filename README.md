# Watershed for Home Assistant

A **local-first** Home Assistant integration for the Irrigreen Smart Controller 2,
with a full sidebar panel. The long term goal is to control directly over its LAN HTTP
API — no cloud account required for anything here if possible.  Local traffic control commands have been established, but not fully tested.

> **Not affiliated with Irrigreen, Inc.** Watershed is an independent, community-built project for owners of Irrigreen controllers. "Irrigreen" is used only to describe compatibility. Use it with your own equipment and account.

> THIS CONTROLS PHYSICAL DEVICES IN YOUR HOME, PLEASE PROCEED WITH CAUTION.  FULL TESTING ON REAL SYSTEMS HAS NOT BEEN COMPLETED; THIS IS BEING DEVELOPED WITH CLAUDE.

## Install via HACS (custom repository)

1. In Home Assistant: **HACS → ⋮ (top right) → Custom repositories**.
2. Add this repository's URL, category **Integration**, and add it.
3. Find **Watershed** in HACS, download it, and **restart Home Assistant**.
4. **Settings → Devices & Services → Add Integration → Watershed**, and
   enter the controller's IP (e.g. `192.168.1.50`). HA must be on the same
   network segment as the controller.

A **Watershed** entry appears in the sidebar.

## Master backup

The first time Watershed connects to a controller, it automatically saves a
**master backup** of the controller's original zones and settings (system
settings, zones, schedules, numbering, and every zone's settings and stored
shape). It is written once and kept permanently: Watershed never changes or
deletes it, even if you remove the integration. It's stored in Home Assistant's
private storage, never logged or shown in entity states; Wi-Fi network names are
left out. Settings shows when it was taken and what it holds, and admins can
download a copy. Restoring it to the controller arrives with the control phase
(until then Watershed never writes to the controller).

## Who can make changes

Home Assistant administrators can always make changes in Watershed. Everyone else can
look but not change anything: the panel shows a view-only note and has no Map editor.
To let another user make changes, such as the account a wall panel signs in with, go to
Settings > Devices & services > Watershed > Configure and tick them under **People who
can make changes**. Downloading the master backup stays admin-only.

## Screens

Seven tabs, left-aligned, at one width on every page so nothing shifts as you switch.
The header always shows the restriction tier in force, whether anything is watering,
and a Stop all button, plus a Held chip when a condition is holding watering.

- **Yard** (home): the map beside a status card. While a zone waters, the card
  "prints" that zone's shape: a tight jet sweeps from the head to the edge (full
  circles turn one way each pass; partial arcs sweep, drop low and swing back), the
  fill deepens as the run goes on, and a faint blue trail soaks in behind the jet.
  Runs Watershed started show exact time left; the controller's own runs are
  estimated from past runs. A **Demo run** plays the same motion on the map (visual
  only), and **Build animation** grows every zone out from its head.
- **Zones**: a tile per zone showing its shape, the days it waters this week (M-S
  squares), and either its next planned run or, while running, the pass, countdown
  and finish time. Tiles update in place: no jumps, and an open sheet stays open.
  **Run…** opens a run sheet: pick passes (or minutes), see when it finishes, whether
  the active restriction allows it (with a "Run anyway" for when you know better), and
  how it counts toward the plan. Each zone has its own page: shape, place in the plan,
  run history, and its settings: Double coverage, Seeding and Flow restrictor can be
  switched there (the same local writes the Irrigreen app makes; dry run logs them
  instead). Water adjust is set through Irrigreen's cloud and plant/soil/sun only when a
  head is set up, so those are shown read-only.
- **Plan**: this week at a glance (day colours), today's timeline with runs packed to
  finish at the end of each window, passes per zone, pass length and priority, and your
  own windows, allowed days and goal period (used when no restriction is in force).
- **Restrictions**: your town's levels, set up once. Tap a level when it's announced
  and the plan re-fits to its days and hours; manual runs are checked against it too.
  Each level has days (any, odd/even by address, odd or even dates, chosen weekdays, or
  none), hours, an optional daily pass cap and a manual-run rule. Start from a
  template (a basic three-level town template is built in) or add your own. Set your
  address as odd or even (only that is stored) and an optional season (for example
  May 1 to Sep 30); outside it your own plan runs. A preview shows what each level
  does to this week's plan. Tiers export and import as files (your address setting is never exported).
- **Map sources**: Streets, Esri World Imagery and USGS imagery built in; add your
  own in Settings → Map sources: paste a state GIS office's ArcGIS imagery service
  (Watershed reads its name, sharpest zoom and credit line), a MapTiler key, a Mapbox
  token, or any tile URL. **Compare** lays a second source or year over the first with
  an opacity slider, and **Line up photo…** (Map editor) drags or nudges imagery, in
  steps down to an inch, to match your located heads; the offset is saved per source.
- **Locate heads precisely** (Map editor, Heads, Locate…): either tape-measure from
  two or three reference points you mark on the map (house corners, a post), or use
  any RTK device Home Assistant knows the position of: drive an RTK mower (Yarbo or
  any other brand) across the head in an X, or hold a handheld RTK receiver still on
  it. Recording runs in Home Assistant, so it keeps going while you're in the
  mower's own app; Watershed only reads the position Home Assistant already has.
- **Conditions**: link what Home Assistant already knows to how Watershed waters, with
  no automations or scripts. Three sections, **Mower**, **Weather** and **Sensors**,
  plus **Add sensor** for any entity (a moisture probe, a door, a presence sensor).
  Each rule reads as a sentence ("When Yarbo is mowing → Hold all zones") with its live
  reading beside it, an On/Off switch and an editor with a live check against current
  state. Actions: hold, skip today, stop now (then hold a few minutes), scale the
  amount, or add passes, for all zones or chosen ones. For a skipped day you choose
  what happens to the water: carry it forward, count the rain as watered (up to N
  passes), or partly. Starter packs fill in research-based defaults (standard weather
  rules, a soil moisture probe by soil type, a robot mower, someone in the yard), and
  rules export and import as files with no entity names or zone numbers in them.
  Forecasts come from your own Home Assistant weather entity, so Watershed adds no
  cloud service. Restriction tiers always come first.
- **Map editor**: the map with the editing tools. Pick what to edit
  (Yard areas, Obstacles, Heads, Zones) and only that step's tools and points
  appear. *Load all controller shapes* places every zone's stored outline on its
  head in one go; **Fit shape** lets you drag a zone's outline into place and turn
  it to match the lawn, which calibrates that head's position and direction.
  **Auto-fit** does that for every zone at once and reports coverage with Undo;
  **Check coverage** measures dry lawn, overlap and spray off the yard. Below the map,
  **Profiles** keep swappable sets of zone shapes ("summer", "new sod", "beds only").
- **Settings**: base map and custom satellite URL, maximum throw, zone shape
  direction, the master backup, the controller's own Irrigreen schedules (with a
  warning if one would water on top of Watershed's plan), controller features in use
  and available, and controller details (hidden until you click Show).

## What you get

**Sidebar panel** (dependency-free web component — no build step):
- **Dashboard** — live stat tiles and per-zone cards with per-schedule revolution bars.
- **Schedule** — the controller's schedules.
- **Map & editor** — a real geographic map (Leaflet) centered on your Home
  Assistant home location. **OpenStreetMap** base layer by default; **satellite is
  opt-in** (built-in Esri layer, or paste your own keyed provider URL). Place
  sprinkler heads on your actual yard — heads drop **unassigned** ("?") and you pick
  their zone number afterwards from the list (picking a number already in use swaps
  the two heads). Draw **one or more yard areas** for yards that aren't contiguous
  (front/back/side strips: "Finish shape" closes one, then keep clicking to start the
  next); each head is clipped to the area it stands in. Drag any boundary, obstacle
  or zone point to adjust it; double-click a point to delete it. Edit each zone's
  polygon (draggable vertices, 50-point limit, a ring showing that head's throw — the maximum throw from Settings, the same for every head, or the Reach you set for one), and
  **auto-generate coverage zones** (heads on or just outside the yard line count as
  on it; only numbered heads get zones). Two methods: *watershed* (default) is a
  flood: every head's front grows out at once in straight lines (water can't bend
  round anything), each 3 in square of lawn goes to the first front to reach it, and
  fronts stop at each other, walls, the lawn edge and their throw; each head's
  squares are then outlined within the 50-point limit, the outline guaranteed to hold
  all of them. Lawn no front reaches (behind a building, say) goes to the head that
  can see it if that means spraying across at most 3 ft of a neighbour's zone (that
  strip becomes its own); past that it is left dry and Check coverage shows it.
  *Rays* looks out along directions from each head. All heads throw the same distance
  (the maximum throw in Settings, as on Irrigreen, where system pressure sets it);
  Heads → Reach overrides it for one head, e.g. one with a flow restrictor (the map
  editor flags heads the controller reports as having one). Check coverage tells dry
  lawn no head can reach apart from dry lawn a zone could cover, and flags any zone
  drawn past its head's throw. With watershed,
  *Edge overlap* (minimal / 6 in / 1 ft / 1.5 ft; default 6 in) makes each zone spray
  that far past the line where it meets a neighbour, where its head can reach and see,
  to absorb the roughly foot-wide scatter of where heads land. A head with no zone
  number yet keeps its ground, drawn hatched; giving it a number turns that area into
  its zone. Both methods are checked
  by a randomized test battery (`tests/js/layout_battery.js`), and **orient each
  head** (drag a handle to the real direction its stream points at startup) so the
  map frame can later be registered to the controller's angle-zero. Mark **no-spray
  obstacles** (house, beds, patio) that auto-layout clips zones around, and toggle
  Heads / Boundary / Zones / Obstacles as **layers**. Layout is stored as lat/lng in
  HA. **Controller shapes:** Watershed reads each zone's stored outline from the
  controller (read-only). Select a head and use *Orient head*: the controller's
  outline is drawn around it as a dotted line and turns as you drag the handle;
  line it up with the yard (flip *Sweep* if it comes out mirrored), then *Use
  controller shape* to copy it in as that zone.
- **Profiles** — save the working set of zone shapes as named profiles ("summer",
  "new sod", "beds only") and load them back into the map any time; update, rename,
  delete. Heads, boundary and obstacles stay fixed.

**Entities** (for automations; one device per controller, named "Irrigreen Smart
Controller"): includes *Last run* and *Last run water used*, and a rain-sensor
binary sensor if one is wired to the controller.
- Sensors: firmware, enabled/running zone counts, active-schedule count, error
  count, weather-adjust, per-zone water-adjust.
- Binary sensors: system running, per-zone running.

All update by local polling: every 60 s when idle, every 15 s while a zone waters, and less often while the controller can't be reached. Firmware info, schedules and settings are re-read every 5 minutes. The panel reads a one-shot snapshot over a
WebSocket command (`watershed/get_data`).

## Architecture

- `model.py` — typed parsing of the controller's local JSON (tolerant of firmware changes).
- `api.py` — async, read-only HTTP client over HA's aiohttp session.
- `coordinator.py` — polls the read endpoints into one snapshot.
- `websocket.py` — the panel's data API.
- `panel.py` + `frontend/watershed-panel.js` — the sidebar app.
- `scheduler.py` — the coverage engine (watering windows, daily/weekly goals, pass
  tracking). Present and unit-tested; wired to command services in the control phase.

## Roadmap

- **Next:** load real zone geometry into the editor; build out Schedule/Profiles
  and the coverage-goal UI.
- **Spring (validated on live hardware):** command services — timed runs (stop at a
  pass boundary), zone start/stop, the coverage scheduler driving runs within
  watering windows, seeded zones, and profile swapping — behind fail-closed guards,
  using the controller's local key where writes need it.

## Notes

- Built and tested against a real controller (firmware 11.91) over its local API.
- No Irrigreen code, assets or text are included. Watershed uses only what's needed
  to interoperate with the owner's own controller (endpoint paths, JSON field names
  and value formats) and the owner's own data.

## Credits

Bundles [Leaflet](https://leafletjs.com) (BSD-2-Clause) for the map. Map imagery is
© OpenStreetMap contributors; the optional satellite layer is Tiles © Esri, used
under Esri's terms — enable it, or your own provider, at your discretion.
