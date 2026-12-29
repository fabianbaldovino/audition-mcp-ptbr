import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FFT } from "../src/analysis/fft.js";
import { listen, parseEburFrame, type Listening } from "../src/analysis/listen.js";

const RATE = 48000;
const dir = mkdtempSync(join(tmpdir(), "aumcp-listen-"));
const options = { silenceDb: -90, curvePoints: 10 };

/** A 32-bit float WAV of the given channels. */
function wav(name: string, channels: Float32Array[], rate = RATE): string {
  const frames = channels[0]!.length, c = channels.length;
  const b = Buffer.alloc(44 + frames * c * 4);
  b.write("RIFF", 0); b.writeUInt32LE(36 + frames * c * 4, 4); b.write("WAVEfmt ", 8); b.writeUInt32LE(16, 16);
  b.writeUInt16LE(3, 20); b.writeUInt16LE(c, 22); b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * c * 4, 28);
  b.writeUInt16LE(c * 4, 32); b.writeUInt16LE(32, 34); b.write("data", 36); b.writeUInt32LE(frames * c * 4, 40);
  for (let i = 0; i < frames; i++) for (let ch = 0; ch < c; ch++) b.writeFloatLE(channels[ch]![i]!, 44 + (i * c + ch) * 4);
  const path = join(dir, `${name}.wav`);
  writeFileSync(path, b);
  return path;
}

function random(seed: number) {
  let a = seed;
  const uniform = () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { uniform, gauss: () => Math.sqrt(-2 * Math.log(uniform() + 1e-12)) * Math.cos(2 * Math.PI * uniform()) };
}

const seconds = (s: number) => new Float32Array(Math.round(s * RATE));
const fill = (x: Float32Array, f: (t: number, i: number) => number) => { for (let i = 0; i < x.length; i++) x[i] = f(i / RATE, i); return x; };
const sine = (hz: number, amplitude: number, phase = 0) => (t: number) => amplitude * Math.sin(2 * Math.PI * hz * t + phase);
const white = (rms: number, seed: number) => { const r = random(seed); return () => rms * r.gauss(); };
const band = (l: Listening, name: string) => l.bands.find((b) => b.name === name)!.db!;
/** Within a tolerance stated by the test: a noise estimate over B Hz and T s varies by about 4.3/sqrt(B·T) dB. */
const near = (a: number, b: number, tolerance: number) => expect(Math.abs(a - b)).toBeLessThanOrEqual(tolerance);
const run = (name: string, channels: Float32Array[], rate?: number) => listen("ffmpeg", wav(name, channels, rate), options);

/** Pink noise with an exact 1/f spectrum, built in the frequency domain. */
function pink(length: number, rms: number, seed: number): Float32Array {
  const fft = new FFT(length), r = random(seed);
  const re = new Float64Array(length), im = new Float64Array(length);
  for (let k = 1; k < length / 2; k++) {
    const f = (k * RATE) / length;
    if (f < 10) continue;
    const phase = 2 * Math.PI * r.uniform(), m = 1 / Math.sqrt(f);
    re[k] = m * Math.cos(phase); im[k] = m * Math.sin(phase);
    re[length - k] = re[k]!; im[length - k] = -im[k]!;
  }
  fft.transform(re, im); // real input of a Hermitian spectrum: the transform is real, up to a time reversal
  let sq = 0;
  for (const v of re) sq += v * v;
  const g = rms / Math.sqrt(sq / length);
  return Float32Array.from(re, (v) => v * g);
}

describe("FFT", () => {
  it("matches the direct transform", () => {
    const n = 64, r = random(1);
    const x = Array.from({ length: n }, () => [r.gauss(), r.gauss()] as const);
    const re = Float64Array.from(x, (v) => v[0]), im = Float64Array.from(x, (v) => v[1]);
    new FFT(n).transform(re, im);
    for (const k of [0, 1, 17, 63]) {
      let a = 0, b = 0;
      x.forEach(([xr, xi], j) => { const w = (-2 * Math.PI * k * j) / n; a += xr * Math.cos(w) - xi * Math.sin(w); b += xr * Math.sin(w) + xi * Math.cos(w); });
      expect(re[k]).toBeCloseTo(a, 9); expect(im[k]).toBeCloseTo(b, 9);
    }
  });
});

describe("listen", () => {
  it("finds a tone's exact frequency and level, and names the mains frequency of hum", async () => {
    for (const hz of [50, 60, 1234.5]) {
      const noise = white(1e-4, hz);
      const x = fill(seconds(10), (t) => sine(hz, 0.1)(t) + noise());
      const l = await run(`tone${hz}`, [x, x]);
      const tone = l.tones!.list.find((t) => Math.abs(t.hz - hz) < 1)!;
      expect(Math.abs(tone.hz - hz)).toBeLessThan(0.01);
      expect(tone.db).toBeCloseTo(-23.01, 1);
      expect(tone).toMatchObject({ steady: true, qIsLowerBound: true });
      expect(l.tones!.found).toBe(1);
      expect(l.tones!.hum?.mainsHz ?? null).toBe(hz === 1234.5 ? null : hz);
    }
    // Hum is told apart by its harmonics: 50 Hz hum has 100 and 150, 60 Hz hum 120 and 180.
    for (const mains of [50, 60]) {
      const x = fill(seconds(10), (t) => sine(mains, 0.01)(t) + sine(2 * mains, 0.005)(t) + sine(3 * mains, 0.003)(t) + sine(5 * mains, 0.002)(t));
      const hum = (await run(`hum${mains}`, [x]))!.tones!.hum!;
      expect(hum).toMatchObject({ mainsHz: mains, harmonics: [1, 2, 3, 5] });
      expect(hum.fundamentalHz).toBeCloseTo(mains, 2);
    }
  });

  it("tells steady tones from tones that come and go, like the harmonics of a voice", async () => {
    // 440 Hz only in the first half of every second; 1000 Hz all through.
    const x = fill(seconds(12), (t) => sine(1000, 0.05)(t) + (t % 1 < 0.5 ? sine(440, 0.2)(t) : 0));
    const l = await run("gated", [x]);
    const at = (hz: number) => l.tones!.list.find((t) => Math.abs(t.hz - hz) < 1)!;
    expect(at(1000).steady).toBe(true);
    expect(at(440)).toMatchObject({ steady: false });
    expect(at(440).variationDb).toBeGreaterThan(5);
    expect(l.analyzedChannels).toBe(1);
    expect(l.stereo).toBeNull();
  });

  it("measures band energy of white and pink noise as their spectra predict", async () => {
    const w = fill(seconds(20), white(0.1, 7));
    const lw = await run("white", [w, fill(seconds(20), white(0.1, 8))]);
    near(band(lw, "air") - band(lw, "sibilance"), 10 * Math.log10(10000 / 4000), 0.05);
    // 250 Hz over 20 s, two channels: about 0.14 dB.
    near(band(lw, "mids") - band(lw, "mud"), 10 * Math.log10(1500 / 250), 0.3);
    expect(lw.tones!.found).toBe(0);
    const p = pink(2 ** 20, 0.1, 3);
    const lp = await run("pink", [p, p]);
    // Pink noise has equal energy per octave: a band's energy follows the log of its frequency ratio.
    const octaves = (lo: number, hi: number) => Math.log(hi / lo);
    // 40 Hz over 22 s: about 0.15 dB.
    near(band(lp, "bass") - band(lp, "sub"), 10 * Math.log10(octaves(60, 250) / octaves(20, 60)), 0.3);
    near(band(lp, "air") - band(lp, "presence"), 10 * Math.log10(octaves(10000, 20000) / octaves(2000, 4000)), 0.05);
    expect(lp.tones!.found).toBe(0);
    // The total of the bands is the signal's level.
    const total = 10 * Math.log10(lw.bands.reduce((s, b) => s + 10 ** (b.db! / 10), 0));
    expect(total).toBeCloseTo(-20 + 10 * Math.log10(19980 / 24000), 1);
  });

  it("says where a band is cut by the sample rate", async () => {
    const x = fill(new Float32Array(32000 * 5), white(0.1, 2));
    const l = await run("rate32k", [x], 32000);
    expect(l.bands.find((b) => b.name === "air")).toMatchObject({ db: expect.any(Number), measuredToHz: 16000 });
    const low = await run("rate16k", [Float32Array.from(x)], 16000);
    expect(low.bands.find((b) => b.name === "air")).toEqual({ name: "air", lowHz: 10000, highHz: 20000, db: null });
  });

  it("reads an inverted channel as negative correlation, all side and no mid", async () => {
    const x = fill(seconds(5), white(0.1, 4));
    const l = await run("inverted", [x, Float32Array.from(x, (v) => -v)]);
    expect(l.stereo).toMatchObject({ correlation: -1, balanceDb: 0, midDb: null });
    expect(l.stereo!.minCorrelation!.value).toBe(-1);
    expect(l.stereo!.sideDb).toBeCloseTo(-20, 1);
    const half = fill(seconds(5), white(0.1, 5));
    const quiet = Float32Array.from(half, (v) => v / 2);
    expect((await run("balance", [half, quiet])).stereo!.balanceDb).toBeCloseTo(6.02, 1);
  });

  it("maps silences, room tone and level peaks in time", async () => {
    // Room tone at âˆ’60 dB for 3 s, speech-like tone bursts at âˆ’20 dB with gaps of digital silence.
    const hiss = white(0.001, 9);
    const x = fill(seconds(12), (t) => (t < 3 ? hiss() : t >= 5 && t < 5.5 ? 0 : t >= 8 && t < 9.25 ? 0 : sine(997, 0.1 * Math.SQRT2 * (t > 10 ? 2 : 1))(t)));
    const l = await run("timeline", [x, x]);
    expect(l.timeline.silences).toEqual({ count: 2, totalS: 1.75, list: [{ start: 5, end: 5.5 }, { start: 8, end: 9.25 }] });
    expect(l.timeline.roomTone.list[0]).toMatchObject({ start: 0, end: 3 });
    expect(l.timeline.roomTone.list[0]!.db).toBeCloseTo(-60, 0);
    expect(l.timeline.peaks[0]!.time).toBeGreaterThan(10);
    expect(l.timeline.peaks[0]!.dbfs).toBeCloseTo(-10.97, 1);
    // A level step: loudness maxima and when they happen.
    // A 997 Hz sine on both channels reads its peak level in LUFS.
    expect(l.loudness.momentaryMax!.lufs).toBeCloseTo(-10.97, 0);
    expect(l.loudness.momentaryMax!.time).toBeGreaterThan(10);
    expect(l.loudness.curve).toHaveLength(10);
    expect(l.loudness.curve.at(-1)!.t).toBeCloseTo(12, 1);
  });

  it("finds clipping, keeps it apart from true-peak overs, and does not mistake a slow crest for it", async () => {
    // A 1 kHz sine at twice full scale, clipped from 1 s to 1.5 s.
    const clipped = fill(seconds(3), (t) => { const v = sine(1000, 0.5)(t) * (t >= 1 && t < 1.5 ? 4 : 1); return Math.max(-1, Math.min(1, v)); });
    const c = await run("clipped", [clipped]);
    expect(c.timeline.clipped.count).toBe(1);
    expect(c.timeline.clipped.list[0]!.start).toBeCloseTo(1, 2);
    expect(c.timeline.clipped.list[0]!.end).toBeCloseTo(1.5, 2);
    // 500 cycles, two flat tops of 16 samples each.
    expect(c.timeline.clipped.samples).toBeGreaterThan(500 * 2 * 15);
    // A full-scale 20 Hz sine in 16 bits repeats samples at its crests, gently: not clipping.
    const slow = fill(seconds(2), (t) => Math.round(32767 * Math.sin(2 * Math.PI * 20 * t)) / 32768);
    expect((await run("slow", [slow])).timeline.clipped.count).toBe(0);
    // A quarter-rate sine sampled between its crests: samples at âˆ’1.4 dBFS, a true peak of +1.6 dBTP.
    // Faded in, so the start is no transient.
    const between = fill(seconds(2), (_, i) => Math.min(1, i / 2400) * 1.2 * Math.sin((Math.PI / 2) * i + Math.PI / 4));
    const o = await run("intersample", [between]);
    expect(o.timeline.clipped.count).toBe(0);
    expect(o.timeline.overs).toMatchObject({ count: 1, list: [{ start: 0, end: 2 }] });
    near(o.timeline.overs.list[0]!.maxDbtp, 1.58, 0.2);
  });

  it("finds clipping whose flat top jitters by a few LSB, and counts it per channel", async () => {
    const LSB = 1 / 32768;
    const r = random(21);
    /** Integer noise of ±1 to ±3 LSB, as a resampled or dithered clip leaves on the rail. */
    const jitter = () => (1 + Math.floor(3 * r.uniform())) * (r.uniform() < 0.5 ? -1 : 1);
    const to16 = (v: number) => Math.max(-32768, Math.min(32767, Math.round(v * 32768) + jitter())) / 32768;
    /** A sine `over` times its ceiling, clipped there from 1 s to 2 s of 3 s, then jittered. */
    const clip = (hz: number, ceiling: number, over: number, quantize: boolean) =>
      fill(seconds(3), (t) => {
        const v = sine(hz, ceiling * (t >= 1 && t < 2 ? over : 0.9))(t);
        const top = Math.max(-ceiling, Math.min(ceiling, v));
        return quantize ? to16(top) : top + jitter() * LSB;
      });
    // 200 Hz, 1.25 times full scale: two flat tops of 49 samples a cycle, 400 in all, in 16 bits and in float.
    for (const quantize of [true, false]) {
      const x = clip(200, 1, 1.25, quantize);
      const c = (await run(`jitter${quantize ? 16 : 32}`, [x, x])).timeline.clipped;
      expect(c.count).toBe(1);
      expect(c.list[0]!.start).toBeCloseTo(1, 2);
      expect(c.list[0]!.end).toBeCloseTo(2, 2);
      for (const ch of c.channels) {
        expect(ch.runs).toBeGreaterThanOrEqual(396);
        expect(ch.runs).toBeLessThanOrEqual(400);
        near(ch.longest, 49, 2);
      }
      expect(c.channels.map((ch) => ch.channel)).toEqual([0, 1]);
    }
    // A clip at −3 dBFS: 1 kHz, 1.4 times the ceiling, about 12 samples a flat top.
    const low = (await run("clip-3dB", [clip(1000, Math.SQRT1_2, 1.4, true)])).timeline.clipped;
    expect(low.count).toBe(1);
    expect(low.channels[0]!.runs).toBeGreaterThanOrEqual(1990);
  });

  it("does not take a clean crest, limiter output or loud speech for clipping", async () => {
    const r = random(22);
    // Full-scale sines from 20 Hz to 1 kHz, at any phase, in float and in 16 bits.
    for (const hz of [20, 50, 100, 200, 315, 500, 1000]) {
      const phase = 2 * Math.PI * r.uniform();
      const x = fill(seconds(1), (t) => sine(hz, 1, phase)(t));
      const q = Float32Array.from(x, (v) => Math.max(-32768, Math.min(32767, Math.round(v * 32768))) / 32768);
      for (const [name, s] of [[`crest${hz}`, x], [`crest16-${hz}`, q]] as const) expect((await run(name, [s])).timeline.clipped.count).toBe(0);
    }
    // Loud speech-like harmonics, peaking at −0.1 dBFS, and the same pushed 8 dB into a look-ahead limiter at −1 dBFS.
    let phase = 0;
    const voice = fill(seconds(6), (t) => {
      phase += (2 * Math.PI * (150 + 30 * Math.sin(2 * Math.PI * 0.3 * t))) / RATE;
      let v = 0;
      for (let h = 1; h <= 20; h++) v += Math.sin(h * phase + h * h) / h;
      return v * (0.3 + 0.7 * Math.max(0, Math.sin(2 * Math.PI * 3 * t)) ** 2);
    });
    const peak = voice.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
    const loud = Float32Array.from(voice, (v) => (v / peak) * 10 ** (-0.1 / 20));
    expect((await run("loud-speech", [loud])).timeline.clipped.count).toBe(0);
    const L = 48, ceiling = 10 ** (-1 / 20), push = 10 ** (8 / 20);
    const hot = Float32Array.from(loud, (v) => v * push);
    // Gain: the least the window around each sample allows, then averaged over the window: never above what any sample needs.
    const need = Float32Array.from(hot, (_, i) => { let m = 0; for (let j = Math.max(0, i - L); j <= Math.min(hot.length - 1, i + L); j++) m = Math.max(m, Math.abs(hot[j]!)); return Math.min(1, ceiling / m); });
    const limited = Float32Array.from(hot, (v, i) => { let s = 0, n = 0; for (let j = Math.max(0, i - L / 2); j <= Math.min(hot.length - 1, i + L / 2); j++) { s += need[j]!; n++; } return v * (s / n); });
    expect(limited.reduce((m, v) => Math.max(m, Math.abs(v)), 0)).toBeLessThanOrEqual(ceiling * 1.0001);
    expect((await run("limited", [limited, limited])).timeline.clipped.count).toBe(0);
  });

  it("takes a flat crest below full scale for clipping only when its level repeats", async () => {
    // sin x + sin 3x / 9 is flat to the fourth order at its crests: at 600 Hz and 0.6 a top of 7 samples within 0.001,
    // reached and left by steps above it, as dense program can make now and then. One cycle has two crests, + and −.
    const cycle = 48000 / 600;
    const crest = (k: number, level: number) => level * (Math.sin((2 * Math.PI * k) / cycle) + Math.sin((6 * Math.PI * k) / cycle) / 9) / (8 / 9);
    /** Cycles starting at the given samples, each at its own level. */
    const at = (cycles: [number, number][]) => fill(seconds(4), (_, i) => { const c = cycles.find(([s]) => i >= s && i < s + cycle); return c ? crest(i - c[0], c[1]) : 0; });
    expect((await run("crest-once", [at([[48000, 0.6]])])).timeline.clipped.count).toBe(0);
    // Crests at other levels: 0.6, 0.7 and 0.8, a second apart.
    expect((await run("crest-apart", [at([[48000, 0.6], [96000, 0.7], [144000, 0.8]])])).timeline.clipped.count).toBe(0);
    // The same level three times over: a ceiling.
    const repeated = (await run("crest-repeated", [at([[48000, 0.6], [48000 + cycle, 0.6], [48000 + 2 * cycle, 0.6]])])).timeline.clipped;
    expect(repeated.channels[0]).toMatchObject({ runs: 6, longest: 7 });
  });

  it("reads one recording with every problem at once", async () => {
    // Voice-like: harmonics of a gliding 120â€“180 Hz pitch in syllables, pauses with 60 Hz hum and hiss, clicks, one clipped word.
    const hissOf = white(0.0005, 12);
    let phase = 0;
    const x = fill(seconds(20), (t, i) => {
      const inPause = t % 4 >= 3;
      const f0 = 150 + 30 * Math.sin(2 * Math.PI * 0.3 * t);
      phase += (2 * Math.PI * f0) / RATE;
      const syllable = 0.3 + 0.7 * Math.max(0, Math.sin(2 * Math.PI * 3 * t)) ** 2;
      let voice = 0;
      for (let h = 1; h <= 20; h++) voice += Math.sin(h * phase) / h;
      voice *= inPause ? 0 : 0.15 * syllable * (t >= 13 && t < 13.3 ? 8 : 1);
      const hum = 0.003 * Math.sin(2 * Math.PI * 60 * t) + 0.0015 * Math.sin(2 * Math.PI * 180 * t) + 0.001 * Math.sin(2 * Math.PI * 300 * t);
      const click = i % 96000 === 50000 ? 0.4 : 0;
      return Math.max(-1, Math.min(1, voice + hum + hissOf() + click));
    });
    const l = await run("combined", [x, x]);
    expect(l.tones!.hum).toMatchObject({ mainsHz: 60 });
    expect(l.tones!.list.filter((t) => t.steady).every((t) => t.hum)).toBe(true);
    expect(l.timeline.roomTone.list.map((s) => Math.round(s.start))).toEqual(expect.arrayContaining([3, 7, 11, 15]));
    expect(l.timeline.clipped.count).toBe(1);
    expect(l.timeline.clipped.list[0]!.start).toBeGreaterThanOrEqual(13);
    expect(l.timeline.clipped.list[0]!.end).toBeLessThanOrEqual(13.3);
    expect(l.stereo!.correlation).toBe(1);
  });

  it("reads FFmpeg's loudness frames", () => {
    expect(parseEburFrame("[Parsed_ebur128_1 @ 0] t: 0.899979   TARGET:-23 LUFS    M: -20.0 S:-120.7     I: -20.0 LUFS       LRA:   0.0 LU  SPK: -20.0 -20.0 dBFS  FTPK: -20.0 -19.5 dBFS  TPK: -20.0 -20.0 dBFS"))
      .toEqual({ t: 0.9, momentary: -20, shortTerm: null, truePeak: -19.5 });
    expect(parseEburFrame("[Parsed_ebur128_1 @ 0] t: 0.1  TARGET:-23 LUFS    M:-120.7 S:-120.7     I: -70.0 LUFS       LRA:   0.0 LU  FTPK: -inf dBFS  TPK: -inf dBFS"))
      .toEqual({ t: 0.1, momentary: null, shortTerm: null, truePeak: null });
    expect(parseEburFrame("Stream #0:0: Audio: pcm_f32le")).toBeNull();
  });
});
