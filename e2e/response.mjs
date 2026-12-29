// Measures what an effect does, inserted on one track over a known signal: its gain at chosen tones, or the
// time curve of its gain on a level step. Settings are written by name with audition_session_edit.
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

let count = 0;

/** A 32-bit float stereo WAV; sample(t) gives the value at time t, in seconds. */
export function floatWav(seconds, rate, sample) {
  const frames = Math.round(seconds * rate), b = Buffer.alloc(44 + frames * 8);
  b.write("RIFF", 0); b.writeUInt32LE(36 + frames * 8, 4); b.write("WAVEfmt ", 8); b.writeUInt32LE(16, 16);
  b.writeUInt16LE(3, 20); b.writeUInt16LE(2, 22); b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 8, 28);
  b.writeUInt16LE(8, 32); b.writeUInt16LE(32, 34); b.write("data", 36); b.writeUInt32LE(frames * 8, 40);
  for (let i = 0; i < frames; i++) { const v = sample(i / rate); b.writeFloatLE(v, 44 + i * 8); b.writeFloatLE(v, 48 + i * 8); }
  return b;
}

async function setup(call, dir, effect, rate, wav) {
  const file = join(dir, `${effect}-${process.pid}-${++count}`);
  await writeFile(`${file}.wav`, wav);
  const source = await call("open", { path: `${file}.wav` });
  let session = await call("create_session", { path: `${file}.sesx`, sampleRate: rate });
  const track = await call("add_track", { document: session.id, name: "T" });
  await call("add_clip", { document: session.id, track: track.id, source: source.id });
  await call("save", { document: session.id });
  session = (await call("session_edit", { document: session.id, changes: [{ track: "T", insert: effect }] })).document;
  return {
    source,
    /** Writes the settings by name, and returns what audition_session_edit verified. */
    async set(settings) {
      const r = await call("session_edit", { document: session.id, changes: Object.entries(settings).map(([parameter, value]) => ({ track: "T", component: "slot0", parameter, value })) });
      session = r.document;
      return r.verified;
    },
    async mix(use) {
      const mix = await call("mixdown", { document: session.id });
      try { return await use(mix); } finally { await call("close", { document: mix.id, discard: true }); }
    },
    async close() {
      await call("close", { document: session.id, discard: true });
      await call("close", { document: source.id, discard: true });
    },
  };
}

/**
 * Gain in dB at each tone, effect against the signal itself, for each group of settings in turn.
 * The tones last 24 s, so the effect's first moments weigh little in the average.
 */
export async function toneResponse(call, dir, { effect, tones, rate = 48000, amplitude = 0.01 }, steps) {
  const wav = floatWav(24, rate, (t) => tones.reduce((s, f, k) => s + amplitude * Math.sin(2 * Math.PI * f * t + k), 0));
  const rig = await setup(call, dir, effect, rate, wav);
  const levels = async (id) => {
    const l = await call("analyze", { document: id, detail: "full", silenceDb: -100 });
    return tones.map((f) => l.tones.list.find((t) => Math.abs(t.hz - f) < 0.5)?.db ?? null);
  };
  try {
    const dry = await levels(rig.source.id);
    const out = [];
    for (const settings of steps) {
      const verified = await rig.set(settings);
      const wet = await rig.mix((m) => levels(m.id));
      out.push({ settings, verified: verified.every((c) => c.ok), gain: Object.fromEntries(tones.map((f, i) => [f, wet[i] === null ? null : +(wet[i] - dry[i]).toFixed(2)])) });
    }
    return out;
  } finally { await rig.close(); }
}

/**
 * A 1 kHz tone at -40 dBFS steps to -10 dBFS at 1 s and back at 2 s. Returns, per group of settings, the gain
 * reduction it settles at and the ms it takes to reach 63 % and 90 % of it, and of its recovery.
 */
export async function stepResponse(call, dir, effect, base, steps) {
  const level = (t) => (t >= 1 && t < 2 ? 10 ** (-10 / 20) : 10 ** (-40 / 20));
  const rig = await setup(call, dir, effect, 48000, floatWav(3, 48000, (t) => level(t) * Math.sin(2 * Math.PI * 1000 * t)));
  try {
    await rig.set(base);
    const out = [];
    for (const settings of steps) {
      await rig.set(settings);
      const path = join(dir, `step-${process.pid}-${++count}.wav`);
      await rig.mix((m) => call("export", { document: m.id, path, format: "wav", bitDepth: 32 }));
      const x = await readFile(path);
      let at = 12;
      while (x.toString("latin1", at, at + 4) !== "data") at += 8 + x.readUInt32LE(at + 4);
      // Peak level of each 1 ms, one cycle of the tone, against the level that went in.
      const reduction = [];
      for (let i = 0; (i + 1) * 48 * 8 + at + 8 <= x.length; i++) {
        let s = 0;
        for (let j = i * 48; j < (i + 1) * 48; j++) s += x.readFloatLE(at + 8 + j * 8) ** 2;
        reduction.push(20 * Math.log10(level((i + 0.5) / 1000)) - (10 * Math.log10(s / 48) + 3.0103));
      }
      const up = reduction.slice(1000, 2000), down = reduction.slice(2000, 3000);
      const settled = up.slice(800, 990).reduce((s, v) => s + v, 0) / 190, from = down[0];
      const when = (arr, test) => arr.findIndex(test);
      out.push({
        settings, reductionDb: +settled.toFixed(2),
        attack63: when(up, (v) => v >= 0.632 * settled), attack90: when(up, (v) => v >= 0.9 * settled),
        release63: when(down, (v) => v <= from * (1 - 0.632)), release90: when(down, (v) => v <= from * 0.1),
      });
    }
    return out;
  } finally { await rig.close(); }
}

/** A 32-bit float mono WAV; sample(t) gives the value at time t, in seconds. */
export function monoWav(seconds, rate, sample) {
  const frames = Math.round(seconds * rate), b = Buffer.alloc(44 + frames * 4);
  b.write("RIFF", 0); b.writeUInt32LE(36 + frames * 4, 4); b.write("WAVEfmt ", 8); b.writeUInt32LE(16, 16);
  b.writeUInt16LE(3, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 4, 28);
  b.writeUInt16LE(4, 32); b.writeUInt16LE(32, 34); b.write("data", 36); b.writeUInt32LE(frames * 4, 40);
  for (let i = 0; i < frames; i++) b.writeFloatLE(sample(i / rate), 44 + i * 4);
  return b;
}

/** RMS of each channel of a 32-bit float WAV over its middle half, in dBFS; null for a channel below -140 dBFS. */
export function channelRms(buffer) {
  let p = 12, channels = 0, data;
  while (p + 8 <= buffer.length) {
    const id = buffer.toString("ascii", p, p + 4), size = buffer.readUInt32LE(p + 4);
    if (id === "fmt ") {
      if (buffer.readUInt16LE(p + 8) !== 3 || buffer.readUInt16LE(p + 22) !== 32) throw new Error("not a 32-bit float WAV");
      channels = buffer.readUInt16LE(p + 10);
    }
    if (id === "data") data = { start: p + 8, size };
    p += 8 + size + (size % 2);
  }
  const frames = data.size / 4 / channels, from = Math.floor(frames / 4), to = Math.floor((frames * 3) / 4);
  return Array.from({ length: channels }, (_, c) => {
    let sum = 0;
    for (let i = from; i < to; i++) sum += buffer.readFloatLE(data.start + (i * channels + c) * 4) ** 2;
    const db = 10 * Math.log10(sum / (to - from));
    return db < -140 ? null : Number(db.toFixed(3));
  });
}
