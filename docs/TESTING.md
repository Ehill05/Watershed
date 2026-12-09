# Watershed test list

Two parts: what you can check now, in winter, with nothing reaching the controller,
and what has to wait for spring with the water on.

## Where the results show up

Watershed writes what it would send (dry run) or did send (live) to the Home
Assistant log. Those lines are at INFO level, which Home Assistant hides by default.
Turn them on one of two ways:

- **Quick (one session):** Settings → Devices & Services → Watershed → ⋮ → **Enable
  debug logging**. Do the tests, then choose **Disable debug logging**; Home
  Assistant downloads the log file. Open it and search for `watershed`.
- **Always on:** add to `configuration.yaml`, then restart:

  ```yaml
  logger:
    default: warning
    logs:
      custom_components.watershed: info
  ```

  Then read them at Settings → System → Logs → **Show raw logs** (search `watershed`).

What the lines look like:

- Dry run: `[dry-run] POST /job/schedule/start {'v': 1, 'op': 'run_desc', ...}` (the head's device id shows as `<hidden>`)
- Live: `POST /job/schedule/start -> 200` (any 2xx is accepted; 4xx means refused)
- Runner problems show as warnings, e.g. `runner: no descriptor for zone N: ...` if
  a head can't be read

The panel also shows results on screen: a green or amber line under the zone tiles or
in the zone settings card, e.g. "Seeding off: logged (dry run), the controller is
unchanged."

---

## Now (winter, dry run: nothing is sent)

Checked items were confirmed from the Home Assistant log of Dec 7, 2026.

### Setup
- [x] HACS: update Watershed to v0.22.x, restart Home Assistant.
- [ ] Settings tab → Controller card shows the same version.
- [x] Turn on INFO logging (above).
- [x] Integration options (Settings → Devices & Services → Watershed → Configure):
      **Enable watering control** on, **Dry run** on.
- [ ] Settings tab → Master backup says it has been taken. Download a copy and keep it.

### Panel behaviour
- [ ] Tabs are Yard, Zones, Plan, Restrictions, Conditions, Map editor, Settings, left-aligned,
      and the tab row doesn't move as you switch tabs.
- [ ] Header shows Idle, and Stop all is dimmed.
- [ ] Zones: each tile shows the right shape. Full-circle heads say nothing extra;
      corner and edge heads say "90° arc", "180° arc" and so on.
- [ ] Compare each zone's shape with the Irrigreen app. If they're mirror images, flip
      **Zone shapes** in Settings.
- [ ] Zone 1 shows a 36.5 ft throw warning. Check that zone in the app: if the app
      also shows about 36 ft, the warning is just strict; if it shows less, the
      distance units are off. Tell me which.
- [ ] Leave the Zones tab open for a minute: nothing jumps or flickers when it
      refreshes (every 10 s).
- [ ] Switch Home Assistant between light and dark (your profile → Theme): the panel
      follows. Settings → Appearance can pin it to Dark or Light.
- [ ] On a phone: the HA menu button opens HA's sidebar, Layers folds the map options
      into one button, the arrow at the end of the tabs scrolls to more pages, and the
      map note's × closes it.
- [ ] Change a setting and don't save: an "Unsaved changes" bar stays in view, and
      leaving the page asks first.
- [ ] Sign in as a non-admin user: a view-only note shows and there's no Map editor.
      Tick that user under Configure > People who can make changes: after a few
      seconds the note goes, the Map editor appears, and changes save.

### Restrictions
- [ ] Restrictions → "Start from a template…" → **Basic town template**.
- [ ] Set **Your address** to odd or even.
- [ ] Tap **Level 2**. The header shows "Level 2 (Yellow) · off season" (it's outside
      May–Sep).
- [ ] To preview it in force: click **All year** under Season, then tap Level 2 again.
      Plan → This week shows only your odd or even dates, with runs inside 6–9 PM.
- [ ] Hover over each level: the right-hand panel shows what it does to this week.
- [ ] Edit a level (✎): change hours, save; the rule line updates. Add a test tier,
      then delete it.
- [ ] Put the season back to 05-01 → 09-30 when you're done.

### Plan
- [ ] Plan → Zones: set passes and pass length for each zone, then **Save plan**.
- [ ] Change something without saving and wait a minute: it still says "Unsaved
      changes" and your edit is still there.
- [ ] This week and Today fill in. Runs end at the end of each window.

### Manual runs (dry run)
- [ ] Zones → **Run…** on a zone. Switch between 1/2/3 passes and Minutes; duration,
      finish time and the restriction line all update.
- [ ] With Level 3 in force (season set to All year), the sheet says manual watering
      isn't allowed and offers **Run anyway**. Put the tier back afterwards.
- [x] Start a 1-pass run. The tile switches to Printing with a countdown, and the
      header shows Watering. In the log: `[dry-run] POST /job/schedule/start ...`.
- [x] When it ends (or when you press **Stop all**), the log shows
      `[dry-run] POST /igsprinkler/N/action {'action': 'exit_all'}` and
      `[dry-run] POST /job/exit {}`.
- [ ] That zone's page → In the plan now counts the pass(es).

### Zone settings (dry run)
Zone page → Zone settings: each toggle shows "logged (dry run)" and the log shows
`[dry-run] POST /sprinkler_pref/N {...}`. The values on screen don't change, because
the controller wasn't changed.
- [x] Double coverage
- [x] Seeding (end date is midnight 30 days out)
- [ ] Flow restrictor (asks you to confirm first)

### Scheduled watering (dry run)
- [ ] With no tier in force (or out of season), add a window on Plan → Your own limits
      that starts a few minutes from now, and give one zone 1 pass. Save.
- [ ] At the start of the window, the log shows the runner's
      `[dry-run] POST /job/schedule/start ...`, and the pass is credited on the Plan
      tab afterwards.
- [ ] Remove the test window afterwards.

### Map sources and lining up imagery
- [ ] Settings → Map sources → Add source → ArcGIS / state imagery: paste your state's
      orthoimagery MapServer address, press Check: the name, zoom level and preview
      tile look right. Add it; it becomes a Map chip in the Map editor.
- [ ] Compare: pick a second source and slide the opacity; both stay lined up as you
      pan and zoom.
- [ ] Map editor → Line up photo…: drag the photo and use the arrows until it matches
      located heads; Done, reload the page: the offset is kept for that source only.

### Auto-layout
- [ ] Map editor → Zones: Split shows *watershed (best)*. Auto-layout: every zone fills its
      share of the lawn up to its head's reach, neighbours meet with a thin overlap and
      no dry slivers, and Check coverage shows dry lawn only where no head reaches.
- [ ] With every head's Reach blank, the Throw circles layer shows the same circle on
      every head (the maximum throw in Settings).
- [ ] Where two zones meet beside a building corner, neither reaches over into the
      other's ground (only the thin seam band overlaps).
- [ ] Select a zone in Zones: its Auto-layout outline is shown (Fit shape is a click away).
- [ ] Raise one head's Reach (Heads → Reach) and Auto-layout again: that zone grows,
      its neighbours shrink, nothing else changes.
- [ ] Switch Split to *rays (older)*, Auto-layout, compare; switch back. The choice is kept
      after a reload.
- [ ] Leave one head with no zone number and Auto-layout: its area is hatched grey,
      the note above the map says so, and Check coverage counts it ("unnumbered head").
      Give it a number: the hatched area becomes that zone.
- [ ] Edge overlap: try minimal and 1 ft. At 1 ft, neighbouring zones visibly overlap
      by about a foot along each seam, but never past the lawn edge, into a building or
      past a head's reach.
- [ ] In spring, after watching real runs: if seams show dry streaks, raise Seam
      overlap; if they look soggy, lower it.
- [ ] Optional, on a computer with Node: `node tests/js/layout_battery.js
      custom_components/watershed/frontend/watershed-panel.js 100` and
      `node tests/js/fixed_yards.js custom_components/watershed/frontend/watershed-panel.js`
      both pass (set `OVERLAP=1` in the environment to test with a 1 ft seam overlap;
      in PowerShell: `$env:OVERLAP = "1"`).

### Locating heads
- [ ] Map editor → Heads → Reference points: click two or three fixed points (house
      corners). Select a head → Locate… → Tape measure: enter distances; the sketch
      shows the circles meeting and Move head here moves it.
- [ ] Enter the distances between the reference points; a deliberately wrong head
      reading (add a foot) now shows a warning.
- [ ] RTK mower or receiver: pick its position entity (for a Yarbo, its
      device_tracker), Start recording, drive an X across a head both ways in the
      mower's app, Work it out. Expect "Good" and passes meeting within an inch or two.
- [ ] Handheld receiver (if you build one): hold it still on a head for 20 s; the
      result says "held still".

### Conditions (dry run)
- [ ] Conditions tab → Load standard weather rules: pick your weather entity (and a
      rain gauge if you have one). The rules show live readings in °F, in and mph.
- [ ] Link a mower. While it mows, the header shows **Held · Mowing**, zone tiles say
      Held, and Run… offers only "Run anyway". It clears when the mower docks.
- [ ] Add sensor → pick any binary sensor, make a Stop now rule for one zone, start a
      dry-run timed run on that zone and flip the sensor: the log shows
      `condition ...: stopping zone N` and the run ends.
- [ ] Edit a rule: the purple preview updates as you change the numbers.
- [ ] Export, then Import the file with Replace: the rules come back, mapped to the
      entities you pick. Open the file: no entity ids or zone numbers.
- [ ] Restrictions → Export / Import tiers round-trips; the file has no address setting.
- [ ] Log lines to look for: `condition <name>: holding` / `cleared`, and
      `condition rain_fell: counted {...}` when rain credit applies.

---

## Spring (water on, after the system is de-winterized)

Do these with someone watching the yard. Keep Stop all within reach.

### Go live carefully
- [ ] Integration options: turn **Dry run** off. Header still shows Idle.
- [ ] In the Irrigreen app, turn off the controller's own schedules (Settings tab
      warns if one is still on) so the yard isn't watered twice.

### First runs
- [ ] Run… one zone for **1 pass**. The log shows `POST /job/schedule/start -> 2xx`
      and the head waters its stored shape. If you get 4xx instead, send me the log
      lines.
- [ ] Press **Stop all** mid-run: the head stops within a couple of seconds.
- [ ] Run one pass to the end: the head stops by itself when the time is up.
- [ ] Time one real pass per zone with a stopwatch and put it in Plan → Pass length.
- [ ] Watch a corner or edge head. Does it sweep, drop the spray and swing back, or
      something else? Tell me so the animation matches.
- [ ] Put a few straight-sided cups on one zone for one pass and measure the depth.
      This replaces the ~0.05 in per pass estimate.

### Zone settings, live
- [ ] Toggle Double coverage on one zone; the Irrigreen app shows the change. Toggle
      it back.
- [ ] Turn Seeding on for a zone; the app shows seeding with the same end date. Turn it
      off.
- [ ] Only if a restrictor is really fitted or removed: change Flow restrictor and
      check the head's throw afterwards.

### Scheduled watering, live
- [ ] Set a short window and give a couple of zones 1 pass each. They run in order and
      finish at the window's end, then the Plan tab credits the passes.
- [ ] With a restriction tier in force (in season), the plan only waters on allowed days
      and hours, and Run… respects it.
- [ ] After real rain, the Rain fell rule skips the day and (if set to Counts as
      watered) the Plan tab shows the credited passes.
- [ ] Moisture probe: about a day after a deep soak, note the reading and set the Soil
      wet rule's line to it.

### Deeper control tests (see CONTROL_DESIGN.md)
- [ ] Live play (watering a pattern without saving it to the head).
- [ ] Whether `play` waters the points sent or the stored shape.
- [ ] Leaving the head's editor without saving has no side effects.
- [ ] How long a head waits idle before it retracts.
