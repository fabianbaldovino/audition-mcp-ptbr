// Tests every tool in the open Audition, on files it creates itself. Results go to e2e/results/.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, floatSine, noise, sine } from "./client.mjs";
import { rig } from "./effect-rig.mjs";
import { channelRms, monoWav, stepResponse, toneResponse } from "./response.mjs";
import { runChain, syntheticVoice, toneDb } from "./voice.mjs";

const out = new URL("./results/", import.meta.url);
await mkdir(out, { recursive: true });
const dir = await mkdtemp(join(tmpdir(), "audition-mcp e2e ção "));
const { call, client } = await connect();
const report = [];
// The epsilon only absorbs binary rounding: -20.3 - -20 is 0.3000000000000007.
const near = (a, b, tolerance = 0.2) => assert.ok(Math.abs(a - b) <= tolerance + 1e-9, `${a} is not within ${tolerance} of ${b}`);
const refuses = (code, promise) => assert.rejects(promise, { code });

// E2E_ONLY="regex" runs only the steps whose name matches, to re-run what failed.
const only = process.env.E2E_ONLY ? new RegExp(process.env.E2E_ONLY) : null;

async function step(name, run) {
  if (only && !only.test(name)) return;
  const t = Date.now();
  try {
    const note = await run();
    report.push({ name, ok: true, ms: Date.now() - t, note });
  } catch (e) {
    report.push({ name, ok: false, ms: Date.now() - t, error: e.message });
  }
  const r = report.at(-1);
  console.log(`${r.ok ? "PASS" : "FAIL"} ${name} (${r.ms} ms)${r.error ? ` :: ${r.error}` : ""}${r.note ? ` :: ${JSON.stringify(r.note)}` : ""}`);
  if (r.error?.includes("TIMEOUT")) await finish();
}

async function finish() {
  await writeFile(new URL("report.json", out), JSON.stringify(report, null, 1));
  console.log(`${report.filter((r) => r.ok).length}/${report.length} passed`);
  await client.close();
  process.exit(report.every((r) => r.ok) ? 0 : 1);
}

const before = new Set((await call("status")).documents.map((d) => d.id));
const wav = join(dir, "seno é.wav");
await writeFile(wav, sine(10));
let doc, session, track, clip, mix;

await step("open a file with accents and spaces in its path", async () => {
  doc = await call("open", { path: wav });
  assert.equal(doc.kind, "waveform"); assert.equal(doc.sampleRate, 48000); near(doc.duration, 10, 0.001);
});
await step("measure the open document", async () => { const m = await call("analyze", { document: doc.id }); near(m.integratedLufs, -20); near(m.truePeakDbtp, -20); return m; });
await step("listen to the open document", async () => {
  const l = await call("analyze", { document: doc.id, detail: "full", curvePoints: 5 });
  near(l.tones.list.find((t) => Math.abs(t.hz - 997) < 1).hz, 997, 0.01);
  near(l.loudness.momentaryMax.lufs, -20, 0.1);
  assert.equal(l.loudness.curve.length, 5);
  assert.equal(l.timeline.clipped.count, 0);
  return { durationS: l.durationS, midsDb: l.bands.find((b) => b.name === "mids").db };
});
await step("crop a range", async () => { await call("invoke", { document: doc.id, commands: ["Edit.Crop"], start: 2, end: 6 }); near((await call("document", { document: doc.id })).duration, 4, 0.001); });
await step("undo", async () => { await call("invoke", { document: doc.id, commands: ["Edit.Undo"] }); near((await call("document", { document: doc.id })).duration, 10, 0.001); });
await step("silence a range, seen in the unsaved audio", async () => {
  await call("invoke", { document: doc.id, commands: ["Effects.Silence"], start: 0, end: 5 });
  near((await call("analyze", { document: doc.id })).rmsDbfs, -26.02, 0.1);
  await call("invoke", { document: doc.id, commands: ["Edit.Undo"] });
});
await step("select, add a marker", async () => {
  await call("select", { document: doc.id, start: 1, end: 2 });
  await call("add_marker", { document: doc.id, name: "Início", start: 1, duration: 2, description: "é" });
  const [m] = (await call("document", { document: doc.id })).markers;
  assert.equal(m.name, "Início"); near(m.start, 1, 0.001); near(m.duration, 2, 0.001);
});
await step("transport", async () => {
  await call("transport", { document: doc.id, position: 1, loop: false });
  near((await call("document", { document: doc.id })).playhead, 1, 0.01);
});
await step("refuse to close unsaved work", () => refuses("UNSAVED", call("close", { document: doc.id })));
for (const format of ["wav", "mp3", "flac", "aiff", "ogg", "aac"]) {
  await step(`export ${format}`, async () => {
    const path = join(dir, `x.${format}`);
    await call("export", { document: doc.id, path, format });
    near((await call("analyze", { path })).integratedLufs, -20, 0.3);
  });
}
await step("export 44.1 kHz, 24-bit, mono", async () => {
  const path = join(dir, "c.wav");
  await call("export", { document: doc.id, path, format: "wav", sampleRate: 44100, bitDepth: 24, channels: 1 });
  const d = await call("open", { path });
  assert.deepEqual([d.sampleRate, d.bitDepth, d.channels], [44100, 24, 1]);
  await call("close", { document: d.id });
});
await step("refuse to overwrite", () => refuses("FILE_EXISTS", call("export", { document: doc.id, path: wav, format: "wav" })));
await step("save under a new path", async () => { await call("save", { document: doc.id, path: join(dir, "s.wav") }); assert.equal((await call("document", { document: doc.id })).dirty, false); });
await step("favorites", () => call("favorites"));
await step("commands", async () => { const c = await call("commands", { search: "Effects." }); assert.ok(c.length > 60); return c.length; });
await step("script", async () => assert.equal(await call("script", { code: "return app.version + args.x", args: { x: "é" } }), "27.0.1é"));

await step("create a session", async () => { session = await call("create_session", { path: join(dir, "sessão.sesx") }); assert.equal(session.kind, "multitrack"); });
await step("add and update tracks", async () => {
  track = await call("add_track", { document: session.id, name: "Voz" });
  const bus = await call("add_track", { document: session.id, kind: "bus", name: "Bus" });
  assert.equal(bus.kind, "bus");
  assert.equal((await call("update_track", { document: session.id, track: track.id, solo: true })).solo, true);
  await call("update_track", { document: session.id, track: track.id, solo: false });
  await call("remove_track", { document: session.id, track: bus.id });
});
await step("add and move a clip", async () => {
  clip = await call("add_clip", { document: session.id, track: track.id, source: doc.id });
  near((await call("move_clip", { document: session.id, clip: clip.id, start: 1 })).start, 1, 0.001);
  await call("move_clip", { document: session.id, clip: clip.id, start: 0 });
});
await step("split, remove and trim clips", async () => {
  const t = await call("cut_clip", { document: session.id, clip: clip.id, position: 8, action: "split" });
  assert.equal(t.clips.length, 2);
  await call("remove_clip", { document: session.id, clip: t.clips.find((c) => c.start > 7).id });
  const left = (await call("document", { document: session.id })).tracks.find((x) => x.id === track.id).clips;
  assert.equal(left.length, 1);
  const trimmed = await call("cut_clip", { document: session.id, clip: left[0].id, position: 6, action: "trimEnd" });
  near(trimmed.clips[0].duration, 6, 0.001);
});
await step("mixdown keeps the level", async () => { mix = await call("mixdown", { document: session.id }); near((await call("analyze", { document: mix.id })).integratedLufs, -20); await call("close", { document: mix.id, discard: true }); });
await step("set volume in the saved session", async () => {
  const r = await call("session_edit", { document: session.id, changes: [{ track: "Voz", volumeDb: -6 }, { track: "mix", volumeDb: -4 }] });
  session = r.document;
  mix = await call("mixdown", { document: session.id });
  near((await call("analyze", { document: mix.id })).integratedLufs, -30);
  await call("close", { document: mix.id, discard: true });
});
await step("listen to a session through a temporary mixdown", async () => {
  const before = (await call("status")).documents.map((d) => d.id).sort();
  const l = await call("analyze", { document: session.id, detail: "full" });
  assert.deepEqual((await call("status")).documents.map((d) => d.id).sort(), before, "the mixdown was left open");
  near(l.levels.integratedLufs, -30);
  const tone = l.tones.list.find((t) => Math.abs(t.hz - 997) < 1);
  near(tone.hz, 997, 0.01);
  assert.equal(tone.steady, true);
  assert.equal(l.stereo.correlation, 1);
  return { tone, bands: l.bands.length, loudness: l.loudness.momentaryMax };
});
await step("set fades and clip gain", async () => {
  const name = (await call("session_read", { document: session.id })).tracks.find((t) => t.name === "Voz").clips[0].id;
  session = (await call("session_edit", { document: session.id, changes: [{ clip: name, volumeDb: 4, fadeIn: 1, fadeOut: 1 }] })).document;
  await call("save", { document: session.id });
  const c = (await call("session_read", { document: session.id })).tracks.find((t) => t.name === "Voz").clips[0];
  near(c.volumeDb, 4, 0.01);
});
await step("add an effect and set it", async () => {
  await call("add_effect", { document: session.id, track: track.id, effect: "Effects.ParametricEQ" });
  await call("save", { document: session.id });
  const voz = async () => (await call("session_read", { document: session.id })).tracks.find((x) => x.name === "Voz");
  const [eq] = (await voz()).effects.filter((e) => e.id.startsWith("slot"));
  assert.ok(eq, "the effect is not in the track's rack");
  const gain = eq.parameters.find((p) => p.name === "Gain");
  session = (await call("session_edit", { document: session.id, changes: [{ track: "Voz", component: eq.id, parameter: String(gain.index), value: 0.5 }] })).document;
  await call("save", { document: session.id });
  near((await voz()).effects.find((e) => e.id === eq.id).parameters.find((p) => p.index === gain.index).value, 0.5, 1e-6);
  return { id: eq.id, type: eq.type, name: eq.name, parameters: eq.parameters.length };
});
if (!only) await copyFile(join(dir, "sessão.sesx"), new URL("session.sesx", out));

// Effect settings, proven by measurement: each value is written with session_edit, the session is mixed down
// and measured against what the setting must do, and Audition must save the same value back.
const proofs = [];
/** cut(m) is how many dB the effect removes from the clean signal. */
async function prove(name, effect, signal, run) {
  await step(name, async () => {
    const r = await rig(call, dir, effect, signal);
    try {
      const clean = (await r.dry()).rmsDbfs;
      const results = await run({
        cut: async (values) => { await r.set(values); return +(clean - (await r.measure()).rmsDbfs).toFixed(2); },
        level: async (values) => { await r.set(values); return r.measure(); },
      });
      const saved = (await r.resaved()).parameters;
      for (const [key, value] of Object.entries(results.written)) {
        const p = saved.find((x) => String(x.index) === key || x.name === key);
        near(p.value, value, 1e-6);
      }
      proofs.push({ name, ...results.evidence });
      return results.evidence;
    } finally {
      await r.close();
    }
  });
}

await prove("ParametricEQ: Gain 0.75 is +12 dB, 0.5 is -24 dB", "Effects.ParametricEQ", sine(10), async ({ level }) => {
  const up = (await level({ 24: 0.75 })).rmsDbfs, down = (await level({ 24: 0.5 })).rmsDbfs;
  near(up, -23.01 + 12, 0.1); near(down, -23.01 - 24, 0.1);
  return { written: { 24: 0.5 }, evidence: { up, down } };
});
await prove("HardLimit: ceiling 0.75 holds the peak at -25 dBFS", "Effects.HardLimit", sine(10), async ({ level }) => {
  const peak = (await level({ 0: 0.75 })).samplePeakDbfs;
  near(peak, -25, 0.1);
  return { written: { 0: 0.75 }, evidence: { peak } };
});
for (const compressor of ["Effects.SingleBandCompressor", "Effects.TubeModeledCompressor"]) {
  // Above the threshold T a compressor of ratio R removes (L - T)(1 - 1/R) dB, whatever level L its detector reads.
  await prove(`${compressor.slice(8)}: output gain, threshold and ratio`, compressor, sine(10), async ({ cut }) => {
    const gain = -(await cut({ "Output Gain": 6 }));
    const at30 = await cut({ "Output Gain": 0, Threshold: -30, Ratio: 4 });
    const at40 = await cut({ Threshold: -40 });
    const ratio2 = await cut({ Ratio: 2 });
    near(gain, 6, 0.05);
    near(at40 - at30, 10 * (1 - 1 / 4), 0.15);
    near(at40 / ratio2, (1 - 1 / 4) / (1 - 1 / 2), 0.02);
    return { written: { "Output Gain": 0, Threshold: -40, Ratio: 2 }, evidence: { gain, at30, at40, ratio2 } };
  });
}
await prove("DeEsser: threshold and center frequency", "Effects.DeEsser", sine(10, 48000, 6100), async ({ cut }) => {
  const open = await cut({ Threshold: 0 });
  const low = await cut({ Threshold: -50 });
  const away = await cut({ "Center Frequency": 1000 });
  const on = await cut({ "Center Frequency": 6100 });
  assert.ok(open < 0.5 && low > open + 6, `threshold: ${open} dB at 0 dB, ${low} dB at -50 dB`);
  assert.ok(away < 0.5 && on > away + 8, `center: ${away} dB at 1000 Hz, ${on} dB at 6100 Hz`);
  return { written: { Threshold: -50, "Center Frequency": 6100 }, evidence: { open, low, away, on } };
});
await prove("DeHummer: frequency, gain and harmonics", "Effects.DeHummer", sine(10, 48000, 60), async ({ cut }) => {
  const depth = await cut({ Gain: -10 });
  const moved = await cut({ Frequency: 50, Gain: -60 });
  const at60 = await cut({ Frequency: 60 });
  const one = await cut({ Frequency: 30, "Number of Harmonics": 1 });
  const two = await cut({ "Number of Harmonics": 2 });
  near(depth, 10, 0.5);
  assert.ok(at60 > moved + 20, `frequency: ${at60} dB at 60 Hz, ${moved} dB at 50 Hz`);
  assert.ok(one < 1 && two > 20, `harmonics of 30 Hz: ${one} dB with 1, ${two} dB with 2`);
  return { written: { Frequency: 30, Gain: -60, "Number of Harmonics": 2 }, evidence: { depth, moved, at60, one, two } };
});
for (const [effect, least] of [["Effects.DeNoise", 20], ["Effects.DeReverb", 5]]) {
  await prove(`${effect.slice(8)}: amount`, effect, noise(10), async ({ cut }) => {
    const none = await cut({ Amount: 0 }), half = await cut({ Amount: 0.4 }), full = await cut({ Amount: 1 });
    assert.ok(Math.abs(none) < 0.1 && half > 1 && full > half && full > least, `cut: ${none}, ${half}, ${full} dB at 0, 0.4, 1`);
    return { written: { Amount: 1 }, evidence: { none, half, full } };
  });
  // After playback Audition saves the block with what the effect learned appended (32,820 bytes): Amount still reads,
  // sets and governs the sound as in the short block.
  await step(`${effect.slice(8)}: amount in the block saved after playback`, async () => {
    const r = await rig(call, dir, effect, noise(10));
    try {
      const clean = (await r.dry()).rmsDbfs;
      await r.play(5);
      const block = () => {
        const m = /<presetChunkData><!\[CDATA\[([^\]]*)\]\]>/.exec(readFileSync(r.path, "utf8"));
        return Buffer.from(m[1], "base64").length;
      };
      const length = block();
      assert.ok(length > 36, `block is ${length} bytes after playback`);
      const cut = async (Amount) => {
        const e = await r.set({ Amount });
        assert.ok(e.verified.every((c) => c.ok), JSON.stringify(e.verified));
        return +(clean - (await r.measure()).rmsDbfs).toFixed(2);
      };
      const none = await cut(0), half = await cut(0.4), full = await cut(1);
      assert.ok(Math.abs(none) < 0.1 && half > 1 && full > half && full > least, `cut: ${none}, ${half}, ${full} dB at 0, 0.4, 1`);
      assert.equal(block(), length);
      near((await r.resaved()).parameters.find((p) => p.name === "Amount").value, 1, 1e-6);
      return { length, none, half, full };
    } finally { await r.close(); }
  });
}
await step("insert, reorder and remove rack effects without a window", async () => {
  const r = await rig(call, dir, null, sine(5));
  try {
    // A track with no rack: the rack is written, then the EQ's output gain is set to +12 dB.
    const first = await r.edit([{ insert: "ParametricEQ" }, { component: "slot0", parameter: "24", value: 0.75 }]);
    assert.ok(first.verified.every((c) => c.ok));
    const boosted = (await r.measure()).rmsDbfs;
    near(boosted, -23.01 + 12, 0.05);
    // A limiter in front, its ceiling at -25 dBFS: the EQ moves to slot 1 and lifts the limited peak by 12 dB.
    await r.edit([{ insert: "HardLimit", position: 0 }, { component: "slot0", parameter: "0", value: 0.75 }]);
    const fx = (await r.read()).effects.filter((e) => e.id.startsWith("slot"));
    assert.deepEqual(fx.map((e) => [e.id, e.type]), [["slot0", "e0b23f05-f1a7-4ef7-9b50-7ec3e3002058"], ["slot1", "8edcd326-33de-4a4d-985b-f1bf48ed1427"]]);
    const chained = (await r.measure()).samplePeakDbfs;
    near(chained, -25 + 12, 0.1);
    const removed = await r.edit([{ component: "slot0", remove: true }]);
    assert.deepEqual(removed.verified.map((c) => [c.field, c.found]), [["rack", "1:ParametricEQ"]]);
    near((await r.measure()).rmsDbfs, boosted, 0.05);
    // On a clip: its own rack, first in the clip as Audition writes it.
    const clip = (await r.read()).clips[0].id;
    await r.edit([{ clip, insert: "ParametricEQ" }, { clip, component: "slot0", parameter: "24", value: 0.5 }]);
    near((await r.measure()).rmsDbfs, -23.01 + 12 - 24, 0.05);
    const xml = await readFile(r.path, "utf8");
    return { boosted, chained, clipRackFirst: /<audioClip\b[^>]*>\s*<effectsRack/.test(xml), slotAsSaved: /<slot\b[^>]*slotIndex="1"[^>]*>\s*<component\b[^>]*>/.exec(xml)?.[0] };
  } finally { await r.close(); }
});
await step("insert out of order in one request, verified on the rack it leaves and measured", async () => {
  const r = await rig(call, dir, null, sine(5));
  try {
    // The EQ goes in first and is set; the limiter then goes in front of it, so the EQ ends in slot 1.
    const edit = await r.edit([
      { insert: "ParametricEQ", position: 0 }, { component: "slot0", parameter: "Output Gain", value: 12 },
      { insert: "HardLimit", position: 0 }, { component: "slot0", parameter: "Ceiling", value: -25 },
    ]);
    assert.ok(edit.verified.every((c) => c.ok), JSON.stringify(edit.verified));
    const rack = edit.verified.find((c) => c.field === "rack");
    assert.equal(rack.found, "0:HardLimit 1:ParametricEQ");
    assert.ok(edit.verified.some((c) => c.field === "slot1.Output Gain" && c.found === 12));
    // Limited to -25 dBFS, then lifted 12 dB: the other order would give -25.
    const peak = (await r.measure()).samplePeakDbfs;
    near(peak, -13, 0.1);
    return { rack: rack.found, peak };
  } finally { await r.close(); }
});
await step("route a track through a bus and back to the mix", async () => {
  const r = await rig(call, dir, null, sine(5));
  try {
    await call("add_track", { document: r.session().id, kind: "bus", name: "Bus Voz" });
    await call("save", { document: r.session().id });
    // A bus at -6 dB: nothing changes until the track goes through it.
    await r.edit([{ track: "Bus Voz", volumeDb: -6 }]);
    const alone = (await r.measure()).rmsDbfs;
    const routed = await r.edit([{ output: "Bus Voz" }]);
    assert.ok(routed.verified.some((c) => c.field === "output" && c.ok));
    const through = (await r.measure()).rmsDbfs;
    await refuses("LOOP", r.edit([{ track: "Bus Voz", output: "Bus Voz" }]));
    await r.edit([{ output: "mix" }]);
    const back = (await r.measure()).rmsDbfs;
    near(alone, -23.01, 0.05); near(through, -29.01, 0.05); near(back, -23.01, 0.05);
    return { alone, through, back };
  } finally { await r.close(); }
});
await step("route a mono track into a stereo bus, measured on each channel", async () => {
  // A mono 1 kHz tone at -23.01 dBFS RMS on a mono track; a stereo bus.
  const work = await mkdtemp(join(dir, "mono-"));
  await writeFile(join(work, "m.wav"), monoWav(4, 48000, (t) => 0.1 * Math.sin(2 * Math.PI * 1000 * t)));
  const source = await call("open", { path: join(work, "m.wav") });
  let session = await call("create_session", { path: join(work, "m.sesx") });
  try {
    const track = await call("add_track", { document: session.id, name: "Mono", channels: 1 });
    await call("add_clip", { document: session.id, track: track.id, source: source.id });
    await call("add_track", { document: session.id, kind: "bus", name: "Bus" });
    await call("save", { document: session.id });
    const levels = {};
    for (const [route, busDb] of [["mix", 0], ["Bus", 0], ["Bus", -6]]) {
      for (const pan of [-100, 0, 100]) {
        const edit = await call("session_edit", { document: session.id, changes: [{ track: "Mono", pan, output: route }, { track: "Bus", volumeDb: busDb }] });
        session = edit.document;
        assert.ok(edit.verified.every((c) => c.ok), JSON.stringify(edit.verified));
        const mix = await call("mixdown", { document: session.id });
        const out = join(work, `mix-${route}${busDb}${pan}.wav`);
        await call("export", { document: mix.id, path: out, format: "wav", bitDepth: 32 });
        await call("close", { document: mix.id, discard: true });
        levels[`${route} ${busDb} dB, pan ${pan}`] = channelRms(await readFile(out));
      }
    }
    // Centred, the mono signal reaches both channels at its own level; panned hard, one channel at that level and
    // the other at least 100 dB under it. The bus passes it unchanged at 0 dB and takes 6 dB off at -6 dB.
    for (const [key, [left, right]] of Object.entries(levels)) {
      const level = -23.01 + (key.startsWith("Bus -6") ? -6 : 0);
      const pan = Number(key.split("pan ")[1]);
      if (pan <= 0) near(left, level, 0.02); else assert.ok(left === null || left < level - 100, `${key}: ${left}`);
      if (pan >= 0) near(right, level, 0.02); else assert.ok(right === null || right < level - 100, `${key}: ${right}`);
    }
    return levels;
  } finally {
    await call("close", { document: session.id, discard: true });
    await call("close", { document: source.id, discard: true });
  }
});
// Units: every scale src/session/units.ts and preset-chunk.ts offer, written by name and measured.
/** The RBJ cookbook peaking filter, which Audition's bands match. */
function peaking(f, f0, gainDb, q, rate = 48000) {
  const A = 10 ** (gainDb / 40), w0 = (2 * Math.PI * f0) / rate, alpha = Math.sin(w0) / (2 * q), w = (2 * Math.PI * f) / rate;
  const h = ([c0, c1, c2]) => Math.hypot(c0 + c1 * Math.cos(w) + c2 * Math.cos(2 * w), c1 * Math.sin(w) + c2 * Math.sin(2 * w));
  return 20 * Math.log10(h([1 + alpha * A, -2 * Math.cos(w0), 1 - alpha * A]) / h([1 + alpha / A, -2 * Math.cos(w0), 1 - alpha / A]));
}
await step("unit: ParametricEQ bands, shelves and filters in Hz, dB and Q", async () => {
  const r = await toneResponse(call, dir, { effect: "ParametricEQ", tones: [30, 80, 100, 125, 200, 250, 500, 1000, 2000, 4000] }, [
    { "Band 1 Frequency": 100, "Band 1 Q": 2.5, "Band 1 Gain": -24 },
    { "Band 1 Q": 0.5 },
    { "Band 1 Q": 2.5, "Band 1 Gain": 12 },
    { "Band 1 On": 0, "Low Shelf Frequency": 200, "Low Shelf Gain": 24 },
    { "Low Shelf On": 0, "High Pass On": 1, "High Pass Frequency": 500, "High Pass Slope": 24 },
    { "High Pass Slope": 12 },
    { "High Pass On": 0, "Low Pass On": 1, "Low Pass Frequency": 2000 },
  ]);
  const g = r.map((x) => x.gain);
  assert.ok(r.every((x) => x.verified));
  near(g[0][100], -24, 0.15); near(g[0][80], peaking(80, 100, -24, 2.5), 0.3); near(g[0][125], peaking(125, 100, -24, 2.5), 0.3);
  near(g[1][250], peaking(250, 100, -24, 0.5), 0.3);
  near(g[2][100], 12, 0.15);
  // A first-order shelf: its full gain far below, 3 dB short of it at its frequency.
  near(g[3][30], 24, 0.3); near(g[3][200], 21, 0.3);
  // Filters are 3 dB down at their frequency; an octave away, about their slope further.
  near(g[4][500], -3.01, 0.1); near(g[4][250] - g[4][500], -21, 1.5);
  near(g[5][500], -3.01, 0.1); near(g[5][250] - g[5][500], -9.3, 1.5);
  near(g[6][2000], -3.01, 0.1); near(g[6][4000] - g[6][2000], -21.7, 1.5);
  return g;
});
await step("unit: frequencies follow the session's sample rate (44.1 kHz)", async () => {
  const eq = await toneResponse(call, dir, { effect: "ParametricEQ", rate: 44100, tones: [700, 1000, 1300] }, [{ "High Pass On": 1, "High Pass Frequency": 1000 }]);
  const notch = await toneResponse(call, dir, { effect: "NotchFilter", rate: 44100, tones: [700, 1000, 1300] },
    [{ "Notch 1 Frequency": 1000, "Notch 1 Gain": -48, "Notch 2 On": 0, "Notch 3 On": 0, "Notch 4 On": 0, "Notch 5 On": 0, "Notch 6 On": 0 }]);
  near(eq[0].gain[1000], -3.01, 0.1); near(notch[0].gain[1000], -48, 0.3);
  return { eq: eq[0].gain, notch: notch[0].gain };
});
await step("unit: NotchFilter frequency and depth", async () => {
  const off = { "Notch 2 On": 0, "Notch 3 On": 0, "Notch 4 On": 0, "Notch 5 On": 0, "Notch 6 On": 0 };
  const r = await toneResponse(call, dir, { effect: "NotchFilter", tones: [500, 1000, 2000] }, [
    { ...off, "Notch 1 Frequency": 1000, "Notch 1 Gain": -48 }, { "Notch 1 Gain": -25 }, { "Notch 1 Frequency": 2000 }, { "Notch 1 On": 0 },
  ]);
  const g = r.map((x) => x.gain);
  near(g[0][1000], -48, 0.3); near(g[1][1000], -25, 0.3); near(g[2][2000], -25, 0.3); near(g[2][1000], 0, 0.3); near(g[3][2000], 0, 0.3);
  return g;
});
await step("unit: HardLimit input boost and ceiling in dB", async () => {
  // The tone peaks at -40 dBFS.
  const r = await toneResponse(call, dir, { effect: "HardLimit", tones: [1000] }, [{ "Input Boost": 0 }, { "Input Boost": -50 }, { "Input Boost": 25, Ceiling: -25 }]);
  // At 0 dB of boost and a -0.1 dBFS ceiling, nothing; boosted by 25 dB to -15 dBFS, held at a -25 dBFS ceiling.
  near(r[0].gain[1000], 0, 0.15); near(r[1].gain[1000], -50, 0.15); near(r[2].gain[1000], 15, 0.2);
  return r.map((x) => x.gain[1000]);
});
for (const compressor of ["SingleBandCompressor", "TubeModeledCompressor"]) {
  await step(`unit: ${compressor} attack and release in ms, on a level step`, async () => {
    const r = await stepResponse(call, dir, compressor, { Threshold: -30, Ratio: 10 },
      [{ Attack: 10, Release: 100 }, { Attack: 30 }, { Attack: 100 }, { Attack: 10, Release: 300 }]);
    // The gain reduction reaches 63 % of its final dB in 1 to 1.3 times the attack, and recovers 90 % in 0.6 to 0.9 times the release.
    const attacks = [10, 30, 100], ratios = r.slice(0, 3).map((x, i) => x.attack63 / attacks[i]);
    assert.ok(ratios.every((q) => q >= 1 && q <= 1.3), `attack ratios ${ratios}`);
    const releases = [[r[0], 100], [r[3], 300]].map(([x, ms]) => x.release90 / ms);
    assert.ok(releases.every((q) => q >= 0.6 && q <= 0.9), `release ratios ${releases}`);
    return r.map(({ settings, ...x }) => x);
  });
}
await step("unit: Dynamics gate, compressor, expander and limiter, by their static curves", async () => {
  const at = async (amplitude, steps) => (await toneResponse(call, dir, { effect: "Dynamics", tones: [1000], amplitude }, steps)).map((x) => x.gain[1000]);
  // A tone at -20 dBFS, then at -40 dBFS.
  const comp = await at(0.1, [{ "Compressor On": 1, "Compressor Threshold": -30, "Compressor Ratio": 4 }, { "Compressor Ratio": 2 }, { "Compressor Makeup": 6 }]);
  near(comp[0], -7.5, 0.3); near(comp[1], -5, 0.3); near(comp[2] - comp[1], 6, 0.05);
  const expander = await at(0.01, [{ "Expander On": 1, "Expander Threshold": -30, "Expander Ratio": 2 }, { "Expander Ratio": 4 }, { "Expander Threshold": -50 }]);
  near(expander[0], -10, 0.1); near(expander[1], -30, 0.1); near(expander[2], 0, 0.05);
  const limiter = await at(0.1, [{ "Limiter On": 1, "Limiter Threshold": -30 }, { "Limiter Threshold": -45 }]);
  near(limiter[0], -10, 0.1); near(limiter[1], -25, 0.1);
  // The gate shuts a tone under its threshold: the tone is no longer heard at all.
  const gate = await at(0.01, [{ "AutoGate On": 1, "AutoGate Threshold": -30 }, { "AutoGate Threshold": -50 }]);
  assert.equal(gate[0], null); near(gate[1], 0, 0.05);
  const timing = await stepResponse(call, dir, "Dynamics", { "Compressor On": 1, "Compressor Threshold": -30, "Compressor Ratio": 10 },
    [{ "Compressor Attack": 10, "Compressor Release": 100 }, { "Compressor Attack": 30 }, { "Compressor Attack": 100 }, { "Compressor Attack": 10, "Compressor Release": 300 }]);
  const ratios = timing.slice(0, 3).map((x, i) => x.attack63 / [10, 30, 100][i]);
  assert.ok(ratios.every((q) => q >= 1 && q <= 1.3), `attack ratios ${ratios}`);
  return { comp, expander, limiter, gate, timing: timing.map(({ settings, ...x }) => x) };
});
await step("voice chain: analyze, build the chain the analysis calls for, mix down, analyze again", async () => {
  const file = join(dir, "voz sintética.wav");
  await writeFile(file, syntheticVoice());
  const r = await runChain(call, dir, file, join(dir, "voz tratada.wav"));
  const { before, after } = r;
  assert.deepEqual(r.plan.chain.map((e) => e.effect), ["NotchFilter", "AutoClickRemover", "DeNoise", "HardLimit"], r.plan.reasons.join("; "));
  assert.ok(r.verified.every((c) => c.ok));
  // The signal: 60 Hz hum and harmonics 3 and 5; the pitched voice is not steady, so it is not hum.
  assert.equal(before.hum?.hz, 60); assert.deepEqual(before.hum.harmonics, [1, 3, 5]);
  // Hum notched out: at least 30 dB down, or no longer heard.
  for (const hz of [60, 180, 300]) {
    const was = toneDb(r.raw.before, hz), now = toneDb(r.raw.after, hz);
    assert.ok(was !== null && (now === null || now - after.integratedLufs < was - before.integratedLufs - 30), `${hz} Hz: ${was} -> ${now}`);
  }
  assert.equal(after.hum, null);
  // Clicks: the peaks come down to the voice's own.
  assert.ok(after.samplePeakDbfs - after.shortTermMaxLufs < 18, `peak ${after.samplePeakDbfs}, short-term ${after.shortTermMaxLufs}`);
  // Loudness toward -16 LUFS, under the -1 dBFS ceiling (true peak can pass a sample-peak ceiling by a fraction of a dB).
  near(after.integratedLufs, -16, 1.5); assert.ok(after.samplePeakDbfs <= -1 + 0.01);
  // Room tone, against the voice: quieter after.
  assert.ok(after.roomToneDb - after.integratedLufs < before.roomToneDb - before.integratedLufs, `${before.roomToneDb} -> ${after.roomToneDb}`);
  return { reasons: r.plan.reasons, before, after };
});
await step("switch a rack effect off and on, on its slot", async () => {
  const r = await rig(call, dir, "Effects.ParametricEQ", sine(5));
  try {
    await r.set({ 24: 0.75 });
    const on = (await r.measure()).rmsDbfs;
    const off = await r.power(false);
    const bypassed = (await r.measure()).rmsDbfs;
    assert.equal((await r.effect()).powered, false);
    await r.power(true);
    const back = (await r.measure()).rmsDbfs;
    near(on, -23.01 + 12, 0.05); near(bypassed, -23.01, 0.05); near(back, on, 0.05);
    assert.ok(off.verified.some((c) => c.field === "slot0.powered" && c.ok));
    return { on, bypassed, back };
  } finally { await r.close(); }
});
await step("switch off an effect whose settings are opaque", async () => {
  const r = await rig(call, dir, "Effects.Distortion", sine(1));
  try {
    await r.power(false);
    // read back from the file Audition itself saved after reopening
    assert.equal((await r.effect()).powered, false);
    const xml = await readFile((await call("status")).documents.find((d) => d.id === r.session().id).path, "utf8");
    assert.match(xml, /<slot powered="false" slotIndex="0">\s*<component [^>]*name="Distorção"/);
  } finally { await r.close(); }
});
await step("measure a 16-bit document above 0 dBFS without clipping", async () => {
  // A float sine of peak 2.0 (+6.02 dBFS) pasted into a 16-bit document: Audition holds it in float until saved.
  const loud = join(dir, "loud.wav"), quiet = join(dir, "quiet16.wav");
  await writeFile(loud, floatSine(5, 2)); await writeFile(quiet, sine(5));
  const a = await call("open", { path: loud }), b = await call("open", { path: quiet });
  try {
    await call("invoke", { document: a.id, commands: ["Edit.SelectAll", "Edit.Copy"] });
    await call("invoke", { document: b.id, commands: ["Edit.SelectAll", "Edit.Paste"] });
    assert.equal((await call("document", { document: b.id })).bitDepth, 16);
    const m = await call("analyze", { document: b.id });
    near(m.samplePeakDbfs, 6.02, 0.01); near(m.truePeakDbtp, 6.0, 0.1);
    return m;
  } finally {
    await call("close", { document: b.id, discard: true });
    await call("close", { document: a.id, discard: true });
  }
});
await step("refuse an invalid edit with the session left open and untouched", async () => {
  const r = await rig(call, dir, "Effects.ParametricEQ", sine(1));
  try {
    const before = r.session().id;
    const backups = join(dir, "audition-mcp backups");
    const count = async () => (await readdir(backups).catch(() => [])).length;
    const n = await count();
    await refuses("BAD_VALUE", r.set({ 24: 120 }));
    const t51 = await call("add_track", { document: before, name: "Surround", channels: 6 });
    await call("save", { document: before });
    await refuses("NOT_SUPPORTED", call("session_edit", { document: before, changes: [{ track: "Surround", pan: 50 }] }));
    assert.ok((await call("status")).documents.some((d) => d.id === before), "the session was closed");
    assert.equal(await count(), n);
  } finally { await r.close(); }
});
await step("refuse a command that opens a dialog", async () => {
  const open = (await call("status")).documents.length;
  await refuses("MODAL_COMMAND", call("invoke", { document: doc.id, commands: ["Effects.Amplify"] }));
  // No '...' in any menu, yet each opens a window.
  for (const command of ["File.NewSession", "Effects.GenerateTones", "Preferences.General", "Multitrack.TrackColorDialog"]) {
    await refuses("MODAL_COMMAND", call("invoke", { document: doc.id, commands: [command] }));
  }
  await refuses("UNVERIFIED_COMMAND", call("invoke", { document: doc.id, commands: ["File.Quit"] }));
  // Nothing ran: no document was made or closed.
  assert.equal((await call("status")).documents.length, open);
});
await step("refuse settings that cannot be set", async () => {
  const r = await rig(call, dir, "Effects.Mastering", sine(1));
  try {
    const fx = await r.effect();
    assert.deepEqual(fx.parameters, []); assert.match(fx.note, /cannot read or set/);
    await refuses("NOT_EDITABLE", r.set({ 0: 1 }));
  } finally {
    await r.close();
  }
  const s = await rig(call, dir, "Effects.SingleBandCompressor", sine(1));
  // Field 5 of the compressor block is not identified; attack and release (3 and 4) now are.
  try { await refuses("NOT_EDITABLE", s.set({ 5: 1 })); } finally { await s.close(); }
});
if (!only) await writeFile(new URL("proofs.json", out), JSON.stringify(proofs, null, 1));

await step("close what the test opened", async () => {
  // Sessions first: Audition keeps a waveform open while a session uses it.
  const opened = (await call("status")).documents.filter((d) => !before.has(d.id)).sort((x, y) => (y.kind === "multitrack") - (x.kind === "multitrack"));
  for (const d of opened) await call("close", { document: d.id, discard: true });
  assert.deepEqual((await call("status")).documents.filter((d) => !before.has(d.id)), []);
});
await finish();
