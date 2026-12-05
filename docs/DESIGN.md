# Watershed panel - design rules

Every UI change is checked against these before it ships. If a change needs to
break one, the rule gets updated here first, on purpose.

## Layout
- One spacing scale: 4, 8, 12, 16, 24, 32 px. No other gaps, paddings or margins.
- Side-by-side blocks share edges: tops align, and paired blocks have equal
  heights (e.g. the Yard map and its status panel start and end on the same lines).
- Content width is the page width; columns come from one grid, not ad-hoc widths.
- Controls sit in a fixed order on every screen: navigation, then the step or
  mode, then that step's tools, then view toggles, then the content.

## Hierarchy
- Glance first: the most important state (watering / idle, problems) is visible
  without reading - colour, icon or size - and in the same place on every screen.
- Show numbers and states visually (status colour, small charts, badges) before
  text. Text explains; it doesn't carry the main message.
- One primary action per screen (filled button). Everything else is secondary.

## Consistency
- One component per job: cards, key/value rows, chips, segmented controls,
  buttons and status dots look and behave the same everywhere.
- Type scale: 12 (labels), 13 (body), 14 (card titles), 18 (page titles).
  Labels are muted; values are full-strength ink.
- Colour has fixed meanings: teal = zones / selected, green = watering,
  amber = heads / attention, blue = yard areas, red/pink = errors. Never reuse a
  meaning colour for decoration.
- Same wording for the same thing everywhere (e.g. "zone", "head", "yard area").

## Quality bar before shipping
- Check every changed screen at desktop width and narrow (phone) width.
- Check alignment with a screenshot, not just the code.
- Only show what the controller actually uses; no empty or dead controls.
- Nothing sensitive on screen by default (controller ID, network names).
