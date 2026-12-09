"""Constants for the Watershed integration."""

DOMAIN = "watershed"

CONF_HOST = "host"

# --- control gating (options) ---------------------------------------------
# Watering control ships inert. It only reaches the controller when the user
# turns it on in the integration's options, and even then defaults to dry-run
# (commands are built and logged, not sent) until they clear that too.
CONF_ENABLE_CONTROL = "enable_control"
CONF_CONTROL_DRY_RUN = "control_dry_run"
# Non-admin Home Assistant users allowed to make changes in Watershed (a wall panel, say).
CONF_EDITORS = "editors"
DEFAULT_ENABLE_CONTROL = False
DEFAULT_CONTROL_DRY_RUN = True

# Live state is read every 60 s when idle and every 15 s while a zone waters.
DEFAULT_SCAN_INTERVAL = 60  # idle; 15 s while a zone waters (coordinator.py)

MANUFACTURER = "Irrigreen"

# Sidebar panel
PANEL_URL = "watershed"
PANEL_TITLE = "Watershed"
PANEL_ICON = "mdi:sprinkler-variant"

# WebSocket API
WS_GET_DATA = "watershed/get_data"
WS_REFRESH = "watershed/refresh"
WS_GET_MAP = "watershed/get_map"
WS_BACKUP_SUMMARY = "watershed/backup_summary"
WS_BACKUP_DOWNLOAD = "watershed/backup_download"
WS_SAVE_MAP = "watershed/save_map"
WS_CONTROL_STATUS = "watershed/control_status"
WS_RUN_ZONE = "watershed/run_zone"
WS_STOP = "watershed/stop"
WS_GET_SCHEDULE = "watershed/get_schedule"
WS_SAVE_SCHEDULE = "watershed/save_schedule"
WS_SCHEDULE_PREVIEW = "watershed/schedule_preview"
WS_SCHEDULE_WEEK = "watershed/schedule_week"
WS_GET_RESTRICTIONS = "watershed/get_restrictions"
WS_SAVE_RESTRICTIONS = "watershed/save_restrictions"
WS_SET_TIER = "watershed/set_tier"
WS_RESTRICTIONS_PREVIEW = "watershed/restrictions_preview"
WS_CHECK_MANUAL = "watershed/check_manual"
WS_SET_ZONE_PREF = "watershed/set_zone_pref"
WS_GET_CONDITIONS = f"{DOMAIN}/get_conditions"
WS_SAVE_CONDITIONS = f"{DOMAIN}/save_conditions"
WS_LOAD_PACK = f"{DOMAIN}/load_pack"
WS_EXPORT_CONDITIONS = f"{DOMAIN}/export_conditions"
WS_IMPORT_CONDITIONS = f"{DOMAIN}/import_conditions"
WS_CHECK_RULE = f"{DOMAIN}/check_rule"
WS_FIND_ENTITIES = f"{DOMAIN}/find_entities"
WS_LOCATE_TAPE = f"{DOMAIN}/locate_tape"
WS_TRACK = f"{DOMAIN}/track"
WS_LOCATE_TRACK = f"{DOMAIN}/locate_track"
