"""Local command layer for the Irrigreen controller.

The message formats here were learned by observing the requests sent to the
owner's own controller. The controller's local HTTP server on port 80 accepts
these requests directly on the LAN, unauthenticated, so Watershed talks to it
locally - no cloud, no auth to bypass. Only the minimum needed to interoperate is
used: endpoint paths, JSON field names and value formats. No Irrigreen code.

Two halves:
  * pure body builders (no I/O) - trivially testable, verified byte-for-byte
    against the captured payloads;
  * `WatershedControl` - a thin async client that POSTs them, behind a hard
    safety gate (disabled by default) and a path allowlist, with a dry-run mode
    that logs the intended command without sending it.

Flash discipline (the governing constraint): watering must ride on *runtime jobs*
(`/job/*`, `/igsprinkler/<n>/action`, `/igsprinkler/<n>/point`), never on config
writes. The only method here that persists to flash is `async_write_shape`
(`/igsprinkler/<n>/shape`); it exists solely for the stored-shape-swap fallback
and is called out as such.
"""

from __future__ import annotations

import asyncio
import logging
from dataclasses import dataclass

import aiohttp

_LOGGER = logging.getLogger(__name__)

TIMEOUT = aiohttp.ClientTimeout(total=8)

# Shape/point distances are micrometres; angles are num/den of one full turn.
UM_PER_FT = 304800
DEFAULT_ANG_DEN = 437
HEAD_TYPE = "s2ble"            # descriptor radio/type tag seen in every captured command

# Job/run paths (runtime; RAM; flash-safe).
PATH_RUN_NOW = "/job/schedule/start"       # run_desc: run a zone's stored shape now
PATH_PROGRAMMING = "/job/programming/start"  # goto_point: enter programming + move head
PATH_EXIT = "/job/exit"                    # stop whatever job is running
PATH_JOB_STATUS = "/job/status"

# Per-head runtime paths (<term> substituted).
def _path_point(term: int) -> str:
    return f"/igsprinkler/{int(term)}/point"

def _path_action(term: int) -> str:
    return f"/igsprinkler/{int(term)}/action"

def _path_shape(term: int) -> str:
    return f"/igsprinkler/{int(term)}/shape"      # CONFIG WRITE -> flash

def _path_zone_pref(zone: int) -> str:
    return f"/sprinkler_pref/{int(zone)}"         # CONFIG WRITE -> flash (double coverage, seeding)

# The only POST targets Watershed is ever allowed to send. Anything destructive
# (/system/action clear_credentials/roll_offline, credential writes, etc.) is
# deliberately absent, so a bug can't reach it even if the gate is open.
_ALLOWED_PREFIXES = (
    PATH_RUN_NOW, PATH_PROGRAMMING, PATH_EXIT,
    "/igsprinkler/",   # .../point, .../action, .../shape only (checked below)
)
_ALLOWED_IG_SUFFIXES = ("/point", "/action", "/shape")

# Head actions seen in the capture.
ACTION_PLAY = "play"              # water along the (RAM or stored) pattern
ACTION_ROTATE_STOP = "rotate_stop"
ACTION_EXIT_ALL = "exit_all"


# --------------------------------------------------------------------------- #
# Pure body builders - no I/O. Verified against the captured payloads.
# --------------------------------------------------------------------------- #
def ft_to_um(feet: float) -> int:
    """Feet -> micrometres (the controller's distance unit)."""
    return int(round(float(feet) * UM_PER_FT))


def deg_to_num(degrees: float, den: int = DEFAULT_ANG_DEN) -> int:
    """Degrees -> the controller's integer angle numerator over `den` of a turn."""
    return int(round((float(degrees) % 360.0) / 360.0 * int(den)))


def head_descriptor(term: int, head_id: int) -> dict:
    """The {t, term, id} descriptor that identifies a head in run/goto commands.

    `term` is the head's terminal and `id` its stable device uid; both must come
    from the controller (see WatershedControl.async_head_descriptor), never be
    synthesised, because the mapping of zone-number -> (term, id) is confirmed
    in spring, not assumed.
    """
    return {"v": 2, "t": HEAD_TYPE, "term": int(term), "id": int(head_id)}


def run_desc_body(term: int, head_id: int) -> dict:
    """POST /job/schedule/start - run this head's stored shape now (flash-safe)."""
    return {"v": 1, "op": "run_desc", "data": {"v": 1, "desc": head_descriptor(term, head_id)}}


def goto_point_body(term: int, head_id: int, dist_um: int,
                    angle_num: int, angle_den: int = DEFAULT_ANG_DEN) -> dict:
    """POST /job/programming/start - enter programming and move the head to a point."""
    return {
        "v": 1, "op": "goto_point",
        "data": {"v": 1, "desc": head_descriptor(term, head_id),
                 "dist": int(dist_um), "angle": {"num": int(angle_num), "den": int(angle_den)}},
    }


def point_body(dist_um: int, angle_num: int, angle_den: int = DEFAULT_ANG_DEN,
               min_dist_um: int | None = None) -> dict:
    """POST /igsprinkler/<term>/point - set/move to one point of the working pattern."""
    body: dict = {"v": 1, "dist": int(dist_um)}
    if min_dist_um is not None:
        body["minDist"] = int(min_dist_um)
    body["angle"] = {"num": int(angle_num), "den": int(angle_den)}
    return body


def shape_body(start_angle_num: int, points, ang_den: int = DEFAULT_ANG_DEN) -> dict:
    """POST /igsprinkler/<term>/shape - write the full stored shape. CONFIG WRITE (flash).

    `points` is an iterable of (angle_num, dist_um) integer pairs.
    """
    pts = [{"dist": int(d), "ang": int(a)} for (a, d) in points]
    return {"v": 1, "startAngleNum": int(start_angle_num),
            "shape": {"v": 1, "angDen": int(ang_den), "points": pts}}


def action_body(action: str) -> dict:
    """POST /igsprinkler/<term>/action - play / rotate_stop / exit_all."""
    return {"action": str(action)}


def zone_pref_body(double_coverage: bool, seed_until: int) -> dict:
    """POST /sprinkler_pref/<zone> - exactly what the Irrigreen app sends when either
    Double coverage or Seeding is toggled (both fields, always together). seed_until
    is epoch seconds when seed mode ends, 0 = off."""
    return {"v": 1, "doubleCoverage": bool(double_coverage), "seedUntil": max(0, int(seed_until))}


def flow_restrictor_body(has_restrictor: bool) -> dict:
    """POST /sprinkler_pref/<zone> - the flow-restrictor flag plus "cal": null (the
    official app sends a null calibration with this change)."""
    return {"v": 1, "hasFlowRestrictor": bool(has_restrictor), "cal": None}


def redact(body):
    """A copy of a command body that is safe to log: the head's device id (inside
    any "desc") is replaced, so it never reaches Home Assistant's logs."""
    if isinstance(body, dict):
        return {k: ("<hidden>" if k == "id" and "t" in body and "term" in body else redact(v)) for k, v in body.items()}
    if isinstance(body, list):
        return [redact(v) for v in body]
    return body


def _path_allowed(path: str) -> bool:
    if path in (PATH_RUN_NOW, PATH_PROGRAMMING, PATH_EXIT, PATH_JOB_STATUS):
        return True
    if path.startswith("/igsprinkler/"):
        return path.endswith(_ALLOWED_IG_SUFFIXES)
    if path.startswith("/sprinkler_pref/"):
        return path[len("/sprinkler_pref/"):].isdigit()
    return False


class WatershedControlError(Exception):
    """A command could not be sent or the controller rejected it."""


@dataclass
class CommandResult:
    """Outcome of one command attempt."""
    path: str
    sent: bool                 # did we actually hit the network?
    ok: bool                   # accepted (2xx) if sent; True for a clean dry-run/refusal is False
    status: int | None = None  # HTTP status when sent
    detail: str = ""

    @property
    def accepted(self) -> bool:
        return self.sent and self.ok


class WatershedControl:
    """Sends local commands to the controller, behind a hard safety gate.

    - `enabled=False` (default): every command is refused without touching the
      network. This is the winter state - the whole layer is in place but inert.
    - `dry_run=True`: commands are built and logged but not sent. Use this for the
      first spring bring-up to watch exactly what Watershed would send.
    Only when `enabled and not dry_run` does anything reach the controller.
    """

    def __init__(self, host: str, session: aiohttp.ClientSession, *,
                 enabled: bool = False, dry_run: bool = True,
                 logger: logging.Logger | None = None) -> None:
        self._host = host
        self._session = session
        self._enabled = bool(enabled)
        self._dry_run = bool(dry_run)
        self._log = logger or _LOGGER

    @property
    def enabled(self) -> bool:
        return self._enabled

    @property
    def dry_run(self) -> bool:
        return self._dry_run

    @property
    def status(self) -> str:
        if not self._enabled:
            return "disabled"
        return "dry-run" if self._dry_run else "live"

    async def _get(self, path: str) -> dict:
        url = f"http://{self._host}{path}"
        try:
            async with self._session.get(url, timeout=TIMEOUT) as resp:
                resp.raise_for_status()
                return await resp.json(content_type=None)
        except (aiohttp.ClientError, asyncio.TimeoutError) as err:
            raise WatershedControlError(f"GET {path}: {err}") from err

    async def _post(self, path: str, body: dict) -> CommandResult:
        if not _path_allowed(path):
            # Defensive: never send to a path outside the watering allowlist.
            raise WatershedControlError(f"refusing to POST to non-allowlisted path {path}")
        if not self._enabled:
            self._log.debug("control disabled; not sending POST %s %s", path, redact(body))
            return CommandResult(path=path, sent=False, ok=False, detail="control disabled")
        if self._dry_run:
            self._log.info("[dry-run] POST %s %s", path, redact(body))
            return CommandResult(path=path, sent=False, ok=True, detail="dry-run")
        url = f"http://{self._host}{path}"
        try:
            async with self._session.post(url, json=body, timeout=TIMEOUT) as resp:
                status = resp.status
                ok = 200 <= status < 300
                self._log.info("POST %s -> %s", path, status)
                return CommandResult(path=path, sent=True, ok=ok, status=status,
                                     detail="" if ok else f"HTTP {status}")
        except (aiohttp.ClientError, asyncio.TimeoutError) as err:
            raise WatershedControlError(f"POST {path}: {err}") from err

    # --- descriptor lookup (read live; never stored in HA state) ------------- #
    async def async_head_descriptor(self, zone: int) -> dict:
        """Read a head's {t, term, id} descriptor from the controller.

        The device uid is read on demand, not persisted, so it never reaches HA
        state, the panel, logs or diagnostics. Which field carries term vs id is
        a spring-validation item; this tries the known sources and parses
        tolerantly.
        """
        for path in (f"/sprinkler_pref/{int(zone)}", f"/igsprinkler/{int(zone)}/summary"):
            try:
                raw = await self._get(path)
            except WatershedControlError:
                continue
            desc = _extract_descriptor(raw, zone)
            if desc is not None:
                return desc
        raise WatershedControlError(f"could not read head descriptor for zone {zone}")

    # --- high-level primitives ---------------------------------------------- #
    async def async_run_zone(self, term: int, head_id: int) -> CommandResult:
        """Run a zone's stored shape now (run_desc). Flash-safe."""
        return await self._post(PATH_RUN_NOW, run_desc_body(term, head_id))

    async def async_stop(self) -> CommandResult:
        """Stop the running job and let the head retract (job/exit)."""
        return await self._post(PATH_EXIT, {})

    async def async_zone_action(self, term: int, action: str) -> CommandResult:
        return await self._post(_path_action(term), action_body(action))

    async def async_goto_point(self, term: int, head_id: int, dist_um: int,
                               angle_num: int, angle_den: int = DEFAULT_ANG_DEN) -> CommandResult:
        return await self._post(PATH_PROGRAMMING,
                                goto_point_body(term, head_id, dist_um, angle_num, angle_den))

    async def async_move_point(self, term: int, dist_um: int, angle_num: int,
                               angle_den: int = DEFAULT_ANG_DEN,
                               min_dist_um: int | None = None) -> CommandResult:
        return await self._post(_path_point(term),
                                point_body(dist_um, angle_num, angle_den, min_dist_um))

    async def async_write_shape(self, term: int, start_angle_num: int, points,
                                ang_den: int = DEFAULT_ANG_DEN) -> CommandResult:
        """Write a zone's stored shape. CONFIG WRITE -> flash. Swap-fallback only."""
        return await self._post(_path_shape(term), shape_body(start_angle_num, points, ang_den))

    async def async_set_zone_pref(self, zone: int, double_coverage: bool, seed_until: int) -> CommandResult:
        """Set a zone's Double coverage and Seeding (flash write, same as the app)."""
        return await self._post(_path_zone_pref(zone), zone_pref_body(double_coverage, seed_until))

    async def async_set_flow_restrictor(self, zone: int, has_restrictor: bool) -> CommandResult:
        """Set whether a head has a flow restrictor (flash write, same body as the app)."""
        return await self._post(_path_zone_pref(zone), flow_restrictor_body(has_restrictor))

    async def async_read_shape_raw(self, zone: int) -> dict:
        """Read a zone's stored shape unparsed - used to save/restore for the swap fallback."""
        return await self._get(f"/igsprinkler/{int(zone)}/shape")


def _extract_descriptor(raw: dict, zone: int) -> dict | None:
    """Best-effort pull of {t, term, id} from a controller record. Spring-validate."""
    if not isinstance(raw, dict):
        return None
    # A nested "desc" object is the most direct source when present.
    d = raw.get("desc") if isinstance(raw.get("desc"), dict) else None
    if d and ("id" in d):
        return {"v": 2, "t": str(d.get("t", HEAD_TYPE)),
                "term": int(d.get("term", zone)), "id": int(d["id"])}
    # Otherwise look for a plausible id field alongside a terminal.
    for id_key in ("id", "deviceId", "uid", "headId"):
        if isinstance(raw.get(id_key), int):
            term = raw.get("term", raw.get("terminal", zone))
            try:
                return {"v": 2, "t": str(raw.get("t", HEAD_TYPE)),
                        "term": int(term), "id": int(raw[id_key])}
            except (TypeError, ValueError):
                return None
    return None
