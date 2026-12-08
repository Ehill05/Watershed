# To verify on real hardware

Open questions that need a check against the live controller before the
behaviour that depends on them is trusted. Each entry says how to check it.

## Rain/freeze sensor input and polarity
- Hardware: Rain Bird WR2 wireless rain/freeze sensor (trips on rain and on cold).
- Controller settings mark sensor input **2** as `rain`, but in `/device_status`
  only input **4** reads `active: true` (seen 2026-12-04 at ~42 °F; state of the
  receiver at the time unknown).
- Unknown: which input the WR2 receiver really reports on, and whether
  `active: true` means *tripped* or *clear*.
- Check: note `/device_status` sensors, change the receiver's state (Bypass button,
  or trip the sensor), reload, and see which entry flips and which way.
- Affects: the Rain/freeze sensor entity and the Yard status line (currently: input
  set up as rain, active = tripped).

## Seeding end-time format (`seedUntil`)
- Resolved from the Dec 2026 capture: toggling seeding in the app writes
  `POST /sprinkler_pref/<n> {"doubleCoverage":...,"seedUntil":<epoch>}`, so `seedUntil`
  is epoch seconds (0 = off). Seed mode raises sweep speed to cut seed washout; it is
  not a separate watering pattern. Still worth a glance that the shown date matches.

## Shape number vs zone number
- `/shape/<n>` is read by zone number; each zone's settings also carry `"shape": 1`.
- Check: once installed, compare zones 2–8's outlines with zone 1. If they're all
  identical, read by the settings' shape number instead.

## Head sweep direction and zero
- Shape angles are measured from the head's mechanical zero; the map assumes
  clockwise unless *Sweep: reversed* is set. Check by lining up a known zone's
  outline on the satellite view.

## Master backup restore (spring)
- Restore must push the master backup's zone settings, shapes and schedules back to
  the controller. Verify on hardware that a restore reproduces the original state
  exactly (compare a fresh read against the backup) before offering it.

## Control phase (spring)
- The command layer is built (`control.py` / `executor.py`) and gated off; the full
  spring checklist lives in **CONTROL_DESIGN.md** (local write takes effect; does
  `action play` run fed RAM points or the stored shape; descriptor source; idle-retract
  timing; precip per rev; force-cancel the editor before save). The flash question is
  resolved from the capture: run_desc / programming / point / action / job-exit are
  runtime (no flash); only `/igsprinkler/<n>/shape` persists.
- What `/device_status` and the dashboard report while a zone is running.

## Shape distance units (micrometres)
- Watershed reads `/shape/<zone>` distances as micrometres. No Irrigreen head throws
  past about 35 ft (80 PSI; 30 ft at 60 PSI), so every zone's *Longest throw* (Zones
  tab) should be at most your maximum throw in Settings; the zone page warns when one
  isn't. A warning on every zone means the unit is wrong, and the ratio of the longest
  throw to your maximum throw is the correction.
- Does a flow restrictor shorten a head's throw, and by how much? Watershed assumes
  every head throws the system maximum and only flags restrictor heads in the map
  editor; if they throw shorter, measure one and enter its Reach.

## Map scale against a known measurement
- With the map editor's ruler, measure something on the satellite imagery whose real
  size you know (a house wall from a plot plan, a driveway, a fence run). Roofs read a
  foot or two longer than the footprint because of the overhang. A clearly different
  reading means the imagery, not Watershed's geometry, is off.

## Auto-fit on the real yard
- Tested only on a synthetic yard (exact heads: shapes recovered to about 1 degree;
  heads off by up to 1.5 ft: about 90% overlap with the true layout). Check that
  the headings it finds match the heads' real startup direction before relying on
  them for anything beyond the map.

## Shape direction (clockwise or counter-clockwise)
- Settings → Zone shapes. Compare a lopsided zone's outline on its Watershed zone
  page with the same zone in the Irrigreen app; a mirror image means the other
  setting. Early fitting suggests most zones fit better reversed, which points to
  counter-clockwise.

## Run progress (spring)
- Progress is estimated from Watershed's own record of past runs (polled every 15 s
  while watering, so end times are to about ±15 s; a run started outside Watershed is
  noticed up to 60 s late), or roughly from the controller's last full run.
  Watch a real run: check `/device_status` workers (`cmdData`, `desc`) and the zones
  dashboard for a revolution or time-remaining field; if one exists, use it instead.
- Check which form `running_zones` / `running_schedules` take while running (the
  run log accepts plain numbers or objects with a `zone` field).

## Local control channel (found Dec 2026, from the Android app + direct probing)

Commands normally reach the controller through Irrigreen's cloud as REST requests
(method, path, body). The controller's local
HTTP server on port 80 accepts the same requests directly on the LAN, unauthenticated.
This is the in-bounds local control path (own device, own network, no auth to bypass).

Confirmed command map (method + path), from observed requests and direct probing:
- Reads (GET): `/device_status`, `/system/dashboard`, `/system/info`, `/system_pref`,
  `/system/zones_dashboard`, `/job/status`, `/directory`.
- System writes (POST): `/system/action` (body `{"action":"..."}`; only known values
  are `clear_credentials` and `roll_offline`, both destructive -- NOT watering),
  `/system/set`, `/system_pref`, `/system/setup/<n>`.
- Jobs (POST): corrected by the Dec 2026 dynamic capture -- running a zone is **not**
  the calibrate job. Run-now is `POST /job/schedule/start` with `{op:"run_desc",...}`;
  live play is `/job/programming/start` (goto_point) + `/igsprinkler/<n>/point` +
  `/igsprinkler/<n>/action {play|rotate_stop|exit_all}`; stop is `/job/exit`. The
  calibrate/diagnostic jobs are head throw-measurement, not watering. Full captured
  command map and bodies are in **CONTROL_DESIGN.md**.

Probe results against the live controller (water off):
- Empty-body `POST {}` to `/system_pref`, `/system/set`, `/system/action` all returned
  **204** and changed nothing (dashboard intact) -- the server accepts POST and treats
  an empty body as a no-op.
- Posting the full `GET /system_pref` body back verbatim returned **400** -- the POST
  write schema differs from the GET read view (the app's `/system_pref` write takes a
  `Df.l` object or a list, not the whole prefs object). So writes are validated, not
  blind-accepted (reassuring for brick risk), and a real write needs the correct body.
- The exact well-formed bodies are now captured (the app's own `run_desc` / play /
  point / shape payloads, reproduced in `control.py` and asserted in
  `tests/test_control.py`). What remains unproven is that the identical POST to the
  controller's local `:80` takes effect the same way the MQTT-relayed one does -- a
  benign change-then-restore round-trip with read-back, in spring (checklist in
  CONTROL_DESIGN.md). The control layer is built and wired but gated off until then.

Live-run telemetry for the progress feature:
- `/device_status` has a `workers` array (4 entries), each `{cmd, cmdData, desc}`, all
  `"none"` when idle. These populate while running -- this is the real run state to read
  in spring instead of estimating (and 4 workers suggests several heads can run at once).
- `/device_status` also has `masterValves` (active/current/peakCurrent) and `sensors`
  (active/pulses).

Sensor mapping (still to resolve, see the rain-sensor entry above):
- `system_pref.sensors` is an array; index 1 (the 2nd) reads `{"type":"rain"}`, matching
  "input 2 is rain" in settings. But `/device_status.sensors` shows the **4th** entry
  `active:true`. Config says input 2, live flag says input 4 -- reconcile on a real trip.

Controller facts from `/system/info` (useful, non-sensitive):
- `setups: 2`, `per_setup: 8` sprinklers / 6 valves -> up to 16 digital zones across 2
  setups; `schedules: 4` max; sprinkler `points: 50` / `revolutions: 50` (matches
  Watershed's 50-point cap); valve `runtime: 240` min max; 2 ultrasonic flow meters.
- `debug_lock: 0` -- the chip's debug interface is NOT locked (a flash dump would be
  possible if ever needed; not needed now that local HTTP control works).
- `battery: "0.0"` -- the RTC backup cells (BT1, 2x AAA) read zero; may be depleted.
  Check if the controller ever loses time across a power blip.

## Zone settings writes
- Local, all `POST /sprinkler_pref/<n>`:
  - Double coverage + Seeding: `{"v":1,"doubleCoverage":bool,"seedUntil":epoch}` (captured;
    seeding ends at local midnight 30 days out).
  - Flow restrictor: `{"v":1,"hasFlowRestrictor":bool,"cal":null}` (the official app
    sends a null calibration with it).
- Water adjust: set through Irrigreen's cloud, not the controller. Not done locally.
- Plant / soil / sun: only written as part of the full zone record sent when a head is
  set up; that record also resets start angle, shape and double coverage, so Watershed
  does not send it.
- Check in spring (live): each toggle shows up in the Irrigreen app, and the flow
  restrictor change doesn't disturb the head's throw.

## Locating heads (tape and Yarbo) on the real yard
- Tape: with three reference points and the distances between them entered, the
  "Readings agree to within" figure should stay under an inch or two. A bigger
  figure means one reading is off.
- RTK devices: which attribute an integration uses for RTK fix (Watershed looks for
  names containing fix, rtk, quality or solution, or you pick a separate status
  sensor) and which value means fixed. Check the chips under "Use points where ...
  is" after a recording. Yarbo is the first one to check.
- How often the position updates (a Yarbo is expected to report about 1-2 times a
  second while its app is open) and whether it reports an accuracy attribute
  (gps_accuracy, accuracy, horizontal_accuracy and similar are read).
- The learned antenna offset should come out the same (within an inch) on
  different heads.

## Where zone shapes are stored (flash wear)
Shapes are written to `/igsprinkler/<zone>/shape`, an address per head, so each head may
keep its own copy. If so, each head's memory wears separately; if the controller holds
them all, they share one chip. Until this is known, the shape-swap limit
(`MAX_SHAPE_WRITES_PER_DAY` in executor.py) counts writes for the whole controller.
- [ ] Find out whether a head keeps its shape when moved to another terminal, or after
      the controller is replaced or reset (the shape travelling with the head means it
      is stored on the head).
