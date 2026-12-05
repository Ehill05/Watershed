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
- Check: turn seeding on for one zone in the Irrigreen app, refresh, read the value,
  turn it off again. Currently shown as a date if it looks like epoch seconds.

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
- Whether start/stop commands write to the controller's flash (a forum report says
  writes go straight to flash). Keep commands to start/stop only and measure before
  relying on frequent use.
- What `/device_status` and the dashboard report while a zone is running.

## Shape distance units (micrometres)
- Watershed reads `/shape/<zone>` distances as micrometres. Irrigreen heads throw
  5-30 ft, so every zone's *Longest throw* (Zones tab) should be 30 ft or less; the
  zone page warns when one isn't. A warning on every zone means the unit is wrong,
  and the ratio to 30 ft is the correction.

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
- Progress is estimated from Watershed's own record of past runs (polled every 30 s,
  so times are to about ±30 s), or roughly from the controller's last full run.
  Watch a real run: check `/device_status` workers (`cmdData`, `desc`) and the zones
  dashboard for a revolution or time-remaining field; if one exists, use it instead.
- Check which form `running_zones` / `running_schedules` take while running (the
  run log accepts plain numbers or objects with a `zone` field).
