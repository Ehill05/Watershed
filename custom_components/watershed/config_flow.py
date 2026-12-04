"""Config flow for Watershed: enter the controller's IP."""

from __future__ import annotations

from typing import Any

import voluptuous as vol

from homeassistant.config_entries import ConfigFlow, ConfigFlowResult
from homeassistant.helpers.aiohttp_client import async_get_clientsession

from .api import WatershedApi, WatershedApiError
from .const import CONF_HOST, DOMAIN

STEP_USER = vol.Schema({vol.Required(CONF_HOST): str})


class WatershedConfigFlow(ConfigFlow, domain=DOMAIN):
    """Ask for the controller IP, verify it answers locally, create the entry."""

    VERSION = 1

    async def async_step_user(self, user_input: dict[str, Any] | None = None) -> ConfigFlowResult:
        errors: dict[str, str] = {}
        if user_input is not None:
            host = user_input[CONF_HOST].strip()
            api = WatershedApi(host, async_get_clientsession(self.hass))
            try:
                ping = await api.async_ping()
            except WatershedApiError:
                errors["base"] = "cannot_connect"
            else:
                controller_id = str(ping.get("id") or host)
                await self.async_set_unique_id(controller_id)
                self._abort_if_unique_id_configured()
                return self.async_create_entry(
                    title=f"Irrigreen {controller_id}",
                    data={CONF_HOST: host},
                )
        return self.async_show_form(step_id="user", data_schema=STEP_USER, errors=errors)
