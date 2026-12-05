"""Register the Watershed sidebar panel (a custom web-component app)."""

from __future__ import annotations

import os

from homeassistant.components import frontend, panel_custom
from homeassistant.components.http import StaticPathConfig
from homeassistant.core import HomeAssistant

from .const import DOMAIN, PANEL_ICON, PANEL_TITLE, PANEL_URL

_PANEL_BASE = "/watershed_panel"
_PANEL_JS_URL = _PANEL_BASE + "/watershed-panel.js"


async def async_register_panel(hass: HomeAssistant) -> None:
    """Serve the panel assets and add the sidebar entry (once)."""
    store = hass.data.setdefault(DOMAIN, {})
    if store.get("panel_registered"):
        return

    frontend_dir = os.path.join(os.path.dirname(__file__), "frontend")
    # Serve the whole frontend dir so the panel JS and vendored Leaflet are available.
    await hass.http.async_register_static_paths(
        [StaticPathConfig(_PANEL_BASE, frontend_dir, cache_headers=False)]
    )
    await panel_custom.async_register_panel(
        hass,
        webcomponent_name="watershed-panel",
        frontend_url_path=PANEL_URL,
        module_url=_PANEL_JS_URL,
        sidebar_title=PANEL_TITLE,
        sidebar_icon=PANEL_ICON,
        require_admin=False,
        config={},
        embed_iframe=False,
    )
    store["panel_registered"] = True


def async_remove_panel(hass: HomeAssistant) -> None:
    store = hass.data.get(DOMAIN, {})
    if store.get("panel_registered"):
        frontend.async_remove_panel(hass, PANEL_URL)
        store["panel_registered"] = False
