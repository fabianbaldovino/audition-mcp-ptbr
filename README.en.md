# audition-mcp-ptbr

[Português](README.md) · **English**

MCP server that controls a running Adobe Audition on Windows. It opens, edits, measures and exports audio, builds multitrack sessions, inserts rack effects without opening any window, routes tracks to buses and sets volume, pan, fades and effect parameters in real units (Hz, dB, Q, ms). Tested on Audition 27.0.1 (Portuguese UI); effect parameter names are the English ones Audition uses in every language.

Works with any MCP client (Claude Desktop, Claude Code, Cursor and others).

## At a glance

Every item below can be checked in the code, the tests or the measurements described in this README.

| Feature | How it is backed |
|---|---|
| Rack effects inserted without opening a window (14 effects, any slot) | Written to the `.sesx`, reopened by Audition and read back value by value |
| Effect parameters in real units (Hz, dB, Q, ms) with range checks | Each setting carries a `proof`: `audio` (scale measured on a mixdown) or `window` (read from the effect window) |
| Loudness and diagnostics: integrated LUFS, LRA, true peak, noise floor, bands, hum, clipping, phase | FFmpeg measurements; also works on unsaved open documents and on sessions |
| Refuses the 126 commands that open a dialog, and 132 it cannot prove safe | Classified from Audition's own command dictionary; a dialog would freeze every later request |
| Never overwrites a file or closes a modified document unless asked | `overwrite: true` / `discard: true` required |
| Invalid session edits change nothing; a value Audition did not keep is rolled back | Answers `NOT_KEPT` or `UNVERIFIED`; the 10 newest backups are kept next to the session |
| Mono track to stereo bus, pan law and bus gain | Measured per channel on a mixdown (table below) |
| Test suite | 57 unit tests (`npm test`) plus an end-to-end run against the open Audition (`node e2e/run.mjs`) |
| Companion Claude skill: senior audio engineer | [`skills/engenheiro-audio-senior`](skills/engenheiro-audio-senior) (Portuguese) |

## How it works

Each request becomes an ExtendScript script delivered to the running Audition (`Adobe Audition.exe /C es.processFile`), and the answer comes back through a file. What scripting cannot reach (volume, pan, fades, rack effects and routing) is read and written directly in the `.sesx` file: everything is checked first, the session is saved, closed, edited, reopened and saved by Audition, and every value is read back. Measurements use FFmpeg.

## Install

Requires Windows, Node 20 or newer, Adobe Audition running, and FFmpeg on the PATH (or in `AUDITION_MCP_FFMPEG`).

```powershell
npm ci
npm run build
```

The server is `node dist/index.js` (stdio). Point your MCP client's command at that file. After `npm run build`, restart the client so it loads the new version. `npm test` runs the unit tests, and `node e2e/run.mjs` tests everything in the open Audition on files the test creates itself (`E2E_ONLY="part of a name"` runs only the matching steps).

Example client entry:

```json
{
  "mcpServers": {
    "audition": { "command": "node", "args": ["C:/path/to/audition-mcp-ptbr/dist/index.js"] }
  }
}
```

## Tools

- **Documents:** `audition_status`, `audition_document`, `audition_open`, `audition_activate`, `audition_save`, `audition_export` (wav, mp3, flac, aiff, ogg, aac, wma, mp2, ape, with sample rate, bit depth and channel conversion), `audition_close`.
- **Editing:** `audition_commands` (Audition's 600+ commands), `audition_invoke` (see below which commands it refuses), `audition_select`, `audition_add_marker`, `audition_favorites`, `audition_apply_favorite`.
- **Transport:** `audition_transport`.
- **Multitrack:** `audition_create_session`, `audition_add_track`, `audition_update_track`, `audition_remove_track`, `audition_add_clip`, `audition_move_clip`, `audition_cut_clip`, `audition_remove_clip`, `audition_mixdown`, `audition_add_effect`, `audition_session_read`, `audition_session_edit`.
- **Measurement ("ears"):** `audition_analyze`, on a file, an open document (even with unsaved edits) or a session (through a temporary mixdown).
  - `detail: "levels"`: integrated LUFS, LRA, true peak, peak, RMS, noise floor and DC.
  - `detail: "full"` adds band energy (sub, low, mud, mids, presence, high presence, sibilance, brilliance, air); narrow tones with exact frequency, level, Q and stability; 50/60 Hz hum with harmonics; a time map with silences, room tone, peaks, clipping and overs; phase correlation and stereo balance; momentary and short-term loudness with its curve over time.
  - Clipping detection finds flat tops at −6 dBFS or above, including clips that were dithered or resampled, and reports per channel how many tops, how many samples and the longest one.
- **Other:** `audition_script` runs free ExtendScript inside Audition.

## Rack effects, no window

`audition_session_edit` with `insert` puts an effect in a track or clip rack, at any `position`, with Audition's default settings and without opening a window: ParametricEQ, HardLimit, SingleBandCompressor, TubeModeledCompressor, DeEsser, DeHummer, DeNoise, DeReverb, Dynamics (AutoGate, compressor, expander and limiter), DynamicsProcessing (the curve), AutoClickRemover, AdaptiveNoiseReduction, IntraClip (speech volume leveler) and NotchFilter. `remove` takes an effect out; `output` sends the track to a bus or back to the mix (stereo or mono track into a stereo bus; a loop is refused with `LOOP`).

Changes apply in request order, and a slot is named as it stands at that point: an `insert` pushes the effects from that slot down by one. The check compares every touched rack with the rack the whole request leaves, effect by effect and slot by slot.

## Mono track into a stereo bus

Measured per channel on the mixdown of a session created by this server, with a 1 kHz mono tone at −23.01 dBFS RMS:

| Path | Pan −100 (L / R) | Pan 0 (L / R) | Pan +100 (L / R) |
|---|---|---|---|
| Straight to Mix | −23.01 / silence | −23.01 / −23.01 | silence / −23.01 |
| Bus at 0 dB | −23.01 / silence | −23.01 / −23.01 | silence / −23.01 |
| Bus at −6 dB | −29.01 / silence | −29.01 / −29.01 | silence / −29.01 |

"Silence" is −138 dBFS or less. The pan law of these sessions does not attenuate the centre, so a centred track is 3 dB louder than when it is hard to one side. A session created by Audition with its default lowers the centre by 3 dB. Still refused with `NOT_SUPPORTED`, because they are not measured: 5.1 into stereo, and any track into a mono or 5.1 bus.

## Commands that open a window

A dialog in Audition waits for a person and blocks every later request. `audition_invoke` classifies Audition 27's 613 commands from what Audition itself ships (`scripts/modal-commands.mjs`, without opening any window):

- **126 open a window** and are refused with `MODAL_COMMAND`.
- **355 do not.**
- **132 have no evidence** either way and are refused with `UNVERIFIED_COMMAND`.

`allowDialog: true` allows both cases, only with someone at Audition to close the window. The refusal points to the tool that does the same without a window, when there is one.

## Settings in real units

`audition_session_read` lists, in `settings`, each effect's parameters in the units shown on screen. `audition_session_edit` accepts those names and refuses an out-of-range value before touching the session. Each setting says how it is known (`proof`):

- `audio`: scale measured in audio, on the mixdown (`e2e/run.mjs`, "unit:" steps).
- `window`: scale read from the effect window; the value is saved back unchanged and audio confirms the direction, not the size.

| Effect | Settings | Proof |
|---|---|---|
| ParametricEQ | Band 1–5 Frequency (Hz), Q, Gain (−24 to +24 dB), On; Low/High Shelf; High/Low Pass On, Frequency, Slope (12 or 24 dB/oct); Output Gain | audio, at 48 and 44.1 kHz |
| HardLimit | Ceiling (−25 to −0.1 dBFS), Input Boost (−50 to +25 dB) | audio |
| NotchFilter | Notch 1–6 Frequency (Hz), Gain (−48 to 0 dB), On | audio, at 48 and 44.1 kHz |
| SingleBandCompressor, TubeModeledCompressor | Output Gain, Threshold (dB), Ratio, Attack, Release (ms) | audio |
| Dynamics | AutoGate, Compressor, Expander and Limiter settings | audio |
| DeEsser | Threshold (dB), Center Frequency (Hz) | audio |
| DeHummer | Frequency (Hz), Gain (dB), Number of Harmonics | audio |
| DeNoise, DeReverb | Amount (0 to 1, shown as %) | audio |
| AdaptiveNoiseReduction | Reduce Noise By (0 to 40 dB) | window |
| IntraClip | Target Volume Level (−20 to −10 dB RMS) | window |

The full details, including measured attack and release times and the two block formats of DeNoise and DeReverb, are in the [Portuguese README](README.md).

## Known limits

- Windows only, and Audition must be running.
- `audition_session_edit` loses the session's undo history when it applies a valid change, because the session is closed and reopened.
- A mono clip in a stereo session plays as dual mono: the mixdown and `audition_analyze` on a session measure 3 LU above the mono file.
- Audition reads Opus files limited to 0 dBFS; FFmpeg measures the original peak.
- MP3 exported by Audition comes out 0.2 to 0.26 dB below the source (its encoder).
- Audition does not let ClickPopEliminator, Doppler, GraphicPhaseShifter and PitchBender into a track rack.
- If the MCP client is a packaged (MSIX) app, such as Claude Desktop from the Microsoft Store, the exchange folders live in `%TEMP%\audition-mcp`, because Windows hides from Audition what the app writes under AppData.

## Contributing

Issues and pull requests are welcome, in English or Portuguese. See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE). Independent project, not affiliated with Adobe. Adobe and Audition are trademarks of Adobe Inc.
