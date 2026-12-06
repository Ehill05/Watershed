# Watershed control design (local, in-bounds)

Status: **design + investigation**, Dec 2026. No actuation shipped. Everything here is
to be validated on the live controller in spring (water on) before Watershed issues any
command. Discovered by decompiling the Android app (libGDX + AWS IoT, jadx) and probing
the controller's local HTTP server directly.

## The channel

The app sends every command as a REST envelope -- `{method, path, body}` -- published to
the AWS IoT topic `controller/<id>`. It has no local-HTTP command path of its own. But
the controller's own HTTP server on port 80 accepts those same requests **directly on the
LAN, unauthenticated** (confirmed: empty-body POSTs to `/system_pref`, `/system/set`,
`/system/action` returned 204; a wrong-shape body returned 400, so writes are validated).
This is the in-bounds path: own device, own network, no auth to bypass, no cloud.

## Flash discipline (the governing constraint)

A forum report (and the behaviour we see) says config writes go to flash. So:
- **Runtime operations** -- jobs (`/job/*`), live run state (`device_status.workers`) --
  are RAM, safe to do as often as needed.
- **Config writes** -- `/sprinkler_pref` (shape + settings), schedules, `/system_pref` --
  persist to flash. Use sparingly; never on a fast loop.

Watering control must therefore be built on **runtime jobs, not config writes.**

## Primary design: water by "playing" the head along its path (manual calibrate)

`/job/calibrate/start` takes a **`spline`** -- you hand it a path and the head pops up and
traces it, spraying. That makes it a live head-driving primitive, not a fixed routine.
Driving the head this way writes nothing to flash (the spline lives only in the running
job), so it is safe to use as often as we like.

Watering a zone =
1. `POST /job/calibrate/start` with that zone's coverage path as the `spline` (full throw
   range is available in calibrate, per owner's recollection -- confirm in spring).
2. Drive it: `/job/calibrate/signal(int)` advances/positions the head. Two granularities:
   - **Play the whole spline** = one revolution ~= 0.05" precip (spec: 0.05"/revolution,
     cycle-and-soak). N revolutions -> N x 0.05" depth.
   - **Point-to-point** = step the head and control **dwell** per point for finer precip
     tuning than whole revolutions.
3. Stop: `/job/exit`, or let it stop itself (see heartbeat).

HA owns all watering logic (which zones, when, how much) from weather + sensors; the
controller is just the actuator.

### Heartbeat / fail-safe
Calibrate appears to retract the head after a period with no movement commanded (owner's
recollection). That is a *feature*: HA's control loop becomes a heartbeat -- keep sending
signals and it keeps watering; if HA crashes, drops off the network, or reboots, the head
retracts on its own and watering stops. Design the loop to rely on this.

### MUST NOT confuse (critical)
There are two calibration flows -- the app has both `manual_calibration` and
`auto_calibration` packages. Use the **manual** one:
- **USE `/job/calibrate`** (takes a `spline` = you supply the path) -- manual head driving.
- **AVOID `/job/simple_calibrate`** and **`/job/diagnostic`** -- these are the automatic
  throw-distance detection / per-head measurement (the `auto_calibration` flow, the
  `IGSDiag` data). Firing them to water would be wrong. The `spline` key is the tell: an
  auto-detector does not need a path from you.

### Jobs model
One job runs at a time (`/job/exit` stops "the" job). The 4 `device_status.workers`
(`cmd`/`cmdData`/`desc`) are the parallel head-drivers *within* a job, and are the live
run-state to read for progress (replaces the estimate once we can read it running).

## Fallback: a real on-demand "run now" trigger

If spline-play proves unusable in spring, do NOT fall back to schedule enable/disable:
only 4 schedule slots for 8 zones (can't isolate a zone), "enabled" likely means "active
on its clock" not "run now," and it's a flash write. Instead:

- **Investigate `/system/uid_action` and the bare `/action`** as a possible on-demand
  "run this item now" trigger. Both appeared in the client's path set but are not yet
  decoded. The app surely has a manual test-run; find what it sends.
- Best way to decode it: dynamic capture -- hook the app's publish chokepoint
  (`jd/r.c(topic, payload)`) with Frida and tap the app's run/test button; the exact
  `{method, path, body}` is logged. Can be done in winter (command builds and sends; no
  water flows with the system off).

## Spring validation checklist (before shipping any actuation)

1. `/job/calibrate/start {spline}` sprays at full working pressure and opens the master
   valve (confirm it waters normally, not a reduced calibration trickle).
2. Confirm it is the **manual/spline** calibrate, not auto throw-detect.
3. Decode `calibrate/signal(int)`: does it advance a revolution, set a position, or step a
   point? Can we drive arbitrary point-to-point for dwell control?
4. Measure precipitation per revolution / per dwell (validate ~0.05"/rev).
5. Time the idle-retract so the heartbeat interval is set correctly.
6. Verify `/job/exit` cleanly stops and retracts.
7. Confirm the `spline` format (same angle[/437-turn] + distance point list as the stored
   shape, or a true spline through them).

## Known command map (reference)

- Reads (GET): `/device_status`, `/system/dashboard`, `/system/info`, `/system_pref`,
  `/system/zones_dashboard`, `/job/status`, `/directory`, `/igsprinkler/<n>/shape`,
  `/sprinkler_pref/<n>`.
- Jobs (POST): `/job/calibrate/{start,signal}` (manual, spline),
  `/job/simple_calibrate/signal` + `/job/diagnostic/start` (auto -- avoid for watering),
  `/job/blowout/{start,signal}` (winterization), `/job/exit` (stop), `/job/status`.
- Config writes (POST, flash -- occasional): `/sprinkler_pref/<n>`
  (`CreateSprinklerPreferencesDto`, incl. shape and `aw:{waterAdj, zoneTypes}`),
  `/system/set`, `/system_pref`, schedule DTOs.
- System (POST): `/system/action` (`{"action": "..."}`; known values `clear_credentials`,
  `roll_offline` -- both destructive, NOT watering).
- To decode: `/system/uid_action`, `/action`.
