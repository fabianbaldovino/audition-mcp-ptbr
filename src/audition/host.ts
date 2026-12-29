import { randomUUID } from "node:crypto";
import { access, copyFile, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, normalize } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { listen, type Listening } from "../analysis/listen.js";
import { measure, type Measurement } from "../analysis/loudness.js";
import { AuditionError } from "../errors.js";
import { emptySession, SessionFile, type Check, type SessionChange } from "../session/session-file.js";
import { MODAL_COMMANDS, WINDOWLESS_COMMANDS } from "./modal-commands.js";
import type { Reply } from "./transport.js";

export interface Caller {
  call(op: string, args?: Record<string, unknown>): Promise<Reply>;
}

export interface DocumentSummary {
  id: string;
  name: string;
  kind: "waveform" | "multitrack" | "other";
  path: string | null;
  dirty: boolean;
  active: boolean;
  busy?: boolean;
}

export interface Status {
  version: string;
  documents: DocumentSummary[];
  transport: { playing: boolean; recording: boolean };
}

export interface HostOptions {
  temporary: string;
  ffmpeg: string;
  settings: (version: string) => string;
  /** How long an effect, save or mixdown may take, in ms. */
  settleMs: number;
}

export interface AnalyzeOptions {
  path?: string | undefined;
  document?: string | undefined;
  detail?: "levels" | "full" | undefined;
  silenceDb?: number | undefined;
  curvePoints?: number | undefined;
}

/** Backups kept per session. */
export const BACKUPS_KEPT = 10;
const BACKUP_FOLDER = "audition-mcp backups";
const stamp = () => new Date().toISOString().replace(/[:.]/g, "-");
const STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-/;

const exists = (path: string) => access(path).then(() => true, () => false);

/** The tool that does without a window what a command does with one. */
const ALTERNATIVES: [RegExp, string][] = [
  [/^Effects\./, "For effects use audition_session_edit (insert) or audition_add_effect in a session, or audition_apply_favorite on a waveform."],
  [/^File\.NewSession$/, "audition_create_session makes a session without a dialog."],
  [/^File\.(Open|OpenMRU)/, "audition_open opens a file by path."],
  [/^File\.(Save|SaveAs|SaveAll|SaveDocument)$/, "audition_save saves, also under a new path."],
  [/^(File\.Export\.MultitrackMixdown|Multitrack\.Mixdown)/, "audition_mixdown mixes a session into a new waveform; audition_export writes it to a file."],
  [/^File\.Export\.File$/, "audition_export writes a document to a file."],
  [/^Multitrack\.AddTracks$/, "audition_add_track adds a track."],
  [/^Multitrack\.DeleteTrack$/, "audition_remove_track removes a track."],
  [/^File\.CloseDocument$/, "audition_close closes a document."],
  [/^(Analysis\.|Window\.(AmplitudeStatistics|FrequencyAnalysis|Levels|PhaseAnalysis|PhaseMeter))/, "audition_analyze measures loudness, peaks, spectrum and noise without a window."],
];
const alternatives = (commands: string[]) =>
  [...new Set(commands.flatMap((c) => ALTERNATIVES.filter(([test]) => test.test(c)).map(([, hint]) => hint)))].map((h) => `${h} `).join("");

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const decode = (text: string) =>
  text.replace(/&(?:#x([\da-f]+)|#(\d+)|(amp|lt|gt|quot|apos));/gi, (_, hex?: string, dec?: string, name?: string) =>
    name ? ENTITIES[name.toLowerCase()]! : String.fromCodePoint(hex ? parseInt(hex, 16) : Number(dec)));

/** The names in Audition's Favorites.xml: each favorite is a "Name" entry followed by "Settings". */
export function parseFavorites(xml: string): string[] {
  const entry = /<key>Name<\/key>\s*<ustring>([^<]+)<\/ustring>\s*<\/prop\.pair>\s*<prop\.pair>\s*<key>Settings<\/key>/g;
  return [...new Set([...xml.matchAll(entry)].map((m) => decode(m[1]!)))];
}

/** Workflows that take more than one request to Audition. */
export class Host {
  constructor(
    private readonly audition: Caller,
    private readonly options: HostOptions,
  ) {}

  private async ask(op: string, args?: Record<string, unknown>): Promise<unknown> {
    return (await this.audition.call(op, args)).data;
  }

  status = () => this.ask("status") as Promise<Status>;

  /** Runs an operation, then waits while Audition finishes work it started on a document. */
  async run(op: string, args: Record<string, unknown>): Promise<unknown> {
    const reply = await this.audition.call(op, args);
    if (reply.busy) await this.settle();
    return reply.data;
  }

  /**
   * Runs commands, refusing those that open a dialog, and those not known not to: a dialog waits for a person
   * and holds every later request.
   */
  async invoke(args: { document?: string | undefined; commands: string[]; start?: number | undefined; end?: number | undefined; allowDialog: boolean }) {
    const { allowDialog, ...rest } = args;
    if (!allowDialog) {
      const plural = (list: string[], one: string, many: string) => `${list.join(", ")} ${list.length === 1 ? one : many}`;
      const modal = args.commands.filter((c) => MODAL_COMMANDS.has(c));
      if (modal.length) {
        throw new AuditionError(
          "MODAL_COMMAND",
          `${plural(modal, "opens", "open")} a window that waits for a person and holds Audition until it is closed.`,
          `${alternatives(modal)}Pass allowDialog: true only when someone is at Audition to close it.`,
        );
      }
      const unverified = args.commands.filter((c) => !WINDOWLESS_COMMANDS.has(c));
      if (unverified.length) {
        throw new AuditionError(
          "UNVERIFIED_COMMAND",
          `Nothing shows whether ${plural(unverified, "opens", "open")} a window: Audition's menus and descriptions do not say, and the server has not run ${unverified.length === 1 ? "it" : "them"} without one.`,
          `${alternatives(unverified)}Pass allowDialog: true to run ${unverified.length === 1 ? "it" : "them"} anyway, when someone is at Audition to close a window.`,
        );
      }
    }
    return this.run("invoke", rest);
  }

  async save(args: { document?: string | undefined; path?: string | undefined; format?: string | undefined; overwrite: boolean }) {
    if (args.path) await this.guard(args.path, args.overwrite);
    return this.run("save", { document: args.document, path: args.path, format: args.format });
  }

  async export(args: { path: string; overwrite: boolean; [key: string]: unknown }) {
    const { overwrite, ...rest } = args;
    await this.guard(args.path, overwrite);
    await this.run("export", rest);
    if (!(await exists(args.path))) throw new AuditionError("WRITE_FAILED", `Audition reported success, but ${args.path} does not exist.`);
    return { path: args.path };
  }

  async createSession(args: { path: string; sampleRate: number; overwrite: boolean }) {
    if (!/\.sesx$/i.test(args.path)) throw new AuditionError("BAD_PATH", "A session path ends in .sesx.");
    await this.guard(args.path, args.overwrite);
    await writeFile(args.path, emptySession(basename(args.path).replace(/\.sesx$/i, ""), args.sampleRate), "utf8");
    return this.run("open", { path: args.path });
  }

  /** Mixes the whole session into a new waveform document, and waits until it is complete. */
  async mixdown(document?: string): Promise<DocumentSummary> {
    const before = new Set((await this.status()).documents.map((d) => d.id));
    await this.ask("invoke", { document: document ?? (await this.active("multitrack")).id, commands: ["Multitrack.MixdownAllToNewFile"] });
    const deadline = Date.now() + this.options.settleMs;
    while (Date.now() < deadline) {
      const created = (await this.status()).documents.find((d) => !before.has(d.id) && d.kind === "waveform");
      if (created && !created.busy) return created;
      await sleep(400);
    }
    throw new AuditionError("TIMEOUT", "The mixdown did not finish in time.", "It may still finish. Check audition_status.");
  }

  /**
   * Measures a file, an open waveform including its unsaved edits, or a session through a temporary mixdown.
   * Documents are copied as 32-bit float, whatever their own format, so a level above 0 dBFS is measured, not clipped.
   */
  async analyze(args: AnalyzeOptions): Promise<Measurement | (Listening & { levels: Measurement })> {
    if (args.path) return this.measure(args.path, args);
    const documents = (await this.status()).documents;
    const doc = args.document ? documents.find((d) => d.id === args.document) : documents.find((d) => d.active);
    if (!doc) throw new AuditionError("NOT_FOUND", args.document ? `No open document has the id ${args.document}.` : "No document is open.");
    const copy = join(this.options.temporary, `${randomUUID()}.wav`);
    await mkdir(this.options.temporary, { recursive: true });
    const mix = doc.kind === "multitrack" ? await this.mixdown(doc.id) : null;
    try {
      await this.run("export", { document: (mix ?? doc).id, path: copy, format: "wav", bitDepth: 32 });
      return await this.measure(copy, args);
    } finally {
      if (mix) await this.ask("close", { document: mix.id, discard: true });
      await Promise.all([copy, copy.replace(/\.wav$/, ".pkf")].map((p) => rm(p, { force: true })));
    }
  }

  private async measure(path: string, args: AnalyzeOptions) {
    if (args.detail !== "full") return measure(this.options.ffmpeg, path);
    const [levels, listening] = await Promise.all([
      measure(this.options.ffmpeg, path),
      listen(this.options.ffmpeg, path, { silenceDb: args.silenceDb ?? -90, curvePoints: args.curvePoints ?? 20 }),
    ]);
    return { levels, ...listening };
  }

  async favorites(): Promise<string[]> {
    const file = join(this.options.settings((await this.status()).version), "Favorites.xml");
    try {
      return parseFavorites(await readFile(file, "utf8"));
    } catch {
      throw new AuditionError("NOT_FOUND", `Audition's list of favorites was not found: ${file}`);
    }
  }

  /** Reads what scripts cannot see: levels, pan and effect settings, from the session file on disk. */
  async readSession(document?: string) {
    const doc = await this.savedSession(document);
    return {
      path: doc.path,
      source: "the session file on disk",
      unsavedChanges: doc.dirty,
      ...(doc.dirty ? { note: "The open session has changes that are not saved: the values below are those of the file, not of what Audition shows." } : {}),
      ...SessionFile.parse(await readFile(doc.path, "utf8")).describe(),
    };
  }

  /**
   * Changes what scripts cannot set. Every change is checked against the saved file first: a request that cannot
   * be stored as asked fails with the session still open, its undo history kept and no backup made. Then the
   * session is closed, edited on disk and opened again, Audition saves it, and the file is read back: each value
   * must be what was asked. If not, the backup is put back and the error names the change.
   */
  async editSession(document: string | undefined, changes: SessionChange[]) {
    const doc = await this.savedSession(document);
    if (doc.dirty) await this.run("save", { document: doc.id });
    const session = SessionFile.parse(await readFile(doc.path, "utf8"));
    const applied = changes.map((change) => session.apply(change));

    const backup = await this.backup(doc.path);
    await this.ask("close", { document: doc.id });
    let reopened: DocumentSummary;
    try {
      await writeFile(doc.path, session.toString(), "utf8");
      reopened = (await this.run("open", { path: doc.path })) as DocumentSummary;
    } catch (e) {
      await copyFile(backup, doc.path);
      await this.run("open", { path: doc.path });
      throw e;
    }
    // Audition rewrites the file it just opened, with what it really loaded.
    await this.run("save", { document: reopened.id });
    const checks = session.verify(SessionFile.parse(await readFile(doc.path, "utf8")), applied);
    const wrong = checks.filter((c) => !c.ok);
    if (wrong.length) {
      await this.ask("close", { document: reopened.id });
      await copyFile(backup, doc.path);
      await this.run("open", { path: doc.path });
      const lost = wrong.filter((c) => !c.unreadable), unchecked = wrong.filter((c) => c.unreadable);
      const back = "The session was put back as it was before the request.";
      const cannot = unchecked.length
        ? `Audition saved the binary block of ${unchecked.map((c) => `${c.target} ${c.field}`).join(", ")} in a form this server cannot read, so ${unchecked.length === 1 ? "that value" : "those values"} could not be checked.`
        : "";
      if (!lost.length) throw new AuditionError("UNVERIFIED", cannot, `${back} Set it in Audition's effect window instead.`);
      const list = lost.map((c) => `${c.target} ${c.field}: asked ${c.expected}, Audition kept ${c.found ?? "nothing"}`).join("; ");
      throw new AuditionError("NOT_KEPT", `Audition did not keep ${lost.length === 1 ? "a change" : "some changes"}: ${list}.${cannot ? ` ${cannot}` : ""}`, back);
    }
    return { document: reopened, backup, verified: checks };
  }

  /** Copies the session next to itself, then keeps only the newest backups of it. */
  private async backup(path: string): Promise<string> {
    const folder = join(dirname(path), BACKUP_FOLDER);
    await mkdir(folder, { recursive: true });
    const name = basename(path);
    const backup = join(folder, `${stamp()}-${name}`);
    await copyFile(path, backup);
    const ours = (await readdir(folder)).filter((f) => STAMP.test(f) && f.replace(STAMP, "") === name).sort();
    await Promise.all(ours.slice(0, -BACKUPS_KEPT).map((f) => rm(join(folder, f))));
    return backup;
  }

  private async savedSession(id?: string): Promise<DocumentSummary & { path: string }> {
    const doc = id ? (await this.status()).documents.find((d) => d.id === id) : await this.active("multitrack");
    if (!doc) throw new AuditionError("NOT_FOUND", `No open document has the id ${id}.`);
    if (doc.kind !== "multitrack") throw new AuditionError("WRONG_KIND", `"${doc.name}" is not a multitrack session.`);
    if (!doc.path) throw new AuditionError("NO_PATH", "This session was never saved.", "Save it with audition_save and a path.");
    return { ...doc, path: normalize(doc.path) };
  }

  private async active(kind: DocumentSummary["kind"]): Promise<DocumentSummary> {
    const doc = (await this.status()).documents.find((d) => d.active);
    if (doc?.kind !== kind) throw new AuditionError("WRONG_KIND", `The active document is not a ${kind} document.`, "Pass a document id from audition_status.");
    return doc;
  }

  private async guard(path: string, overwrite: boolean): Promise<void> {
    if (!overwrite && (await exists(path))) throw new AuditionError("FILE_EXISTS", `${path} already exists.`, "Choose another path, or pass overwrite: true.");
  }

  private async settle(): Promise<void> {
    const deadline = Date.now() + this.options.settleMs;
    while ((await this.status()).documents.some((d) => d.busy)) {
      if (Date.now() > deadline) throw new AuditionError("TIMEOUT", "Audition is still working.", "Check audition_status for busy documents.");
      await sleep(300);
    }
  }
}
