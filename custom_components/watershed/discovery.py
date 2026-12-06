"""Find the controller on the LAN by its id, wherever DHCP put it.

The controller's IP can move (DHCP reassignment, a reboot, another device taking
its old address). Rather than trust a fixed IP, we anchor on identity: every
controller answers `GET /ping` with its own `id`, so we scan the subnet and adopt
the host whose id matches the one we configured. The id match is the safety --
it's what stops us from latching onto a different device (e.g. a Shelly relay)
that happens to be sitting at the old address and also answers /ping.

Limitation: a scan only covers the /24 of the reference IP, so it finds the
controller only on that subnet. Crossing into a separate VLAN would need mDNS,
which we don't rely on here.
"""

from __future__ import annotations

import asyncio
import logging

import aiohttp

_LOGGER = logging.getLogger(__name__)

PING_TIMEOUT = 1.0     # per host; the whole sweep runs concurrently
CONCURRENCY = 40


async def _ping_id(session: aiohttp.ClientSession, ip: str, timeout: float) -> str | None:
    """Return the controller id a host reports at /ping, or None if it isn't one."""
    try:
        async with session.get(f"http://{ip}/ping",
                               timeout=aiohttp.ClientTimeout(total=timeout)) as resp:
            if resp.status != 200:
                return None
            data = await resp.json(content_type=None)
    except (aiohttp.ClientError, asyncio.TimeoutError, ValueError):
        return None
    if not isinstance(data, dict):
        return None
    cid = data.get("id")
    return str(cid) if cid is not None else None


def _subnet_base(reference_host: str) -> str | None:
    """'192.168.1.140' -> '192.168.1'. None if it isn't a dotted IPv4."""
    parts = reference_host.strip().split(".")
    if len(parts) != 4 or not all(p.isdigit() and 0 <= int(p) <= 255 for p in parts):
        return None
    return ".".join(parts[:3])


async def async_discover_host(session: aiohttp.ClientSession, reference_host: str,
                              controller_id: str, *, timeout: float = PING_TIMEOUT,
                              concurrency: int = CONCURRENCY) -> str | None:
    """Scan reference_host's /24 for the host whose /ping id == controller_id.

    Returns the first matching IP (ascending host number) or None. Safe to call
    when the controller is missing - it just returns None.
    """
    base = _subnet_base(reference_host)
    if base is None or not controller_id:
        return None
    want = str(controller_id)
    sem = asyncio.Semaphore(max(1, concurrency))

    async def probe(n: int) -> str | None:
        ip = f"{base}.{n}"
        async with sem:
            found = await _ping_id(session, ip, timeout)
        return ip if found == want else None

    results = await asyncio.gather(*(probe(n) for n in range(1, 255)))
    for ip in results:
        if ip:
            _LOGGER.debug("discovered controller %s at %s", want, ip)
            return ip
    return None
