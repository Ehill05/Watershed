# Watershed control design (local, in-bounds)

Status: **commands captured, layer built, actuation gated off.** Dec 2026. The
command layer (`control.py`) and watering executor (`executor.py`) are in the repo
but ship inert: control only reaches the controller when the user opts in via the
integration's options, and defaults to dry-run (build + log, never send) even then.
Nothing has watered yet; the spring checklist below is the gate before going live.

How we got the commands: by observing the requests sent to the owner's own controller
while using the official app (water off). Only what's needed to interoperate is kept:
endpoint paths, JSON field names and value formats. `control.py` builds those bodies
itself and the tests assert them. No Irrigreen code, assets or text are included.

## The channel

Commands are REST requests -- `{method, path, body}` -- that normally travel to the
controller through Irrigreen's cloud. But the controller's own HTTP server on port 80 accepts those same requests **directly
on the LAN, unauthenticated** (confirmed: empty-body POSTs returned 204; a wrong-shape
body returned 400, so writes are validated). So Watershed sends the same request formats
to `http://<controller>/...` -- own device, own network, no auth to bypass, no cloud.

## Flash discipline (the governing constraint)

Config writes persist to flash; runtime jobs do not. So watering rides on runtime
jobs only:
- **Runtime (RAM, flash-safe, use freely):** `/job/schedule/start` (run_desc),
  `/job/programming/start` (goto_point), `/igsprinkler/<n>/point`,
  `/igsprinkler/<n>/action` (play / rotate_stop / exit_all), `/job/exit`.
- **Config write (flash, occasional only):** `/igsprinkler/<n>/shape`. This is the
  *only* flash write Watershed makes, and only in the stored-shape-swap fallback.

The editor caveat: the app POSTs `/igsprinkler/<n>/shape` on every editor exit, even
when nothing changed (two identical shape writes seen in one capture), and offers no
cancel. So each trip through the app's shape editor is one flash write. Watershed can
avoid that entirely -- it never needs a shape write to water (see mechanisms below).
A shape write is thousands-of-cycles-cheap anyway; the thing to avoid is writing shape
on a per-run loop, which we don't.

## The three mechanisms (all captured, confirmed as the app's own commands)

### 1. Run-now (`run_desc`) -- primary simple run, flash-free
```
POST /job/schedule/start
{"v":1,"op":"run_desc","data":{"v":1,"desc":{"v":2,"t":"s2ble","term":<t>,"id":<id>}}}
```
Runs the head's **stored** shape now. A runtime job, no flash. The simplest and most
certain path; `executor.Strategy.RUN_DESC`, the default. Stop with `POST /job/exit {}`.

### 2. Live play of a supplied pattern -- PRIMARY once validated, flash-free
```
POST /job/programming/start  {"op":"goto_point","data":{"desc":{...},"dist":<um>,"angle":{"num":<n>,"den":437}}}
POST /igsprinkler/<t>/point  {"dist":<um>,"angle":{"num":<n>,"den":437}}      (x N, the rest of the pattern)
POST /igsprinkler/<t>/action {"action":"play"}                               (water along it)
POST /igsprinkler/<t>/action {"action":"rotate_stop"}  then  {"action":"exit_all"}  then  POST /job/exit {}
```
Programming mode builds a working pattern in RAM and `play` waters along it. If `play`
consumes the fed RAM points (not the stored shape), this is **arbitrary pattern load
with zero flash** -- the route to "water only the seeded areas" and any load-a-pattern-
in-and-out feature, with no editor trip and no flash write. `executor.Strategy.LIVE_PLAY`.
The one open question is exactly that: does `play` run the fed points or the stored
shape? (Spring test 2 below.)

### 3. Stored-shape swap -- backup for #2, costs flash
Read + save the stored shape, `POST /igsprinkler/<t>/shape` the pattern, `run_desc`,
then write the original shape back. Two flash writes per swap, so it takes a back seat
-- used only if live-play (#2) turns out to run the stored shape rather than the fed
points. `executor.Strategy.SWAP_SHAPE`.

> **Warning: flash wear.** The controller stores shapes in flash memory, which wears out
> with repeated writes. Each swap writes it twice, so 12 passes a night would be about
> 8,700 writes a year. Don't make this the everyday method. The executor allows at most
> `MAX_SHAPE_WRITES_PER_DAY` (10, so 5 swaps) real writes a day for the whole controller,
> across all zones, logs a warning the first
> time it swaps, and refuses further swaps that day with an error. Dry runs don't count.

## Fail-safe

Every executor zone-run ends in a stop (`action exit_all` + `/job/exit`), and the loop
checks `should_stop()` between steps, so an abort or an exception leaves nothing running.
This complements the controller's own idle-retract (the head retracts if no movement is
commanded for a while, per owner's recollection -- time it in spring): a dropped HA
process stops watering on its own. HA owns all watering logic (which zones, when, how
much) from weather + sensors + the coverage scheduler; the controller is the actuator.

## Units (confirmed by the capture)

- Distance: micrometres. `UM_PER_FT = 304800`. (`ft_to_um`/throw in `control.py`.)
- Angle: integer `num` over `den`, `den = 437` of one full turn (~0.82 deg/unit).
  (`deg_to_num`.) Shape points are `{"dist":<um>,"ang":<num>}`.
- Head descriptor: `{"v":2,"t":"s2ble","term":<terminal>,"id":<device uid>}`. The uid
  must be **read from the controller** per zone (`async_head_descriptor`), never
  synthesised; it is read on demand and never stored in HA state, logs or the panel.

## Seeding (separate from patterns)

`seedUntil` (+ `doubleCoverage`) in `/sprinkler_pref/<n>` is Irrigreen's own per-zone
seed mode: it **raises sweep speed to reduce seed washout**, not a different pattern.
It's a set-once config write (flash). So "treat these zones gently until spring" is
served by `seedUntil`; "water only the seeded areas" is the pattern-swap job (#2/#3).

## Spring validation checklist (before clearing dry-run)

1. **Local write takes effect.** A well-formed `run_desc` to the controller's `:80`
   actually starts the zone at full working pressure (the MQTT path is proven; confirm
   the identical local POST does too). Round-trip a benign one and read `/job/status`
   + `/device_status`.
2. **Does `action play` run the fed RAM points or the stored shape?** In programming
   mode feed a couple of points that differ from the stored shape, `play`, and watch
   which it waters. Points -> mechanism 2 is the real no-flash pattern loader; stored
   shape -> fall back to mechanism 3. **This decision selects the default strategy.**
3. **Descriptor source.** Confirm which read supplies `term` and `id` per zone
   (`/sprinkler_pref/<n>` vs `/igsprinkler/<n>/summary`); fix `_extract_descriptor` keys.
4. **Idle-retract timing** -- so the heartbeat/duration and fail-safe assumptions hold.
5. **`/job/exit` + `exit_all`** cleanly stop and retract.
6. **Precipitation** per revolution / per dwell (validate the ~0.05 in/rev assumption).
7. **Force-cancel the editor before save?** The app always saves shape on exit. Test
   whether entering programming/editor and leaving via `exit_all`/`/job/exit` *without*
   a `/igsprinkler/<n>/shape` write leaves the stored shape untouched (no deleterious
   effect). If so, Watershed can read/preview/adjust live with zero flash and only ever
   write shape on a deliberate save -- the clean answer if mechanism 2 doesn't pan out.

## Known command map (reference, from the capture)

- **Run now (runtime):** `POST /job/schedule/start` `{op:"run_desc",data:{desc}}`.
- **Programming (runtime):** `POST /job/programming/start` `{op:"goto_point",data:{desc,dist,angle}}`.
- **Per-head (runtime):** `POST /igsprinkler/<n>/point` `{dist,[minDist,]angle}`;
  `POST /igsprinkler/<n>/action` `{action: play|rotate_stop|exit_all}`.
- **Per-head (config, flash):** `POST /igsprinkler/<n>/shape`
  `{startAngleNum,shape:{angDen,points:[{dist,ang}]}}`.
- **Stop (runtime):** `POST /job/exit {}`. Status: `GET /job/status`.
- **Reads (GET):** `/device_status`, `/system/dashboard`, `/system/zones_dashboard`,
  `/system/info`, `/system_pref`, `/system/schedules`, `/schedule_pref/<n>`, `/directory`,
  `/sprinkler_pref/<n>`, `/igsprinkler/<n>/{summary,object,config,position/0,shape,point}`,
  `/valve/<n>/{summary,mvsummary}`, `/ping`.
- **Also seen (config writes, flash -- not watering):** `/sprinkler_pref/<n>`
  (`doubleCoverage`, `seedUntil`), `/schedule_pref/<n>` (`{v,enabled}`), `/system_pref`,
  `/system/setup/<n>`.
- **Destructive (never send):** `/system/action` `clear_credentials` / `roll_offline`.
