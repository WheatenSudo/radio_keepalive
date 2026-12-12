# Radio Keepalive for Volumio

A Volumio plugin that automatically restarts **web radio** after an internet drop.

By default, when your connection blips, MPD gives up on the radio stream, Volumio drops to "stop" and nothing
brings the radio back until you press play. Radio Keepalive notices that the radio stopped *by itself*, waits for
the connection to return and resumes the same station.

> **Status:** community plugin, written for Volumio 3 / 4 (Bookworm). It has been syntax-checked and exercised
> against a mocked Volumio core, and is in early real-world testing. Bug reports and test results are very welcome.

## Features

- **Auto-resume after a drop.** Restarts the station that was playing once the connection is back.
- **Respects you.** Pressing stop, pause, clearing the queue, a sleep timer or a hardware button is treated as
  intentional and is never "fixed".
- **Smart connectivity check.** By default it probes the *radio station's own server*, so it only retries when the
  station is actually reachable. Falls back to 1.1.1.1 / 8.8.8.8 before anything has played, or use a custom host.
- **Exponential back-off.** First retry after 5 s, doubling up to 60 s, with a configurable attempt limit. Time spent
  offline does not use up attempts.
- **Stall watchdog (optional, off by default).** Restarts the stream if Volumio says "playing" but MPD's elapsed time
  is frozen (silent but not stopped).
- **Live status on the settings page.** Playback state, network reachability, connection time, estimated lag,
  drop / resume counters and the time of the last auto-resume.
- **Estimated lag log.** Every 10 minutes the plugin logs how far behind live the stream has fallen due to stalls.
  This is informational only and never touches playback.
- **20 languages.** Settings page and notifications are translated (see [Languages](#languages)).

## Requirements

- Volumio 3.x or 4.x (tested target: Volumio 4 on Bookworm; manifest also lists Buster).
- Architectures: `amd64`, `armhf`.
- No extra dependencies. The plugin uses `kew` and `v-conf` from Volumio core.

## Installation

On the Volumio device (SSH):

```bash
git clone https://github.com/<your-user>/volumio-radio-keepalive.git radio_keepalive
cd radio_keepalive
volumio plugin install
```

Then open **Plugins -> Installed plugins** and enable **Radio Keepalive**.

### Manual installation

If `volumio plugin install` is not available, copy the folder to
`/data/plugins/miscellanea/radio_keepalive/` (the folder name must be `radio_keepalive`) and restart Volumio:

```bash
sudo mkdir -p /data/plugins/miscellanea
sudo cp -r radio_keepalive /data/plugins/miscellanea/
sudo systemctl restart volumio
```

### Updating

Copy the new files over `/data/plugins/miscellanea/radio_keepalive/` and **restart Volumio**
(`sudo systemctl restart volumio`). Volumio keeps the old code in memory until it restarts, so copying alone is not enough.

### Uninstalling

Disable and uninstall it from **Plugins -> Installed plugins**.

## Settings

Open the plugin's settings page. Every field has help text in your language.

| Setting | Default | Meaning |
|---|---|---|
| Auto-resume | on | Master switch. |
| Connectivity check host | *(empty)* | Empty = probe the playing station's own server. Or enter an IP / hostname such as `1.1.1.1`. |
| Connectivity check port | 443 | TCP port for the check. Only used with a custom host. |
| Check interval (s) | 5 | How often connectivity is tested. |
| First retry delay (s) | 5 | Wait before the first attempt; doubles after each failure, capped at 60 s. |
| Max resume attempts | 60 | Attempts made while online before giving up. `0` = never give up. |
| Stall watchdog | off | Restart the stream if the audio is frozen but Volumio still says "playing". |
| Stall threshold (s) | 30 | How long the audio must be frozen before the watchdog restarts the stream. |

### Live status block

Shown at the top of the settings page (values are a snapshot from when the page was opened; reload the page to update. The **Refresh** button also shows the key numbers as a notification):

| Row | Meaning |
|---|---|
| Playback | The station playing, "Waiting to resume (attempt N)", or "Not playing web radio". |
| Network | Whether the probed server is reachable, with its hostname. |
| Connected for | Minutes since the stream connected (appears a few seconds after playback starts). |
| Estimated lag behind live | Accumulated time the audio was frozen since connecting. |
| Drops detected / auto-resumed | Every unexpected stop, and the number of recoveries that ended in stable playback. |
| Last drop detected | Date and time of the last unexpected stop. |
| Frozen-audio restarts | How many times the stall watchdog restarted a stream whose audio was frozen, and when the last one was. |
| Last auto-resume | Date and time of the last successful automatic resume. |
| Stops ignored (user action) | Stops that were deliberately not resumed because a stop/pause/clear command came shortly before. |

A summary of the same values is also written as plain text under the section heading.

Counters are saved and survive Volumio restarts. Every event (drop, resume, frozen-audio restart, ignored stop, giving up) is also appended with a timestamp to
`/data/configuration/miscellanea/radio_keepalive/events.log` (last 300 lines are kept), which stays available even after the system journal has rotated:

```bash
cat /data/configuration/miscellanea/radio_keepalive/events.log
```

## How it works

1. Volumio's state is polled once a second; the last web radio that was playing is remembered.
2. The core `volumioStop`, `volumioPause`, `volumioToggle`, `volumioClearQueue` and `volumioRemoveQueueItem`
   commands are wrapped so the plugin knows when a stop was **requested**. A radio that goes from play to stop/pause
   with no such command in the preceding few seconds is treated as a **drop**.
3. After a drop the plugin waits until the radio's server is reachable, then:
   - attempt 1 calls `volumioPlay()`;
   - later attempts call `replaceAndPlay()` with the saved station.
4. Playback counts as recovered after 15 seconds of stable play.

## Logs

```bash
journalctl -u volumio -f | grep radio_keepalive
```

Typical lines:

```
[radio_keepalive] Monitoring started v1.0.10
[radio_keepalive] Drop detected: radio stopped unexpectedly (status: stop) - will resume "Station name"
[radio_keepalive] Resume attempt 1: volumioPlay()
[radio_keepalive] Radio playing stably again after 1 attempt(s)
[radio_keepalive] Connected for 120 min, estimated lag behind live: 4s
```

## Limitations and known issues

- **Stopping via SSH or `mpc`** bypasses Volumio's commands, so the plugin sees it as a drop and resumes.
- **Service-specific stations** (e.g. some TuneIn items) are resumed by replaying the saved stream URL. This is
  best-effort; the first attempt (`volumioPlay()`) is the most reliable path.
- **Lag between devices cannot be fixed.** Internet radio streams are not time-synchronised, so devices playing the
  same station independently will differ by seconds. The estimated-lag figure only counts stalls; a fixed delay from
  MPD's buffer (`audio_buffer_size`, `buffer_before_play`) or the station's burst-on-connect is not visible to it.
  Reconnecting a healthy stream to resync causes a silent gap of several seconds, so the plugin deliberately does not do that.
- **Status block:** the rows are read-only text boxes. Depending on the Volumio UI version they may not render values;
  the plain-text summary under the heading is the fallback. The **Refresh** button relies on a Volumio core function;
  if it does nothing, reopen the page.
- Translations are not yet reviewed by native speakers.

## Languages

English, German, French, Italian, Spanish, Portuguese, Dutch, Russian, Polish, Japanese, Korean, Chinese
(simplified), Turkish, Czech, Croatian, Swedish, Ukrainian, Hungarian, Vietnamese, Slovenian.
Any other language falls back to English.

**Adding or fixing a translation:** copy `i18n/strings_en.json` to `i18n/strings_<code>.json` (the code Volumio uses,
see `ls /volumio/app/i18n` on a device), translate the values and keep the keys unchanged. Pull requests welcome.

## Repository layout

```
radio_keepalive/
  index.js          plugin logic
  UIConfig.json     settings page definition
  config.json       default settings
  package.json      plugin manifest
  install.sh / uninstall.sh
  i18n/strings_*.json
  README.md
  CHANGELOG.md
```

## Troubleshooting

| Symptom | Check |
|---|---|
| Plugin fails to load with `Cannot find module 'kew'` | Use v1.0.1 or later (falls back to Volumio core's modules). |
| Status values stay empty | Confirm the version with `grep '"version"' /data/plugins/miscellanea/radio_keepalive/package.json`, then restart Volumio. |
| Radio is resumed after I stopped it | Stop it from the Volumio UI/API/buttons, not via `mpc` or SSH. |
| Counters look too low | Reload the browser page; the status is a snapshot. Compare with `journalctl -u volumio | grep radio_keepalive` (look for "Drop detected", "Dropped again" and "stopped by user action"). |
| Need the history of past events | `cat /data/configuration/miscellanea/radio_keepalive/events.log` (the journal on Volumio is kept in RAM and rotates quickly). |
| Radio never resumes | Look at the log for "Cannot reach ..." (server unreachable) or failed resume attempts. |

## Contributing

Issues and pull requests are welcome. When reporting a bug, please include your Volumio version, the station
(or stream URL host), and the relevant `radio_keepalive` log lines.

## License

MIT
