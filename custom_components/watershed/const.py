"""Constants for the Watershed integration."""

DOMAIN = "watershed"

CONF_HOST = "host"

# Local polling is cheap; 30 s keeps live state fresh without hammering the controller.
DEFAULT_SCAN_INTERVAL = 30

MANUFACTURER = "Irrigreen"

# Sidebar panel
PANEL_URL = "watershed"
PANEL_TITLE = "Watershed"
PANEL_ICON = "mdi:sprinkler-variant"

# WebSocket API
WS_GET_DATA = "watershed/get_data"
WS_GET_MAP = "watershed/get_map"
WS_BACKUP_SUMMARY = "watershed/backup_summary"
WS_BACKUP_DOWNLOAD = "watershed/backup_download"
WS_SAVE_MAP = "watershed/save_map"
