import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";
import { beforeEach, describe, expect, it } from "vitest";

const engine = readFileSync(new URL("../dist/engine.jsx", import.meta.url), "utf8");

/** Gives a plain object the reflection interface ExtendScript offers. */
const host = (name: string, members: object) =>
  Object.assign(members, { reflect: { name, properties: Object.keys(members).map((n) => ({ name: n })) } });

function setup() {
  const files = new Map<string, string>();
  const fs = { renameFailures: 0, renames: 0 };
  class File {
    encoding = "";
    error = "";
    constructor(readonly path: string) {}
    get name() { return this.path.split("/").pop()!; }
    get exists() { return files.has(this.path); }
    open(mode: string) { if (mode === "w") files.set(this.path, ""); return files.has(this.path); }
    read() { return files.get(this.path); }
    write(t: string) { files.set(this.path, files.get(this.path) + t); return true; }
    close() { return true; }
    remove() { return files.delete(this.path); }
    rename(name: string) {
      fs.renames++;
      if (fs.renameFailures-- > 0) { this.error = "Access denied"; return false; }
      const text = files.get(this.path)!;
      files.delete(this.path);
      files.set(this.path.replace(/[^/]*$/, name), text);
      return true;
    }
  }
  const invoked: string[] = [];
  const wave = (id: string) => {
    const doc: Record<string, unknown> = {
      id, displayName: id, path: "", dirty: false, sampleRate: 48000, duration: 480000, playheadPosition: 0, isBusy: false, markers: [],
      audioFormat: { bitDepth: 32, channelLayout: { length: 2 } }, fileFormat: { title: "PCM de onda" },
      activate: () => { app.activeDocument = doc; },
      closeDocument: () => true,
      exportDocument: (_: string, p: { fileFormat: { id: string } }) => { exported.push(p.fileFormat.id); return {}; },
    };
    return host("WaveDocument", doc);
  };
  const exported: string[] = [];
  const documents = [wave("a"), wave("b")];
  const app: Record<string, unknown> = {
    version: "27.0.1", buildNumber: "2", documents, activeDocument: documents[0],
    transport: { isPlaying: false, isPaused: false, isRecording: false, loop: false },
    isCommandEnabled: (c: string) => c !== "Edit.Paste",
    isCommandChecked: () => false,
    invokeCommand: (c: string) => { invoked.push(c); return true; },
  };
  // The constant names a Portuguese Audition 27.0.1 reports.
  class AudioFileFormat {
    static reflect = { properties: ["FORMAT_AIFF", "FORMAT_LIBSNDFILE_AU", "FORMAT_PCM_DE_ONDA_WAV", "FORMAT_UDIO_MP2", "FORMAT_UDIO_MP3"].map((name) => ({ name })) };
    static FORMAT_PCM_DE_ONDA_WAV = "wav-id";
    static FORMAT_UDIO_MP3 = "mp3-id";
    readonly title: string;
    readonly extensions: string[];
    constructor(readonly id: string) {
      [this.title, this.extensions] = id === "wav-id" ? ["PCM de onda", ["wav", "bwf", "rf64", "amb"]] : ["Áudio MP3", ["mp3"]];
    }
  }
  const $ = { global: { __AUMCP: { request: "/r.json", response: "/s.json" } }, locale: "pt_BR", sleep: () => undefined };
  const context = createContext({ File, app, $, AudioFileFormat, WaveDocumentExportParameters: class {} });
  const call = (op: string, args: object = {}, expires = Date.now() + 1000) => {
    files.set("/r.json", JSON.stringify({ id: "1", op, args, expires }));
    runInContext(engine, context);
    const res = JSON.parse(files.get("/s.json")!);
    expect([...files.keys()].filter((f) => f.endsWith(".part"))).toEqual([]);
    return res;
  };
  return { call, invoked, exported, documents, files, context, fs };
}

let s: ReturnType<typeof setup>;
beforeEach(() => { s = setup(); });

describe("engine", () => {
  it("round-trips any text through its JSON", () => {
    const text = 'Gravação "1"\\ \n\t\u2028 é 日本 \u0001';
    expect(s.call("script", { code: "return args.text", args: { text } }).data).toBe(text);
    expect(s.call("script", { code: "return [1.5, -2e-7, null, true, {a: []}]" }).data).toEqual([1.5, -2e-7, null, true, { a: [] }]);
  });

  it("does nothing for an expired, withdrawn or unknown request", () => {
    expect(s.call("invoke", { commands: ["Edit.Undo"] }, 1).error.code).toBe("EXPIRED");
    s.files.clear();
    runInContext(engine, s.context);
    expect(s.files.size).toBe(0);
    expect(s.call("toString").error.code).toBe("UNKNOWN_OP");
    expect(s.invoked).toEqual([]);
  });

  it("asks for a retry when it has to switch documents first", () => {
    expect(s.call("invoke", { document: "b", commands: ["Edit.Copy"] }).retry).toBe(true);
    expect(s.invoked).toEqual([]);
    expect(s.call("invoke", { document: "b", commands: ["Edit.Copy"] }).ok).toBe(true);
    expect(s.invoked).toEqual(["Edit.Copy"]);
  });

  it("selects a range before a command and refuses one outside the audio", () => {
    expect(s.call("invoke", { commands: ["Edit.Crop"], start: 1, end: 2 }).ok).toBe(true);
    expect(s.invoked).toEqual(["Edit.SetInPointToCTI", "Edit.SetOutPointToCTI", "Edit.Crop"]);
    expect(s.call("invoke", { commands: ["Edit.Crop"], start: 1, end: 11 }).error.code).toBe("BAD_RANGE");
    expect(s.call("invoke", { commands: ["Edit.Paste"] }).error.code).toBe("COMMAND_DISABLED");
  });

  it("finds formats by their stable part in a Portuguese Audition", () => {
    s.call("export", { path: "C:/a/x.mp3", format: "mp3" });
    s.call("export", { path: "C:/a/x.BWF", format: "wav" });
    expect(s.exported).toEqual(["mp3-id", "wav-id"]);
    expect(s.call("export", { path: "C:/a/x.flac", format: "flac" }).error.code).toBe("BAD_FORMAT");
  });

  it("refuses an extension Audition would replace", () => {
    for (const path of ["C:/a/x.m4a", "C:/a.mp3/x", "C:\\a\\x.wav.mp3"]) expect(s.call("export", { path, format: "wav" }).error.code).toBe("BAD_PATH");
    expect(s.exported).toEqual([]);
  });

  it("delivers the answer through a brief rename failure, and says why when it cannot", () => {
    s.fs.renameFailures = 3;
    expect(s.call("status").ok).toBe(true);
    expect(s.fs.renames).toBe(4);
    s.fs.renameFailures = 100;
    s.files.delete("/s.json");
    s.files.set("/r.json", JSON.stringify({ id: "1", op: "status", args: {}, expires: Date.now() + 1000 }));
    runInContext(engine, s.context);
    expect(s.files.has("/s.json")).toBe(false);
    expect(s.files.get("/s.json.fail")).toMatch(/cannot rename \/s\.json\.part: Access denied/);
    expect([...s.files.keys()].filter((f) => f.endsWith(".part"))).toEqual([]);
  });

  it("tells the server when a document is still working", () => {
    expect(s.call("status").busy).toBe(false);
    (s.documents[1] as unknown as { isBusy: boolean }).isBusy = true;
    expect(s.call("script", { code: "return 1" }).busy).toBe(true);
  });

  it("refuses to close unsaved work unless told to discard it", () => {
    (s.documents[0] as unknown as { dirty: boolean }).dirty = true;
    expect(s.call("close", { document: "a" }).error.code).toBe("UNSAVED");
    expect(s.call("close", { document: "a", discard: true }).ok).toBe(true);
  });
});
