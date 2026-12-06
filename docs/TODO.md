# To do

Planned fixes and features that aren't scheduled into a release yet. Things that need
the real system to confirm are in [TO_VERIFY.md](TO_VERIFY.md).

## Interface
- [ ] **Top tab bar isn't consistent and jumps around** (Yard / Zones / Map editor /
  Profiles / Settings). Likely cause: since v0.15 the Yard and Map editor pages use
  the full window width while the other tabs stay at 1180 px, so the header and tabs
  shift sideways when switching. Keep the header and tab bar at one width and position
  on every tab, and check the tab labels and spacing are consistent.
- [ ] **A watering zone should fill in, not pulse.** On the map (live runs and the
  demo), drop the pulsing green; instead the zone gets steadily greener as it goes from
  0% to 100%, matching the progress shown in the Yard overview.
