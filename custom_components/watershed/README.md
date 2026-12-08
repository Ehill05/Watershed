# Watershed — Home Assistant integration

> Not affiliated with Irrigreen, Inc. Independent, community-built; "Irrigreen" denotes compatibility only.

Local-first Home Assistant integration for the Irrigreen Smart Controller 2,
talking to the controller directly over its LAN HTTP API. No cloud account is
needed for the features here.

**Status: read-only (v0.1).** This release gives live visibility — zones,
schedules, run state, diagnostics. Control (starting/stopping zones, the coverage
scheduler, profiles) is the next phase and is validated on live hardware before
it ships. The code contains no command/write calls yet, by design.

## Install (HACS custom repo, or manual)

Manual: copy `custom_components/watershed/` into your Home Assistant
`config/custom_components/` folder and restart Home Assistant.

Then: Settings → Devices & Services → Add Integration → **Watershed**,
and enter the controller's IP (e.g. `192.168.1.50`). Home Assistant must be on
the same network segment as the controller.

## Entities

One device per controller, with:

- **Sensors:** firmware, enabled-zone count, running-zone count, active-schedule
  count, error count, weather-adjust, and a per-zone water-adjust (diagnostic).
- **Binary sensors:** system running, and a per-zone "running".

All update by local polling: every 60 s when idle, every 15 s while a zone waters.

## Architecture

This integration wraps `watershed_core` (vendored here as `model.py` and
`scheduler.py`):

- `model.py` — typed parsing of the controller's local JSON.
- `api.py` — async read-only client over Home Assistant's aiohttp session.
- `coordinator.py` — polls the read endpoints into one snapshot.
- `scheduler.py` — the coverage engine (windows, daily/weekly goals, pass
  tracking). Present and unit-tested, wired into services in the control phase.

## Roadmap

- **Now:** read-only visibility (this release).
- **Spring (validated on live hardware):** command services — timed runs (stop at
  a pass boundary), zone start/stop, the coverage scheduler driving runs within
  watering windows, seeded-zone handling, and profile (zone-shape) swapping — all
  behind fail-closed safety checks and the local passkey where writes need it.
