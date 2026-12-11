# Changelog

All notable changes to this project are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/).

## [1.0.8] - 2026-12-11
### Added
- Status summary as plain text under the "Live Status" heading, as a fallback when the UI does not render values
  in the read-only boxes.
- Plugin version is written to the log on start (`Monitoring started v1.0.8`).

## [1.0.7] - 2026-12-11
### Added
- "Live Status" block at the top of the settings page: playback state, network reachability, connected time,
  estimated lag, drop / auto-resume counters and last auto-resume time, plus a **Refresh** button.
- Translations for the status block in all 20 languages.

## [1.0.6] - 2026-12-11
### Removed
- "Resync when behind live" and "Scheduled reconnect" options. Reconnecting a healthy stream caused a 10-15 second
  silent gap, which was not acceptable.
### Changed
- The estimated lag is now passive: it is only logged (every 10 minutes) and shown in the status block, and never
  interrupts playback.

## [1.0.5] - 2026-12-11
### Added
- Estimated lag behind live (wall-clock time minus audio actually played).
- Optional resync-to-live and scheduled reconnect (both removed again in 1.0.6).

## [1.0.4] - 2026-12-11
### Added
- Translations for the settings page and notifications in 20 languages: en, de, fr, it, es, pt, nl, ru, pl, ja,
  ko, zh, tr, cs, hr, sv, uk, hu, vi, sl. Other languages fall back to English.

## [1.0.3] - 2026-12-11
### Added
- Help text for every setting.

## [1.0.2] - 2026-12-11
### Changed
- The connectivity check now probes the radio station's own server by default (host and port taken from the stream
  URL) instead of 1.1.1.1. A custom host can still be configured.
- Existing installs with the old default (`1.1.1.1:443`) are migrated automatically.

## [1.0.1] - 2026-12-11
### Fixed
- Plugin failed to load with `Cannot find module 'kew'`. The plugin now falls back to the copies shipped with
  Volumio core in `/volumio/node_modules`, and declares `kew` and `v-conf` as dependencies.

## [1.0.0] - 2026-12-11
### Added
- Initial release: detects a web radio that stopped unexpectedly, waits for connectivity and resumes playback with
  exponential back-off.
- User stop/pause/clear-queue actions are recognised and never overridden.
- Optional stall watchdog (MPD elapsed time frozen while "playing").
- Settings page with enable switch, check host/port/interval, retry delay, attempt limit and watchdog options.
