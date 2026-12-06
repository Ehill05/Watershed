# Watershed for Home Assistant

A **local-first** Home Assistant integration for the Irrigreen Smart Controller 2,
with a full sidebar panel. The long term goal is to control directly over its LAN HTTP
API — no cloud account required for anything here if possible.  Right now, this is READ ONLY; I have not been able to determine actual control commands.

> **Not affiliated with Irrigreen, Inc.** Watershed is an independent, community-built project for owners of Irrigreen controllers. "Irrigreen" is used only to describe compatibility. Use it with your own equipment and account.

> **Status: v0.16.0 — yard-map home screen, zone pages and settings; reads your real zone shapes from the controller; geo map editor with multi-area yards, assign-after-placement heads, auto-layout, auto-fit of the controller's real head shapes, obstacles, orientation, and swappable profiles; a maximum-throw setting (water pressure or a measured distance) that drives layout, the ring, and the shape checks.** Live visibility
> (zones, schedules, run state, diagnostics), plus a real map (Leaflet) centered on
> your HA home: place heads, draw one or more yard areas, edit zone polygons, and
> auto-generate coverage zones. Saved in Home Assistant.
> Control — starting/stopping zones, timed runs, the coverage scheduler, profile
> swapping — is the next phase and is validated on live hardware before it ships.
> There is **no command/write code in this release** by design.

## Install via HACS (custom repository)

1. In Home Assistant: **HACS → ⋮ (top right) → Custom repositories**.
2. Add this repository's URL, category **Integration**, and add it.
3. Find **Watershed** in HACS, download it, and **restart Home Assistant**.
4. **Settings → Devices & Services → Add Integration → Watershed**, and
   enter the controller's IP (e.g. `192.168.1.140`). HA must be on the same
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

## Screens

- **Yard** (home): the map, sized to your window, with an overview beside it. While
  a zone waters, the overview shows that zone's shape filling in, the percent done and
  time left, estimated from Watershed's own record of that zone's past runs (or, until
  there is one, roughly from the controller's last full run). Below that: last run,
  rain/freeze sensor, errors and every zone's status. Click a zone or head for a
  summary and its zone page.
- **Demo run**: on the Yard view, a Demo run button sweeps through the zones as if
  watering — each zone lights up with a spray fan sweeping across it from its head —
  plus a Build animation in which every zone grows out from its head at the same pace
  until it meets its neighbours (a watershed). One speed slider (0.25×–4×) drives
  both, live, so you can record videos or GIFs. Visual only; it sends nothing to the
  controller.
- **Map editor**: the full-size map with the editing tools. Pick what to edit
  (Yard areas, Obstacles, Heads, Zones) and only that step's tools and points
  appear. *Load all controller shapes* places every zone's stored outline on its
  head in one go; **Fit shape** lets you drag a zone's outline into place and turn
  it to match the lawn, which calibrates that head's position and direction.
  **Auto-fit** does that for every zone at once: it turns each head's real controller
  shape (and, if you allow it, moves the head up to 2, 5 or 10 ft) until the zones fill
  your yard and fit against each other with the least gap, overlap and spray off the
  yard, then reports coverage and offers Undo. **Check coverage** measures the zones
  as drawn (dry lawn, overlap by zone pair, spray off the yard) and shades it on the map. A "Show" row toggles layers and the
  base map; buttons under the zoom controls fit the map to your yard and measure
  distances in feet, and a scale bar shows the map's scale.
- **Zones**: a card per zone with its controller shape; each zone has its own page
  (shape, settings such as seeding and double coverage, schedules).
- **Irrigreen schedules**: the controller's own routines. Can be hidden in Settings
  if Watershed runs your watering; you're still warned if one is switched on.
- **Profiles**: saved sets of zone shapes.
- Only what your controller actually uses is offered (enabled zones, existing
  schedules, configured sensors). Settings lists the rest (valve zones, master
  valve, flow meters, spare sensor inputs) as available but unused; support for
  them is planned.
- **Settings**: base map, custom satellite URL and key, the schedules toggle, and
  controller details (hidden until you click Show, so they stay out of screenshots).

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
  polygon (draggable vertices, 50-point limit, a ring showing that head's real throw — Irrigreen heads throw 5–30 ft), and
  **auto-generate coverage zones** (nearest-head territories clipped to each head's
  real throw and its yard area — heads on or just outside the yard line count as on it — point-reduced with straight-edge reinforcement; only numbered heads
  get zones), and **orient each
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

All update every 30 s by local polling. The panel reads a one-shot snapshot over a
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

- **Now:** read-only visibility + panel (this release).
- **Next:** load real zone geometry into the editor; build out Schedule/Profiles
  and the coverage-goal UI.
- **Spring (validated on live hardware):** command services — timed runs (stop at a
  pass boundary), zone start/stop, the coverage scheduler driving runs within
  watering windows, seeded zones, and profile swapping — behind fail-closed guards,
  using the controller's local key where writes need it.

## Notes

- Built and tested against a real controller (firmware 11.91) over its local API.
- No decompiled or proprietary material is included; the integration is built from
  the controller's observable local HTTP behavior and the owner's own data.

## Credits

Bundles [Leaflet](https://leafletjs.com) (BSD-2-Clause) for the map. Map imagery is
© OpenStreetMap contributors; the optional satellite layer is Tiles © Esri, used
under Esri's terms — enable it, or your own provider, at your discretion.
