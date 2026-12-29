import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { describe, expect, it } from "vitest";
import { measure } from "../src/analysis/loudness.js";
import { BACKUPS_KEPT, Host, parseFavorites, type Caller } from "../src/audition/host.js";
import { AuditionLocator, parseProcess, type ProcessSystem } from "../src/audition/process.js";
import { PresetChunk } from "../src/session/preset-chunk.js";

const SESSION = `<sesx><session sampleRate="48000"><tracks><audioTrack id="2"><trackParameters><name>A</name></trackParameters><trackAudioParameters/><effectsRack><slot powered="true" slotIndex="0"><component componentID="x" name="fx"><parameter index="0" name="Gain" parameterValue="0.5"/></component></slot></effectsRack></audioTrack><masterTrack id="1"><trackAudioParameters/></masterTrack></tracks></session></sesx>`;

/** Two stereo tracks, a bus and the mix; track B holds a clip, track A an effect in slot 0. */
const BATCH = `<sesx><session sampleRate="48000"><tracks>
<audioTrack id="2"><trackParameters><name>A</name></trackParameters><trackAudioParameters audioChannelType="stereo"><trackOutput outputID="1" type="trackID"/></trackAudioParameters><effectsRack><slot powered="true" slotIndex="0"><component componentID="x" name="fx"><parameter index="0" name="Gain" parameterValue="0.5"/></component></slot></effectsRack></audioTrack>
<audioTrack id="3"><trackParameters><name>B</name></trackParameters><trackAudioParameters audioChannelType="stereo"><trackOutput outputID="1" type="trackID"/></trackAudioParameters><audioClip id="0" name="c" startPoint="0" endPoint="48000"><component componentID="Audition.Fader" id="clipGain"><parameter index="0" name="volume" parameterValue="1"/></component></audioClip></audioTrack>
<busTrack id="4"><trackParameters><name>Bus</name></trackParameters><trackAudioParameters audioChannelType="stereo"><trackOutput outputID="1" type="trackID"/></trackAudioParameters></busTrack>
<masterTrack id="1"><trackAudioParameters audioChannelType="stereo"/></masterTrack></tracks></session></sesx>`;

interface Options { failFirstOpen?: boolean; dirty?: boolean; busy?: boolean; onSave?: (path: string) => void; xml?: string }

function setup(o: Options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "aumcp-"));
  const path = join(dir, "s.sesx");
  writeFileSync(path, o.xml ?? SESSION);
  const calls: { op: string; args?: Record<string, unknown> }[] = [];
  let failing = o.failFirstOpen ?? false, opened = 0, busyLeft = o.busy ? 2 : 0;
  const audition: Caller = {
    async call(op, args) {
      calls.push({ op, ...(args ? { args } : {}) });
      if (op === "open" && failing) { failing = false; throw new Error("cannot open"); }
      if (op === "open") opened++;
      if (op === "save" && opened && o.onSave) o.onSave(path);
      if (op === "status") {
        const busy = busyLeft > 0 && busyLeft-- > 0;
        return { data: { version: "27.0.1", documents: [{ id: "d", name: "s", kind: "multitrack", path, dirty: o.dirty ?? false, active: true, busy }, { id: "w", name: "w", kind: "waveform", path: null, dirty: false, active: false, busy: false }], transport: {} }, busy: false };
      }
      return { data: { id: "new", kind: "multitrack" }, busy: op === "invoke" && (o.busy ?? false) };
    },
  };
  const host = new Host(audition, { temporary: join(dir, "t"), ffmpeg: "ffmpeg", settings: () => dir, settleMs: 5000 });
  return { host, path, dir, ops: () => calls.map((c) => c.op).filter((c) => c !== "status"), calls, statusCalls: () => calls.filter((c) => c.op === "status").length };
}

describe("Host", () => {
  it("edits a session between close and open, has Audition save it, reads it back and keeps a backup", async () => {
    const s = setup();
    const { backup, verified } = await s.host.editSession(undefined, [{ track: "A", component: "slot0", parameter: "0", value: 0.75 }]);
    // Not dirty: no save before, one save after opening, so the file holds what Audition loaded.
    expect(s.ops()).toEqual(["close", "open", "save"]);
    expect(readFileSync(s.path, "utf8")).toContain('parameterValue="0.75"');
    expect(verified).toEqual([expect.objectContaining({ field: "slot0.0", expected: 0.75, found: 0.75, ok: true })]);
    expect(readdirSync(join(s.dir, "audition-mcp backups"))).toEqual([basename(backup)]);
    expect(readFileSync(backup, "utf8")).toBe(SESSION);
  });

  it("verifies a batch against the state it leaves, whatever order its inserts and removals come in", async () => {
    const cases: [string, Parameters<Host["editSession"]>[1]][] = [
      ["insert before an earlier insert", [{ track: "A", insert: "ParametricEQ", position: 1 }, { track: "A", insert: "HardLimit", position: 0 }]],
      ["remove, then insert before it", [{ track: "A", remove: true, component: "slot0" }, { track: "A", insert: "HardLimit", position: 0 }, { track: "A", insert: "ParametricEQ", position: 0 }]],
      ["insert, then remove before it", [{ track: "A", insert: "ParametricEQ", position: 1 }, { track: "A", remove: true, component: "slot0" }]],
      ["insert, set it, then insert before it", [
        { track: "A", insert: "ParametricEQ", position: 1 }, { track: "A", component: "slot1", parameter: "Band 3 Gain", value: -6 },
        { track: "A", insert: "HardLimit", position: 0 }, { track: "A", component: "slot0", parameter: "Ceiling", value: -3 }]],
      ["two copies of one effect", [{ track: "A", insert: "HardLimit", position: 0 }, { track: "A", insert: "HardLimit", position: 0 }, { track: "A", component: "slot1", parameter: "Ceiling", value: -6 }]],
      ["two tracks, a clip rack and a route", [
        { track: "A", insert: "ParametricEQ", position: 0 }, { track: "B", clip: "0", insert: "DeNoise" }, { track: "B", insert: "HardLimit" },
        { track: "B", clip: "0", insert: "NotchFilter", position: 0 }, { track: "B", output: "Bus" }, { track: "A", insert: "DeEsser", position: 0 }]],
    ];
    for (const [name, changes] of cases) {
      const s = setup({ xml: BATCH });
      const { verified } = await s.host.editSession("d", changes).catch((e) => { throw new Error(`${name}: ${e.message}`); });
      expect(verified.every((c) => c.ok), name).toBe(true);
    }
    // The settings follow the effect they were set on: the EQ ended in slot 2, the limiter set to -3 dB in slot 0.
    const s = setup({ xml: BATCH });
    const { verified } = await s.host.editSession("d", cases[3]![1]);
    expect(verified.map((c) => [c.field, c.expected])).toEqual(expect.arrayContaining([["rack", "0:HardLimit 1:fx 2:ParametricEQ"], ["slot2.Band 3 Gain", -6], ["slot0.Ceiling", -3]]));
  });

  it("still catches a rack Audition did not keep as asked", async () => {
    // Audition saves the two inserted effects the other way round.
    const swap = (p: string) => {
      const xml = readFileSync(p, "utf8");
      writeFileSync(p, xml.replace(/slotIndex="0"/, "slotIndex=\"TMP\"").replace(/slotIndex="2"/, "slotIndex=\"0\"").replace(/slotIndex="TMP"/, "slotIndex=\"2\""));
    };
    const s = setup({ xml: BATCH, onSave: swap });
    await expect(s.host.editSession("d", [{ track: "A", insert: "ParametricEQ", position: 1 }, { track: "A", insert: "HardLimit", position: 0 }])).rejects.toMatchObject({ code: "NOT_KEPT", message: expect.stringContaining("rack") });
    expect(readFileSync(s.path, "utf8")).toBe(BATCH);
  });

  it("reads and sets DeNoise in the longer block Audition saves once it holds a noise estimate", async () => {
    // The block as Audition 27 writes it: version 2, " nafetS", 7, Amount, four zero fields, then a count of 64-bit
    // values that follow (0 for a fresh effect; 4098 once the effect has learned the noise, 32,820 bytes in all).
    const block = (amount: number, values: number[]) => {
      const b = Buffer.alloc(36 + 8 * values.length);
      b[0] = 2; b.write(" nafetS", 1, "latin1"); b.writeUInt32LE(7, 8); b.writeFloatLE(amount, 12); b.writeUInt32LE(values.length, 32);
      values.forEach((v, i) => b.writeDoubleLE(v, 36 + 8 * i));
      return b;
    };
    const learned = Array.from({ length: 4098 }, (_, i) => 1e-6 * (1 + Math.sin(i)));
    const xml = (b: Buffer) => BATCH.replace('<component componentID="x" name="fx"><parameter index="0" name="Gain" parameterValue="0.5"/></component>',
      `<component componentID="c6762838-e451-4d22-9c90-b0eaa734605a" name="Eliminar ruído"><presetChunkData><![CDATA[${b.toString("base64")}]]></presetChunkData></component>`);
    const saved = (p: string) => Buffer.from(/<presetChunkData><!\[CDATA\[([^\]]*)\]\]>/.exec(readFileSync(p, "utf8"))![1]!, "base64");

    // Set on a block that already holds the estimate: the estimate is kept as it was.
    const long = setup({ xml: xml(block(0.4, learned)) });
    expect((await long.host.readSession("d")).tracks[0]!.effects.find((e) => e.id === "slot0")).toMatchObject({ parameters: [{ name: "Amount", value: 0.4 }] });
    const { verified } = await long.host.editSession("d", [{ track: "A", component: "slot0", parameter: "Amount", value: 0.25 }]);
    expect(verified).toEqual([expect.objectContaining({ field: "slot0.Amount", expected: 0.25, found: 0.25, ok: true })]);
    expect(saved(long.path).equals(block(0.25, learned))).toBe(true);

    // Audition saves a fresh block in the long form after the edit: the value it kept is read, not taken for lost.
    const grows = setup({ xml: xml(block(0.4, [])), onSave: (p) => writeFileSync(p, xml(block(0.25, learned))) });
    const grown = await grows.host.editSession("d", [{ track: "A", component: "slot0", parameter: "Amount", value: 0.25 }]);
    expect(grown.verified).toEqual([expect.objectContaining({ found: 0.25, ok: true })]);

    // DeReverb takes the same longer form after playback; a count that does not match the length is not read.
    const reverb = (b: Buffer) => PresetChunk.read("aeb0b5ea-5024-4f02-8097-81f8fd7aba92", b.toString("base64"));
    expect(reverb(block(0.6, learned))?.get(reverb(block(0.6, learned))!.parameters[0]!)).toBeCloseTo(0.6, 6);
    const short = block(0.6, learned); short.writeUInt32LE(4097, 32);
    expect(reverb(short)).toBeNull();
    expect(PresetChunk.read("c6762838-e451-4d22-9c90-b0eaa734605a", block(0.6, learned).subarray(0, 100).toString("base64"))).toBeNull();
  });

  it("says a change cannot be checked, and puts the session back, when Audition saves a block in a form not proven", async () => {
    const odd = Buffer.alloc(44); odd[0] = 3; odd.write(" nafetS", 1, "latin1"); // another version, another length
    const fresh = Buffer.alloc(36); fresh[0] = 2; fresh.write(" nafetS", 1, "latin1"); fresh.writeUInt32LE(7, 8); fresh.writeFloatLE(0.4, 12);
    const xml = (b: Buffer) => BATCH.replace('<component componentID="x" name="fx"><parameter index="0" name="Gain" parameterValue="0.5"/></component>',
      `<component componentID="c6762838-e451-4d22-9c90-b0eaa734605a" name="Eliminar ruído"><presetChunkData><![CDATA[${b.toString("base64")}]]></presetChunkData></component>`);
    const s = setup({ xml: xml(fresh), onSave: (p) => writeFileSync(p, xml(odd)) });
    await expect(s.host.editSession("d", [{ track: "A", component: "slot0", parameter: "Amount", value: 0.25 }])).rejects.toMatchObject({
      code: "UNVERIFIED",
      message: expect.stringContaining("slot0.Amount"),
    });
    expect(readFileSync(s.path, "utf8")).toBe(xml(fresh));
  });

  it("saves unsaved work first, so the change applies to what Audition shows", async () => {
    const s = setup({ dirty: true });
    await s.host.editSession("d", [{ track: "mix", volumeDb: -20 }]);
    expect(s.ops()).toEqual(["save", "close", "open", "save"]);
  });

  it("puts the session back and names the change when Audition does not keep it", async () => {
    // What Audition 27 did with a parameter it could not take: the default came back.
    const s = setup({ onSave: (p) => writeFileSync(p, readFileSync(p, "utf8").replace('parameterValue="0.75"', 'parameterValue="0.5"')) });
    await expect(s.host.editSession("d", [{ track: "A", component: "slot0", parameter: "0", value: 0.75 }])).rejects.toMatchObject({
      code: "NOT_KEPT",
      message: expect.stringContaining("track 2 slot0.0: asked 0.75, Audition kept 0.5"),
    });
    expect(readFileSync(s.path, "utf8")).toBe(SESSION);
    expect(s.ops()).toEqual(["close", "open", "save", "close", "open"]);
  });

  it("restores the session when Audition cannot open the new one", async () => {
    const s = setup({ failFirstOpen: true });
    await expect(s.host.editSession("d", [{ track: "mix", volumeDb: -20 }])).rejects.toThrow("cannot open");
    expect(readFileSync(s.path, "utf8")).toBe(SESSION);
    expect(s.ops()).toEqual(["close", "open", "open"]);
  });

  it("leaves the session open, its undo history kept, and makes no backup when a change is invalid", async () => {
    for (const change of [{ track: "nope", volumeDb: 0 }, { track: "A", component: "slot0", parameter: "0", value: 120 }, { track: "A", pan: 10 }]) {
      const s = setup({ dirty: false });
      await expect(s.host.editSession("d", [change])).rejects.toHaveProperty("code");
      expect(s.ops()).toEqual([]);
      expect(existsSync(join(s.dir, "audition-mcp backups"))).toBe(false);
    }
  });

  it("keeps the newest backups of a session and touches no other file", async () => {
    const s = setup();
    const folder = join(s.dir, "audition-mcp backups");
    mkdirSync(folder);
    const old = Array.from({ length: 12 }, (_, i) => `2020-01-${String(i + 1).padStart(2, "0")}T00-00-00-000Z-s.sesx`);
    const foreign = ["2020-01-01T00-00-00-000Z-other.sesx", "notes.txt", "s.sesx"];
    for (const f of [...old, ...foreign]) writeFileSync(join(folder, f), "");
    const { backup } = await s.host.editSession("d", [{ track: "mix", volumeDb: -1 }]);
    const left = readdirSync(folder);
    expect(left.filter((f) => f.endsWith("-s.sesx")).sort()).toEqual([...old.slice(-(BACKUPS_KEPT - 1)), basename(backup)].sort());
    for (const f of foreign) expect(left).toContain(f);
  });

  it("waits only when Audition reports a document still working", async () => {
    const quiet = setup();
    await quiet.host.run("marker.add", {});
    expect(quiet.statusCalls()).toBe(0);
    const busy = setup({ busy: true });
    await busy.host.invoke({ commands: ["Effects.Reverse"], allowDialog: false });
    expect(busy.statusCalls()).toBe(3);
  });

  it("refuses commands that open a dialog unless told to allow them", async () => {
    const s = setup();
    await expect(s.host.invoke({ commands: ["Edit.Crop", "Effects.Amplify"], allowDialog: false })).rejects.toMatchObject({ code: "MODAL_COMMAND", message: expect.stringContaining("Effects.Amplify") });
    expect(s.ops()).toEqual([]);
    await s.host.invoke({ commands: ["Effects.Amplify"], allowDialog: true });
    expect(s.calls.at(-1)).toEqual({ op: "invoke", args: { commands: ["Effects.Amplify"] } });
  });

  it("refuses the commands that open a window without '...' in their menu, and points to the tool that does without", async () => {
    const preferences = ["AudioChannelMapping", "AudioHardware", "AutoSave", "ControlSurface", "Data", "General", "LastPane", "Media", "MultitrackClips", "Playback", "SpectralDisplay", "UserInterface"];
    const named = ["File.NewAudioFile", "File.NewSession", "Effects.GenerateTones", "Effects.GenerateNoise", "Effects.Stretch", "Multitrack.TrackColorDialog", "Clip.ClipColorDialog", "Effects.DeEsser", "Effects.ParametricDynamics", "File.Save"];
    for (const command of [...named, ...preferences.map((p) => `Preferences.${p}`)]) {
      const s = setup();
      await expect(s.host.invoke({ commands: [command], allowDialog: false }), command).rejects.toMatchObject({ code: "MODAL_COMMAND" });
      expect(s.ops()).toEqual([]);
    }
    const s = setup();
    await expect(s.host.invoke({ commands: ["File.NewSession"], allowDialog: false })).rejects.toMatchObject({ hint: expect.stringContaining("audition_create_session") });
    await expect(s.host.invoke({ commands: ["Effects.DeEsser"], allowDialog: false })).rejects.toMatchObject({ hint: expect.stringContaining("audition_session_edit") });
  });

  it("refuses a command nothing shows to be windowless as unverified, unless told to allow it", async () => {
    const s = setup();
    await expect(s.host.invoke({ commands: ["Edit.Crop", "File.Quit"], allowDialog: false })).rejects.toMatchObject({ code: "UNVERIFIED_COMMAND", message: expect.stringContaining("File.Quit") });
    await expect(s.host.invoke({ commands: ["Not.A.Command"], allowDialog: false })).rejects.toMatchObject({ code: "UNVERIFIED_COMMAND" });
    expect(s.ops()).toEqual([]);
    await s.host.invoke({ commands: ["Multitrack.MoveTrackUp"], allowDialog: true });
    expect(s.calls.at(-1)).toEqual({ op: "invoke", args: { commands: ["Multitrack.MoveTrackUp"] } });
  });

  it("runs the commands the server and its tests run without a window", async () => {
    const used = ["Edit.Copy", "Edit.Crop", "Edit.Paste", "Edit.SelectAll", "Edit.SetInPointToCTI", "Edit.SetOutPointToCTI", "Edit.Undo", "Effects.Silence", "Effects.Reverse", "Multitrack.MixdownAllToNewFile", "View.HideAllRackEffectWindows", "Transport.Play", "Transport.Stop"];
    const s = setup();
    await s.host.invoke({ commands: used, allowDialog: false });
    expect(s.calls.at(-1)).toEqual({ op: "invoke", args: { commands: used } });
  });

  it("measures an open waveform through a 32-bit float copy", async () => {
    const s = setup();
    await s.host.analyze({ document: "w" }).catch(() => undefined);
    expect(s.calls.find((c) => c.op === "export")!.args).toMatchObject({ document: "w", format: "wav", bitDepth: 32 });
  });

  it("does not overwrite a file unasked", async () => {
    const s = setup();
    await expect(s.host.export({ path: s.path, format: "wav", overwrite: false })).rejects.toMatchObject({ code: "FILE_EXISTS" });
    expect(s.ops()).toEqual([]);
  });
});

describe("AuditionLocator", () => {
  function system(alive: boolean, audition = true) {
    const asked: string[] = [];
    let now = 0;
    const sys: ProcessSystem = {
      alive: () => { asked.push("alive"); return alive; },
      isAudition: async () => { asked.push("isAudition"); return audition; },
      search: async () => { asked.push("search"); return { pid: 7, path: "A.exe" }; },
      now: () => now,
    };
    return { sys, asked, later: (ms: number) => { now += ms; } };
  }

  it("searches once, then trusts a live process for a minute after a success", async () => {
    const s = system(true);
    const l = new AuditionLocator(s.sys);
    await l.find(); l.succeeded();
    s.later(59_000); await l.find();
    expect(s.asked).toEqual(["search", "alive"]);
    s.later(2_000); await l.find();
    expect(s.asked.slice(2)).toEqual(["alive", "isAudition"]);
  });

  it("checks again after a failed call, and searches when the id is gone or reused", async () => {
    const s = system(true, false);
    const l = new AuditionLocator(s.sys);
    await l.find(); l.succeeded(); l.doubt();
    await l.find();
    expect(s.asked).toEqual(["search", "alive", "isAudition", "search"]);
    const gone = system(false);
    const g = new AuditionLocator(gone.sys);
    await g.find(); g.succeeded(); await g.find();
    expect(gone.asked).toEqual(["search", "alive", "search"]);
  });
});

describe("measure", () => {
  it("measures a sine of known level", async () => {
    const wav = join(mkdtempSync(join(tmpdir(), "aumcp-")), "sine.wav");
    // A 997 Hz sine at -20 dBFS peak on both channels reads -20 LUFS.
    execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "aevalsrc=0.1*sin(2*PI*997*t)|0.1*sin(2*PI*997*t):s=48000:d=10", "-c:a", "pcm_s24le", wav]);
    const m = await measure("ffmpeg", wav);
    expect(m.integratedLufs).toBeCloseTo(-20, 0);
    expect(m.truePeakDbtp).toBeCloseTo(-20, 0);
    expect(m.samplePeakDbfs).toBeCloseTo(-20, 1);
    expect(m.rmsDbfs).toBeCloseTo(-23.01, 1);
    await expect(measure("ffmpeg", `${wav}.missing`)).rejects.toMatchObject({ code: "MEASURE_FAILED" });
    await expect(measure("no-ffmpeg", wav)).rejects.toMatchObject({ code: "FFMPEG_MISSING" });
  });
});

describe("parsers", () => {
  it("reads favorites and processes", () => {
    const fav = (n: string) => `<prop.pair><key>Name</key><ustring>${n}</ustring></prop.pair><prop.pair><key>Settings</key></prop.pair>`;
    expect(parseFavorites(fav("Voz &amp; r&#xE1;dio") + fav("B"))).toEqual(["Voz & rádio", "B"]);
    expect(parseProcess("\r\n123|D:\\ADOBE\\Adobe Audition 2027\\Adobe Audition.exe\r\n")).toEqual({ pid: 123, path: "D:\\ADOBE\\Adobe Audition 2027\\Adobe Audition.exe" });
    expect(parseProcess("")).toBeNull();
  });
});
