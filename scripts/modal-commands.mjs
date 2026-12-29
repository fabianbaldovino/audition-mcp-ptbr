// Writes src/audition/modal-commands.ts: which commands open a dialog, which are known not to, by the evidence
// Audition itself ships. Reads Audition's English string dictionary and the command ids the open Audition reports.
//
//   node scripts/modal-commands.mjs "<Audition folder>/dict/en_US/zdictionary_AUDT_en_US.dat" commands.json
//
// commands.json is the output of the audition_commands tool. Only command ids are written, no Adobe text.
// A command with no evidence either way is left out of both lists: the server refuses it as unverified.
import { readFileSync, writeFileSync } from "node:fs";

const [dictionary, commandsFile] = process.argv.slice(2);
const entries = new Map([...readFileSync(dictionary, "utf8").matchAll(/"\$\$\$\/([^=]+)=([^"]*)"/g)].map((m) => [m[1], m[2].trim()]));
const ids = JSON.parse(readFileSync(commandsFile, "utf8").replace(/^\uFEFF/, "")).map((c) => c.id);
const real = new Set(ids);

/** Run without a window by this server or its end-to-end tests, on Audition 27. */
const RUN_WITHOUT_WINDOW = [
  "Edit.Copy", "Edit.Crop", "Edit.Paste", "Edit.SelectAll", "Edit.SetInPointToCTI", "Edit.SetOutPointToCTI", "Edit.Undo",
  "Effects.Silence", "Multitrack.MixdownAllToNewFile", "View.HideAllRackEffectWindows",
];
/** Added to a track rack by audition_add_effect in e2e/effects.mjs: each opened its window, which the server then hides. */
const OPENED_WINDOW = Object.keys(JSON.parse(readFileSync(new URL("../e2e/results/effects.json", import.meta.url), "utf8")).catalog);
/** What a description says a command does, when it says so: an action on the editor, not a window. */
const ACTION = /^(Toggles? |Zoom |Zoom the |Scroll |Move the playhead|Moves the selection|Adjust the selection|Set navigation bar|Show only|Show all|Save the current (zoom|track visibility)|Load the track visibility|Sets the current clipboard|Nudge the selected|Start\/Stop|Stop playback|Start playback|Pause\/Resume|Executes the .* key|Shows the (Waveform|Multitrack) Editor|Reset the zoom|Opens or closes the .* (panel|toolbar)|Remove the selection if it exists|Choose the .* (style|link type)|Remove the fade|Create the (fade|crossfade)|Minimize the currently|Switch to the (next|previous)|Repeats the last command chosen\. +Will not show any dialogs)/;
/** Families whose members only change a view, a meter, a tool, a toggle or a mode. */
const ACTION_FAMILY = /^(View\.(Zoom|Scroll|TimeDisplayFormat|VideoDisplay|Toggle|SpectralFrequency)|Metering\.|Transport\.(MoveCTI|Collapse|Toggle|Shuttle)|Tools\.|Multitrack\.(Toggle|SetMetronomeSoundType)|Edit\.(ChangeStretchMode_|Toggle|SelectClipsOfMixType\.)|Preferences\.Toggle|Workspace\.Workspace\d)/;

// "$$$/Cmd/<Group>/<Name>CmdName=<id>": the id is either the value or <Group>.<Name>; "<Name>CmdDesc" says what it does.
const named = new Map();
for (const [k, v] of entries) {
  if (!k.startsWith("Cmd/") || !k.endsWith("CmdName")) continue;
  const path = k.slice(4, -7);
  const id = real.has(v) ? v : path.replace("/", ".");
  if (real.has(id)) named.set(id, { name: path.split("/").pop(), description: entries.get(`Cmd/${path}CmdDesc`) ?? "" });
}
// Labels by the last part of their key: menu items ("...Menu/<Name>"), and any other label of the interface.
const menus = new Map(), labels = new Map(), dialogs = new Set(), components = new Set();
const push = (map, key, value) => map.set(key, [...(map.get(key) ?? []), value]);
for (const [k, v] of entries) {
  const last = k.split("/").pop();
  if (/^(AuUI|aui)\//.test(k)) push(labels, last, v);
  if (/^AuUI\/[A-Za-z]*Menu\//.test(k)) push(menus, last, v);
  const dialog = /^aui\/([A-Za-z]+)Dialog\//.exec(k);
  if (dialog) dialogs.add(dialog[1]);
  const component = /^AudioComponents\/([A-Za-z]+?)(Title)?$/.exec(k);
  if (component) components.add(component[1]);
}

const why = new Map();
for (const id of ids) {
  const c = named.get(id);
  // A command without a dictionary name is judged for a window by the last part of its id, never for none.
  const name = c?.name ?? id.split(".").pop();
  const names = [name, `${name}Effect`];
  const menu = c ? names.flatMap((n) => menus.get(n) ?? []) : [];
  const label = names.flatMap((n) => labels.get(n) ?? []);
  const description = c?.description ?? "";
  const dialog =
    (/^File\.Save(All)?$/.test(id) && "a file never saved asks where to save it") ||
    (OPENED_WINDOW.includes(id) && "it opened its window when the server added it to a rack") ||
    (label.some((l) => l.endsWith("...")) && "an item that opens it ends in '...'") ||
    (/dialog/i.test(description) && !/not show any dialogs/i.test(description) && "its description names a dialog") ||
    (/chosen file|user-specified/i.test(description) && "it asks for a file") ||
    ((dialogs.has(name) || /Dialog$/.test(name)) && "Audition has a dialog of that name") ||
    (id.startsWith("Effects.") && components.has(name) && "Audition has an effect window of that name") ||
    (/^Preferences\.(?!Toggle)/.test(id) && "it opens a pane of the Preferences dialog") ||
    (id.startsWith("Help.") && "it opens a window or a web page");
  const none =
    (menu.length && !menu.some((l) => l.endsWith("...")) && "its menu item does not end in '...'") ||
    (ACTION.test(description) && "its description names an action on the editor") ||
    (ACTION_FAMILY.test(id) && "its family only changes a view, meter, tool, toggle or mode");
  // What was seen wins over what labels suggest: "Silence..." in the clip menu is not the waveform's Silence.
  if (RUN_WITHOUT_WINDOW.includes(id)) why.set(id, ["none", "run without a window by the server"]);
  else if (dialog) why.set(id, ["dialog", dialog]);
  else if (none) why.set(id, ["none", none]);
}
for (const id of [...RUN_WITHOUT_WINDOW, ...OPENED_WINDOW]) if (!real.has(id)) throw new Error(`${id} is not a command of this Audition.`);

const list = (kind) => ids.filter((id) => why.get(id)?.[0] === kind).sort();
const modal = list("dialog"), windowless = list("none");
const count = (kind) => {
  const by = new Map();
  for (const [, [k, reason]] of why) if (k === kind) by.set(reason, (by.get(reason) ?? 0) + 1);
  return [...by].map(([reason, n]) => `//   ${n}: ${reason}`).join("\n");
};
const unknown = ids.length - modal.length - windowless.length;
writeFileSync(
  new URL("../src/audition/modal-commands.ts", import.meta.url),
  `// Generated by scripts/modal-commands.mjs from the dictionary of the Audition it was run against (${ids.length} command ids).
// ${modal.length} open a dialog, a window or a web page:
${count("dialog")}
// ${windowless.length} do not:
${count("none")}
// ${unknown} have no evidence either way; the server refuses them as unverified.
export const MODAL_COMMANDS: ReadonlySet<string> = new Set([
${modal.map((id) => `  ${JSON.stringify(id)},`).join("\n")}
]);

export const WINDOWLESS_COMMANDS: ReadonlySet<string> = new Set([
${windowless.map((id) => `  ${JSON.stringify(id)},`).join("\n")}
]);
`,
);
console.log(`${modal.length} open a window, ${windowless.length} do not, ${unknown} unverified (of ${ids.length}).`);
