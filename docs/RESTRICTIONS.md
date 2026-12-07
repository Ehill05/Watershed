# Water restrictions

Restriction tiers are user data, stored in Home Assistant
(`.storage/watershed_restrictions_<controller>`), edited on the Restrictions tab.
Logic lives in `restrictions.py` (pure, unit-tested in `test_restrictions.py`).

## Model

```
program = {
  address_parity: "odd" | "even" | null,   # parity only, never the address
  active: tier id | null,                   # null = no restrictions
  season: {start: "MM-DD", end: "MM-DD"} | null,   # tiers apply only inside; wraps the new year
  tiers: [{
    id, name, color, note,
    days: any | address | odd | even | weekdays | none,
    weekdays: [0..6],                       # Mon = 0
    windows: [{start: "HH:MM", end: "HH:MM"}],   # [] = no hour limit
    manual: follow | blocked | any,
    max_passes_per_day: int | null          # per zone, automatic watering
  }]
}
```

## How a tier changes things

- **Plan / runner**: `effective_schedule(cfg, program, date)` replaces the plan's
  allowed-days rule and (if the tier lists hours) its windows. `address` becomes odd
  or even dates from the address parity; `none`, or `address` with no parity set,
  leaves no windows, so nothing waters automatically. The runner applies this every
  tick, so a tier tapped in the panel takes effect within a minute.
- **Daily cap**: `max_passes_per_day` holds extra passes of a zone over to the next
  allowed day (`plan.cap_units`, counted from the ledger's per-day counters).
- **Manual runs**: `check_manual(program, now, seconds)` must pass for
  `watershed/run_zone` with `seconds`, unless the panel sends `override: true` (the
  run sheet's "Run anyway").
- **Season**: outside it no tier is in force and the plan's own limits apply.

## Templates

`TEMPLATES` in `restrictions.py`. Loading one replaces the tiers and season, keeps the
address parity and clears the active tier. Built in: a basic town template
(Level 1 Green: odd/even by address, 6-9 AM or 6-9 PM; Level 2 Yellow: odd/even, 6-9 PM;
Level 3 Red: no outdoor use, manual blocked; May 1 - Sep 30) and a generic three-stage
pattern. Add a town by adding an entry; everything else is editable in the panel.

## WebSocket

`get_restrictions`, `save_restrictions` (program or template; admin), `set_tier`
(admin), `restrictions_preview` (this week's plan under a tier, without activating it),
`check_manual`. `schedule_week` returns the week projection the Plan and Zones tabs use;
`get_data` includes `restrictions` (status) and `active_run`.
