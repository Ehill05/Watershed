"""Master backup of the controller's original zones and settings.

The first time Watershed connects to a controller that has no master backup, it
reads everything it can (system info, zones, schedules, numbering, system
settings, dashboard, and each zone's settings and stored shape) and saves it once.

Rules:
- Written exactly once per controller. There is no code path that overwrites,
  edits or deletes it; it also survives removing the integration.
- Saved in Home Assistant's private storage (file readable only by HA).
- Never logged, never sent to the panel except as a summary, never included in
  entity state. Admins can download it from the panel.
- Wi-Fi network names are stripped (not needed to restore zones or settings).
- Only saved when every required read succeeded; a partial capture is retried
  later rather than stored.

Restoring it to the controller arrives with the control phase; until then
Watershed never writes to the controller, so there is nothing to revert there.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
from datetime import timedelta
from typing import Any

from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers.storage import Store
from homeassistant.util import dt as dt_util

from .const import DOMAIN

_LOGGER = logging.getLogger(__name__)

BACKUP_VERSION = 1
RETRY_AFTER = timedelta(minutes=15)
PAUSE_S = 0.3                     # between reads, to stay gentle on the controller

SYSTEM_PATHS = [
    "/system/info", "/system/dashboard", "/system/zones_dashboard", "/system/schedules",
    "/system/numbering", "/system_pref", "/device_status",
]
OPTIONAL_PATHS = ["/valve/1/summary", "/valve/1/mvsummary"]
# keys removed wherever they appear (network names; not needed for a restore)
_STRIP_KEYS = {"netSSID", "network", "networks", "ssid", "password", "passkey"}


def _strip(value: Any) -> Any:
    if isinstance(value, dict):
        return {k: _strip(v) for k, v in value.items() if k not in _STRIP_KEYS}
    if isinstance(value, list):
        return [_strip(v) for v in value]
    return value


def _store(hass: HomeAssistant, controller_id: str) -> Store:
    return Store(hass, BACKUP_VERSION, f"{DOMAIN}_master_backup_{controller_id}", private=True)


async def async_load_master(hass: HomeAssistant, controller_id: str) -> dict[str, Any] | None:
    data = await _store(hass, controller_id).async_load()
    return data if isinstance(data, dict) and data.get("data") else None


def summarize(backup: dict[str, Any] | None) -> dict[str, Any]:
    """What the panel may show: dates and counts only, no raw settings."""
    if not backup:
        return {"exists": False}
    data = backup.get("data", {})
    zones = data.get("/system/zones_dashboard", {}).get("enabled_zones", []) or []
    scheds = [s for s in (data.get("/system/schedules", {}).get("schedules", []) or []) if not s.get("deleted")]
    return {
        "exists": True,
        "captured_at": backup.get("captured_at"),
        "firmware": backup.get("firmware"),
        "zones": len(zones),
        "zone_settings": sum(1 for k in data if k.startswith("/sprinkler_pref/")),
        "zone_shapes": sum(1 for k in data if k.startswith("/shape/")),
        "schedules": len(scheds),
        "sha256": backup.get("sha256", "")[:12],
    }


class MasterBackup:
    """Ensures one master backup exists per controller; retries until it does."""

    def __init__(self, hass: HomeAssistant, coordinator) -> None:
        self.hass = hass
        self.coordinator = coordinator
        self._done = False
        self._running = False
        self._last_try = None

    async def async_start(self) -> None:
        if await async_load_master(self.hass, self.coordinator.controller_id):
            self._done = True
            return
        self.coordinator.async_add_listener(self._on_update)
        self.hass.async_create_task(self._attempt())

    @callback
    def _on_update(self) -> None:
        if self._done or self._running:
            return
        if self._last_try and dt_util.utcnow() - self._last_try < RETRY_AFTER:
            return
        self.hass.async_create_task(self._attempt())

    async def _attempt(self) -> None:
        if self._done or self._running:
            return
        self._running = True
        self._last_try = dt_util.utcnow()
        try:
            await self._attempt_inner()
        except Exception:  # noqa: BLE001
            _LOGGER.warning("Watershed master backup attempt failed; will retry in %s", RETRY_AFTER)
        finally:
            self._running = False

    async def _attempt_inner(self) -> None:
        cid = self.coordinator.controller_id
        store = _store(self.hass, cid)
        if await async_load_master(self.hass, cid):      # never overwrite
            self._done = True
            return
        data = await self._capture()
        if data is None:
            _LOGGER.info("Watershed master backup not complete yet; will retry in %s", RETRY_AFTER)
            return
        blob = json.dumps(data, sort_keys=True, separators=(",", ":"))
        info = data.get("/system/info", {}).get("controller", {}) or {}
        backup = {
            "kind": "watershed_master_backup",
            "captured_at": dt_util.utcnow().isoformat(),
            "controller_id": cid,
            "firmware": info.get("version"),
            "watershed_backup_version": BACKUP_VERSION,
            "sha256": hashlib.sha256(blob.encode()).hexdigest(),
            "data": data,
        }
        if await async_load_master(self.hass, cid):      # re-check right before the one write
            self._done = True
            return
        await store.async_save(backup)
        self._done = True
        _LOGGER.info("Watershed master backup saved (%d reads)", len(data))

    async def _read(self, path: str) -> Any:
        """One read; any failure (network, bad JSON, unexpected reply) counts as failed."""
        try:
            return _strip(await self.coordinator.api.async_get_raw(path))
        except Exception:  # noqa: BLE001 - a failed read must never crash the backup task
            return None

    async def _capture(self) -> dict[str, Any] | None:
        out: dict[str, Any] = {}
        for path in SYSTEM_PATHS:
            out[path] = await self._read(path)
            if not isinstance(out[path], dict):
                return None                                  # required read failed: retry later
            await asyncio.sleep(PAUSE_S)
        zones = [z.get("zone") for z in out["/system/zones_dashboard"].get("enabled_zones", []) or []]
        for n in zones:
            if not isinstance(n, int) or not 1 <= n <= 16:
                continue
            for path in (f"/sprinkler_pref/{n}", f"/shape/{n}"):
                out[path] = await self._read(path)
                if not isinstance(out[path], dict):
                    return None
                await asyncio.sleep(PAUSE_S)
        for path in OPTIONAL_PATHS:
            val = await self._read(path)
            if isinstance(val, dict):
                out[path] = val
            await asyncio.sleep(PAUSE_S)
        return out
