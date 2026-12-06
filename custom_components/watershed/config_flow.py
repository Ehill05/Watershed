"""Config flow for Watershed: enter the controller's IP."""

from __future__ import annotations

from typing import Any

import voluptuous as vol

from homeassistant.config_entries import ConfigEntry, ConfigFlow, ConfigFlowResult, OptionsFlow
from homeassistant.core import callback
from homeassistant.helpers.aiohttp_client import async_get_clientsession

from .api import WatershedApi, WatershedApiError
from .const import (
    CONF_CONTROL_DRY_RUN, CONF_ENABLE_CONTROL, CONF_HOST,
    DEFAULT_CONTROL_DRY_RUN, DEFAULT_ENABLE_CONTROL, DOMAIN,
)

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

    @staticmethod
    @callback
    def async_get_options_flow(config_entry: ConfigEntry) -> OptionsFlow:
        return WatershedOptionsFlow(config_entry)


class WatershedOptionsFlow(OptionsFlow):
    """Opt in to watering control.

    Two gates, both off by default: enable_control turns the layer on at all, and
    control_dry_run (on by default) keeps it building-and-logging rather than
    sending until the user is ready to let commands reach the controller.
    """

    def __init__(self, config_entry: ConfigEntry) -> None:
        self._entry = config_entry

    async def async_step_init(self, user_input: dict[str, Any] | None = None) -> ConfigFlowResult:
        if user_input is not None:
            return self.async_create_entry(title="", data=user_input)
        opts = self._entry.options
        schema = vol.Schema({
            vol.Required(
                CONF_ENABLE_CONTROL,
                default=opts.get(CONF_ENABLE_CONTROL, DEFAULT_ENABLE_CONTROL),
            ): bool,
            vol.Required(
                CONF_CONTROL_DRY_RUN,
                default=opts.get(CONF_CONTROL_DRY_RUN, DEFAULT_CONTROL_DRY_RUN),
            ): bool,
        })
        return self.async_show_form(step_id="init", data_schema=schema)
