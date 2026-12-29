import { isAbsolute } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { EFFECT_NAMES, RACK_SLOTS, type EffectName } from "./session/effects.js";
import type { Host } from "./audition/host.js";
import { AuditionError } from "./errors.js";

const document = z.string().optional().describe("Document id from audition_status. Default: the active document.");
const path = z.string().refine(isAbsolute, "Must be an absolute path.");
const seconds = z.number().min(0);
const overwrite = z.boolean().default(false).describe("Replace an existing file.");
const format = z.enum(["wav", "mp3", "flac", "aiff", "ogg", "aac", "wma", "mp2", "ape"]);

const READ = { readOnlyHint: true };
const CHANGE = { readOnlyHint: false, destructiveHint: false };
const DESTROY = { readOnlyHint: false, destructiveHint: true };

const reply = (data: unknown, isError = false) => ({ content: [{ type: "text" as const, text: JSON.stringify(data ?? {}, null, 1) }], isError });

export function registerTools(server: McpServer, host: Host): void {
  function tool<S extends z.ZodRawShape>(name: string, description: string, annotations: object, shape: S, run: (args: z.output<z.ZodObject<S>>) => Promise<unknown>) {
    const handler = async (args: unknown) => {
      try {
        return reply(await run(args as z.output<z.ZodObject<S>>));
      } catch (e) {
        if (e instanceof AuditionError) return reply({ error: e.code, message: e.message, hint: e.hint }, true);
        return reply({ error: "INTERNAL", message: e instanceof Error ? e.message : String(e) }, true);
      }
    };
    server.registerTool(name, { description, annotations, inputSchema: shape }, handler as never);
  }

  // Documents
  tool("audition_status", "Version, open documents and transport state. Start here: other tools take the document ids it returns.", READ, {}, () => host.status());
  tool("audition_document", "Details of one document: format, markers and, for sessions, tracks and clips.", READ, { document }, (a) => host.run("document", a));
  tool("audition_open", "Open an audio file or a session (.sesx).", CHANGE, { path }, (a) => host.run("open", a));
  tool("audition_activate", "Bring a document to the front.", CHANGE, { document: z.string() }, (a) => host.run("activate", a));
  tool("audition_save", "Save a document, or save it under a new path.", DESTROY, { document, path: path.optional(), format: format.optional().describe("For a waveform saved under a new path."), overwrite }, (a) => host.save(a));
  tool(
    "audition_export",
    "Export a waveform to a file, with optional conversion. The document stays as it is.",
    DESTROY,
    { document, path, format, sampleRate: z.number().int().positive().optional(), bitDepth: z.union([z.literal(16), z.literal(24), z.literal(32)]).optional(), channels: z.union([z.literal(1), z.literal(2), z.literal(6)]).optional(), overwrite },
    (a) => host.export(a),
  );
  tool("audition_close", "Close a document. Unsaved changes are refused unless discard is true.", DESTROY, { document: z.string(), discard: z.boolean().default(false) }, (a) => host.run("close", a));

  // Editing
  tool(
    "audition_commands",
    "Search Audition's own commands (over 600: edit, effects, clip, multitrack, view, transport) and see which are enabled now.",
    READ,
    { search: z.string().optional().describe("Part of the command id, such as 'Effects.' or 'Fade'."), enabledOnly: z.boolean().default(false) },
    (a) => host.run("commands", a),
  );
  tool(
    "audition_invoke",
    "Run Audition commands in order, on a time range if given. Examples: Edit.Crop, Edit.Delete, Effects.Reverse, Edit.Undo. A command that opens a window (its menu item ends in '...', its description names a dialog, it asks for a file, it is an effect or a Preferences pane) waits for a person and holds Audition: it is refused with MODAL_COMMAND. A command nothing shows to be windowless is refused with UNVERIFIED_COMMAND. allowDialog: true lifts both. The refusal names the tool that does the same without a window, where there is one.",
    DESTROY,
    { document, commands: z.array(z.string()).min(1), start: seconds.optional(), end: seconds.optional(), allowDialog: z.boolean().default(false).describe("Run commands that open a window, or may. Only when someone is at Audition to close it.") },
    (a) => host.invoke(a),
  );
  tool("audition_select", "Select a time range. Without start and end, everything.", CHANGE, { document, start: seconds.optional(), end: seconds.optional() }, (a) => host.run("select", a));
  tool(
    "audition_add_marker",
    "Add a marker, or a range when duration is given.",
    CHANGE,
    { document, name: z.string(), start: seconds, duration: seconds.optional(), description: z.string().optional() },
    (a) => host.run("marker.add", a),
  );
  tool("audition_favorites", "Names of the saved favorites. A favorite holds effects with exact settings.", READ, {}, () => host.favorites());
  tool("audition_apply_favorite", "Apply a favorite to a waveform or to a time range of it.", DESTROY, { document, name: z.string(), start: seconds.optional(), end: seconds.optional() }, (a) => host.run("favorite", a));

  // Transport
  tool(
    "audition_transport",
    "Control playback and recording, move the playhead or set looping.",
    CHANGE,
    { document, action: z.enum(["play", "stop", "pause", "record"]).optional(), position: seconds.optional(), loop: z.boolean().optional() },
    (a) => host.run("transport", a),
  );

  // Multitrack
  const trackSettings = { name: z.string().optional(), mute: z.boolean().optional(), solo: z.boolean().optional(), armed: z.boolean().optional() };
  const track = z.number().int().describe("Track id from audition_document.");
  const clip = z.string().describe("Clip id from audition_document.");
  tool("audition_create_session", "Create an empty stereo multitrack session and open it.", DESTROY, { path, sampleRate: z.number().int().min(6000).max(384000).default(48000), overwrite }, (a) => host.createSession(a));
  tool("audition_add_track", "Add an audio or bus track to a session.", CHANGE, { document, kind: z.enum(["audio", "bus"]).default("audio"), channels: z.union([z.literal(1), z.literal(2), z.literal(6)]).default(2), ...trackSettings }, (a) => host.run("track.add", a));
  tool("audition_update_track", "Rename, mute, solo or arm a track. For volume, pan and effects use audition_session_edit.", CHANGE, { document, track, ...trackSettings }, (a) => host.run("track.update", a));
  tool("audition_remove_track", "Remove a track and its clips.", DESTROY, { document, track }, (a) => host.run("track.remove", a));
  tool("audition_add_clip", "Place an open waveform on a track. Both need the same sample rate.", CHANGE, { document, track, source: z.string().describe("Document id of the open waveform."), start: seconds.default(0) }, (a) => host.run("clip.add", a));
  tool("audition_move_clip", "Move a clip to a session time.", CHANGE, { document, clip, start: seconds }, (a) => host.run("clip.move", a));
  tool(
    "audition_cut_clip",
    "Split a clip at a session time, or trim its start or end to that time.",
    CHANGE,
    { document, clip, position: seconds, action: z.enum(["split", "trimStart", "trimEnd"]) },
    ({ action, ...a }) => host.run("clip.at", { ...a, command: { split: "Clip.Split", trimStart: "Clip.TrimHeadToCTI", trimEnd: "Clip.TrimTailToCTI" }[action] }),
  );
  tool("audition_remove_clip", "Remove a clip from its track.", DESTROY, { document, clip }, (a) => host.run("clip.remove", a));
  tool("audition_mixdown", "Mix a whole session into a new waveform document. A mono clip, centred, plays on both channels at its own level: the stereo mixdown reads 3 LU louder than the mono file.", CHANGE, { document }, (a) => host.mixdown(a.document));
  tool(
    "audition_add_effect",
    "Add any rack effect to a track, with its default settings, through Audition's menu. For the effects audition_session_edit can insert (no window, any slot, clips too), use that instead. The effect window Audition opens is hidden again, unless other rack effect windows were already open: then all stay as they are (windowHidden: false).",
    CHANGE,
    { document, track, effect: z.string().describe("Command id from audition_commands with search 'Effects.', such as Effects.ParametricEQ.") },
    (a) => host.run("effect.add", a),
  );
  tool(
    "audition_session_read",
    "Read volume, pan and effect parameters of a session from its file on disk, not from Audition's memory: when unsavedChanges is true, what Audition shows may differ. Some effects keep their settings in a binary block: for those only the parameters listed can be set, and an effect whose note says so has none.",
    READ, { document }, (a) => host.readSession(a.document));
  tool(
    "audition_session_edit",
    "Set volume, pan, fades, and parameters or on/off of effects; insert or remove rack effects on tracks and clips; send tracks to buses. Changes apply in order, and a slot is named as it is at that point of the request: an insert moves the effects after it down one slot. Every change is checked first: an invalid request changes nothing and keeps the undo history. Then the session is saved, edited on disk, opened again and saved by Audition, and each value is read back (verified): each rack touched must hold the effects in the slots the request leaves them in, and each setting is checked on the effect it was set on; if Audition did not keep one, the session is put back and NOT_KEPT names it; if Audition saved an effect's block in a form this server cannot read, so the value cannot be checked, the session is put back and UNVERIFIED names it. The undo history is lost. The newest 10 backups are kept in the folder 'audition-mcp backups' next to the session.",
    DESTROY,
    {
      document,
      changes: z
        .array(
          z.object({
            track: z.string().optional().describe("Track id or name, or 'mix' for the mix track."),
            clip: z.string().optional().describe("Clip id or name from audition_session_read."),
            volumeDb: z.number().min(-120).max(15).optional(),
            pan: z.number().min(-100).max(100).optional().describe("Stereo and mono tracks: -100 is left, 100 right. In sessions this server creates, a centred track reaches each channel at its own level."),
            fadeIn: seconds.optional(),
            fadeOut: seconds.optional(),
            component: z.string().optional().describe("Effect id, name or type from audition_session_read."),
            parameter: z.string().optional().describe("A setting name from audition_session_read (such as Band 3 Frequency or Attack), or a parameter name or index."),
            value: z.number().optional().describe("For a setting listed under settings in audition_session_read, in its unit (Hz, dB, Q, ms...), within the span measured. Otherwise in the scale the file uses: 0..1 for most effect parameters."),
            powered: z.boolean().optional().describe("Turn the effect on or off."),
            insert: z.enum(EFFECT_NAMES as [EffectName, ...EffectName[]]).optional().describe("Put this effect, with Audition's defaults, in the rack of the track or clip, without opening a window. A change of its own."),
            position: z.number().int().min(0).max(RACK_SLOTS - 1).optional().describe("For insert: the slot. A taken slot and those after it move down one. Default: after the last effect."),
            remove: z.boolean().optional().describe("Take the component, a rack effect, out of the rack. A change of its own."),
            output: z.string().optional().describe("Send the track to a bus (id or name) or to 'mix'. Stereo or mono tracks into stereo buses only; loops are refused."),
          }),
        )
        .min(1),
    },
    (a) => host.editSession(a.document, a.changes),
  );

  // Measurement
  tool(
    "audition_analyze",
    "Measure a file, an open waveform (unsaved edits included) or a multitrack session (through a temporary mixdown). " +
      "A mono clip in a session is measured as dual mono: 3 LU louder than the mono file itself. " +
      "detail 'levels': integrated loudness (LUFS), loudness range, true peak, sample peak, RMS, noise floor, DC offset. " +
      "detail 'full' adds what guides a repair, all levels in dB as 10·log10 of the mean square (a full-scale sine reads −3.01): " +
      "energy in bands (sub 20–60, bass 60–250, mud 250–500, mids 500–2k, presence 2–4k, upperPresence 4–5k, sibilance 5–9k, brilliance 9–10k, air 10–20k Hz); " +
      "narrow tones with exact Hz, level, prominence, Q and whether they are steady (hum, whine) or come and go (voice, music), and 50 or 60 Hz hum decided by its harmonics; " +
      "a time map of silences (below silenceDb for 0.2 s or more), room tone (stretches of 0.5 s or more within 6 dB of the quietest tenth, when that is 10 dB under the median: candidates for a noise print), " +
      "level peaks, clipping (flat tops at −6 dBFS or above: 3 identical samples, or 6 within 0.001 of each other as a dithered or resampled clip leaves them; at full scale reached or left by a larger step, below it reached and left by one and repeated at the same level 3 times or more), counted per channel with the longest run and true-peak overs above 0 dBTP; stereo correlation, balance, mid and side; momentary and short-term loudness maxima and a curve.",
    READ,
    {
      document,
      path: path.optional(),
      detail: z.enum(["levels", "full"]).default("levels"),
      silenceDb: z.number().min(-140).max(-20).default(-90).describe("For detail 'full': below this, a stretch is silence."),
      curvePoints: z.number().int().min(0).max(500).default(20).describe("For detail 'full': points in the loudness curve."),
    },
    (a) => host.analyze(a),
  );

  // Everything else
  tool(
    "audition_script",
    "Run ExtendScript (ES3) inside Audition, for anything without its own tool. The code is a function body: use 'app', read 'args' and 'return' the result.",
    DESTROY,
    { code: z.string(), args: z.record(z.string(), z.unknown()).optional() },
    (a) => host.run("script", a),
  );
}
