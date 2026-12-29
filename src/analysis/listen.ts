import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { AuditionError } from "../errors.js";
import { FFT } from "./fft.js";

/**
 * What a recording holds, measured to guide a decision: energy by band, narrow tones, a map of events in time,
 * the stereo image and loudness over time. Levels in dB use one scale throughout, the one rmsDbfs uses:
 * 10·log10 of the mean square, so a full-scale square wave reads 0 dB and a full-scale sine −3.01 dB.
 */
export interface Listening {
  sampleRate: number;
  /** Channels in the file. Files with more than two are analyzed as FFmpeg's stereo downmix, loudness excepted. */
  channels: number;
  analyzedChannels: 1 | 2;
  durationS: number;
  bands: Band[];
  tones: Tones | null;
  timeline: Timeline;
  stereo: Stereo | null;
  loudness: Loudness;
}

export interface Band {
  name: string;
  lowHz: number;
  highHz: number;
  /** Level of the signal within the band. Null when the band is above half the sample rate. */
  db: number | null;
  /** The band reaches above half the sample rate: only up to this frequency was measured. */
  measuredToHz?: number;
}

export interface Tone {
  hz: number;
  /** Level of the tone alone. */
  db: number;
  /** How far the tone stands above the spectrum around it (the median within ±10 % of its frequency). */
  prominenceDb: number;
  /** Frequency over −3 dB bandwidth. */
  q: number;
  /** The tone is narrower than the analysis can resolve: its true Q is higher. */
  qIsLowerBound: boolean;
  /** How much the tone's level varies between analysis frames: near 0 for a constant tone, 2.5 for noise. */
  variationDb: number;
  /** Present at a constant level all through: hum, whine or a test tone, not voice or music. */
  steady: boolean;
  hum?: true;
}

export interface Tones {
  resolutionHz: number;
  /** Tones found, before the list was cut to the steady ones and then the loudest. */
  found: number;
  list: Tone[];
  hum: { mainsHz: 50 | 60; fundamentalHz: number; harmonics: number[]; db: number; evidence: { "50": number; "60": number } } | null;
}

export interface Span { start: number; end: number }

export interface Timeline {
  silenceDb: number;
  silences: { count: number; totalS: number; list: Span[] };
  roomTone: { floorDb: number | null; list: (Span & { db: number; spreadDb: number })[]; note?: string };
  peaks: { time: number; dbfs: number }[];
  /**
   * Clipping events (flat tops on either channel, joined where they nearly touch) and, per channel, every flat top:
   * how many, how many samples they hold and the longest, in samples.
   */
  clipped: {
    count: number; samples: number; runs: number; longest: number;
    channels: { channel: number; runs: number; samples: number; longest: number }[];
    list: (Span & { channels: number[]; samples: number })[];
  };
  overs: { count: number; list: (Span & { maxDbtp: number })[] };
}

export interface Stereo {
  correlation: number | null;
  minCorrelation: (Span & { value: number }) | null;
  /** Left over right. */
  balanceDb: number | null;
  midDb: number | null;
  sideDb: number | null;
}

export interface Loudness {
  momentaryMax: { lufs: number; time: number } | null;
  shortTermMax: { lufs: number; time: number } | null;
  /** Maxima of momentary and short-term loudness over equal stretches, each ending at t. */
  curve: { t: number; m: number | null; s: number | null }[];
}

export interface ListenOptions {
  /** Below this level, in dB, a stretch counts as silence. */
  silenceDb: number;
  /** Points in the loudness curve. */
  curvePoints: number;
}

export const BANDS: readonly (readonly [string, number, number])[] = [
  ["sub", 20, 60], ["bass", 60, 250], ["mud", 250, 500], ["mids", 500, 2000], ["presence", 2000, 4000],
  ["upperPresence", 4000, 5000], ["sibilance", 5000, 9000], ["brilliance", 9000, 10000], ["air", 10000, 20000],
];

// Definitions. Each is stated in the tool's description.
const MIN_SILENCE_S = 0.2;
const MIN_ROOM_TONE_S = 0.5;
/** Room tone: stretches within this of the quietest tenth of the recording... */
const ROOM_TONE_RANGE_DB = 6;
/** ...when that is clearly below the program's median level. */
const ROOM_TONE_GAP_DB = 10;
/**
 * Clipping: flat tops at or above −6 dBFS. A flat top is consecutive samples that stay within CLIP_STEP of each other,
 * as a clip does that was dithered or resampled (tens of 16-bit LSB of ripple), holding CLIP_RUN identical samples or
 * FLAT_RUN samples in all. A smooth crest cannot pass the step test: on a parabola, a stretch of n samples within the
 * tolerance is reached or left by a step larger than the tolerance only for n of 5 or fewer.
 * - At full scale (within CLIP_STEP of it) a flat top counts when a step larger than CLIP_STEP reaches or leaves it:
 *   ripple on the rail softens one edge as often as not.
 * - Below full scale both edges must be steps, and the level must be a ceiling: CLIP_REPEAT flat tops or more on the
 *   channel within CLIP_STEP of it. A crest of dense program can be as flat as a clip once; a clip repeats its level.
 */
const CLIP_RUN = 3;
const FLAT_RUN = 6;
const CLIP_REPEAT = 3;
const CLIP_LEVEL = 0.5;
const CLIP_STEP = 0.001;
const CLIP_MERGE_S = 0.05;
const PEAK_SPACING_S = 1;
const MIN_PROMINENCE_DB = 10;
const MAX_VARIATION_DB = 1;
const MIN_FRAMES = 8;
const LIST = 10;
const TONES = 12;

const db = (power: number) => (power > 0 ? round(10 * Math.log10(power), 2) : null);
const round = (v: number, digits: number) => Number(v.toFixed(digits));

/** Welch's averaged spectrum: Hann frames overlapping by half. */
class Spectrum {
  readonly re: Float64Array;
  readonly im: Float64Array;
  readonly left: Float64Array;
  readonly right: Float64Array;
  readonly all: Float64Array;
  readonly active: Float64Array;
  readonly logActive: Float64Array;
  private readonly window: Float64Array;
  private readonly fft: FFT;
  /** Turns a bin's power into its share of the mean square. */
  readonly scale: number;
  fill = 0;
  frames = 0;
  activeFrames = 0;

  constructor(readonly size: number, readonly stereo: boolean, private readonly silencePower: number) {
    this.fft = new FFT(size);
    this.re = new Float64Array(size); this.im = new Float64Array(size);
    this.left = new Float64Array(size); this.right = new Float64Array(size);
    this.all = new Float64Array(size / 2); this.active = new Float64Array(size / 2); this.logActive = new Float64Array(size / 2);
    this.window = new Float64Array(size);
    let sum = 0;
    for (let n = 0; n < size; n++) { this.window[n] = 0.5 - 0.5 * Math.cos((2 * Math.PI * n) / size); sum += this.window[n]! ** 2; }
    this.scale = 2 / (size * sum);
  }

  /** Analyzes the full buffer, then keeps its second half for the next frame. */
  frame(): void {
    const { size, re, im, left, right, window } = this;
    let energy = 0;
    for (let n = 0; n < size; n++) {
      const l = left[n]!, r = this.stereo ? right[n]! : 0;
      energy += l * l + r * r;
      re[n] = l * window[n]!; im[n] = r * window[n]!;
    }
    this.fft.transform(re, im);
    const isActive = energy / (size * (this.stereo ? 2 : 1)) >= this.silencePower;
    for (let k = 1; k < size / 2; k++) {
      // With left as the real part and right as the imaginary part, |L|² + |R|² = (|Z[k]|² + |Z[N−k]|²) / 2.
      const p = this.stereo
        ? (re[k]! ** 2 + im[k]! ** 2 + re[size - k]! ** 2 + im[size - k]! ** 2) / 4
        : re[k]! ** 2 + im[k]! ** 2;
      this.all[k] = this.all[k]! + p;
      if (isActive) { this.active[k] = this.active[k]! + p; this.logActive[k] = this.logActive[k]! + Math.log(p + 1e-300); }
    }
    this.frames++;
    if (isActive) this.activeFrames++;
    left.copyWithin(0, size / 2); right.copyWithin(0, size / 2);
    this.fill = size / 2;
  }

  feed(samples: Float32Array, channels: number): void {
    for (let i = 0; i < samples.length; i += channels) {
      this.left[this.fill] = samples[i]!;
      if (this.stereo) this.right[this.fill] = samples[i + 1]!;
      if (++this.fill === this.size) this.frame();
    }
  }
}

interface ClipEvent { start: number; end: number; samples: number; channels: Set<number> }

/** The stretch of near-equal samples a channel is in, and the sample before it. */
interface FlatRun { start: number; length: number; min: number; max: number; before: number; equal: number; longestEqual: number; last: number }

/** A flat top that may be clipping, once its level is known to be a ceiling. */
interface FlatTop { start: number; length: number; level: number; rail: boolean; stepped: { into: boolean; out: boolean } }

/** Flat tops of one channel: events joined when they nearly touch, and every run counted. */
class ClipCounter {
  readonly events: ClipEvent[] = [];
  runs = 0; samples = 0; longest = 0;
  private run: FlatRun | null = null;
  private readonly tops: FlatTop[] = [];

  constructor(private readonly channel: number, private readonly mergeSamples: number) {}

  push(x: number, position: number): void {
    const r = this.run;
    if (r && Math.max(r.max, x) - Math.min(r.min, x) <= CLIP_STEP) {
      r.length++; r.min = Math.min(r.min, x); r.max = Math.max(r.max, x);
      r.equal = x === r.last ? r.equal + 1 : 1; r.longestEqual = Math.max(r.longestEqual, r.equal); r.last = x;
      return;
    }
    if (r) this.close(r, x);
    this.run = { start: position, length: 1, min: x, max: x, before: r ? r.last : Number.NaN, equal: 1, longestEqual: 1, last: x };
  }

  /** Ends the recording and decides which flat tops are clipping. */
  finish(): void {
    if (this.run) this.close(this.run, Number.NaN);
    this.run = null;
    const below = this.tops.filter((t) => !t.rail && t.stepped.into && t.stepped.out).map((t) => t.level).sort((a, b) => a - b);
    // Flat tops below full scale within CLIP_STEP of a level, found by two binary searches in the sorted levels.
    const count = (inside: (v: number) => boolean) => { let lo = 0, hi = below.length; while (lo < hi) { const m = (lo + hi) >> 1; if (inside(below[m]!)) lo = m + 1; else hi = m; } return lo; };
    const around = (level: number) => count((v) => v <= level + CLIP_STEP) - count((v) => v < level - CLIP_STEP);
    for (const t of this.tops) {
      const clip = t.rail ? t.stepped.into || t.stepped.out : t.stepped.into && t.stepped.out && around(t.level) >= CLIP_REPEAT;
      if (clip) this.count(t);
    }
  }

  private close(r: FlatRun, after: number): void {
    const level = Math.max(Math.abs(r.min), Math.abs(r.max));
    if (level < CLIP_LEVEL || (r.length < FLAT_RUN && r.longestEqual < CLIP_RUN)) return;
    const away = (v: number) => Math.max(r.min - v, v - r.max) > CLIP_STEP; // NaN, at either end of the recording, is no step
    this.tops.push({ start: r.start, length: r.length, level, rail: level >= 1 - CLIP_STEP, stepped: { into: away(r.before), out: away(after) } });
  }

  private count(t: FlatTop): void {
    this.runs++; this.samples += t.length; this.longest = Math.max(this.longest, t.length);
    const last = this.events.at(-1);
    if (last && t.start - last.end <= this.mergeSamples) { last.end = t.start + t.length; last.samples += t.length; }
    else this.events.push({ start: t.start, end: t.start + t.length, samples: t.length, channels: new Set([this.channel]) });
  }
}

/** Receives the decoded samples, interleaved, and keeps only running sums: memory stays small for any length. */
export class Listener {
  private readonly tick: number;
  private readonly silencePower: number;
  private readonly stereo: boolean;
  private spectrum: Spectrum;
  /** The opening of the recording, kept in case it is too short for the spectrum's frame size. */
  private head: Float32Array | null;
  private headFill = 0;
  private position = 0;
  // per 10 ms
  private readonly tickPower: number[] = [];
  private readonly tickPeak: number[] = [];
  private readonly tickPeakAt: number[] = [];
  private sq = 0; private peak = 0; private peakAt = 0; private inTick = 0;
  // per 100 ms, stereo
  private readonly blockLL: number[] = []; private readonly blockRR: number[] = []; private readonly blockLR: number[] = [];
  private ll = 0; private rr = 0; private lr = 0; private ticksInBlock = 0;
  // clipping, per channel
  private readonly clips: ClipCounter[];

  constructor(readonly sampleRate: number, readonly channels: 1 | 2, private readonly options: ListenOptions) {
    this.tick = Math.round(sampleRate / 100);
    this.silencePower = 10 ** (options.silenceDb / 10);
    this.stereo = channels === 2;
    const size = 2 ** Math.ceil(Math.log2(sampleRate / 1.5));
    this.spectrum = new Spectrum(size, this.stereo, this.silencePower);
    this.head = new Float32Array((size + (MIN_FRAMES - 1) * (size / 2)) * channels);
    this.clips = Array.from({ length: channels }, (_, c) => new ClipCounter(c, CLIP_MERGE_S * sampleRate));
  }

  push(samples: Float32Array): void {
    const c = this.channels;
    if (this.head) {
      const room = Math.min(samples.length, this.head.length - this.headFill);
      this.head.set(samples.subarray(0, room), this.headFill);
      this.headFill += room;
      if (this.headFill === this.head.length) this.head = null; // long enough: never needed
    }
    this.spectrum.feed(samples, c);
    for (let i = 0; i < samples.length; i += c) {
      const l = samples[i]!, r = c === 2 ? samples[i + 1]! : 0;
      this.sq += l * l + r * r;
      const a = Math.max(Math.abs(l), Math.abs(r));
      if (a > this.peak) { this.peak = a; this.peakAt = this.position; }
      if (c === 2) { this.ll += l * l; this.rr += r * r; this.lr += l * r; }
      this.clips[0]!.push(l, this.position);
      if (c === 2) this.clips[1]!.push(r, this.position);
      this.position++;
      if (++this.inTick === this.tick) this.closeTick();
    }
  }

  private closeTick(): void {
    this.tickPower.push(this.sq / (this.inTick * this.channels));
    this.tickPeak.push(this.peak); this.tickPeakAt.push(this.peakAt);
    this.sq = 0; this.peak = 0; this.inTick = 0;
    if (++this.ticksInBlock === 10) this.closeBlock();
  }

  private closeBlock(): void {
    this.blockLL.push(this.ll); this.blockRR.push(this.rr); this.blockLR.push(this.lr);
    this.ll = 0; this.rr = 0; this.lr = 0; this.ticksInBlock = 0;
  }

  /** `ebur128` holds FFmpeg's loudness frames for the same recording, one per 100 ms. */
  finish(fileChannels: number, ebur128: EburFrame[]): Listening {
    if (this.inTick) this.closeTick();
    if (this.ticksInBlock) this.closeBlock();
    for (const counter of this.clips) counter.finish();
    const time = (sample: number) => round(sample / this.sampleRate, 3);
    const tickTime = (i: number) => time(i * this.tick);
    return {
      sampleRate: this.sampleRate,
      channels: fileChannels,
      analyzedChannels: this.channels,
      durationS: time(this.position),
      ...this.frequency(),
      timeline: this.timeline(ebur128, tickTime, time),
      stereo: this.stereo ? this.image(tickTime) : null,
      loudness: loudness(ebur128, this.options.curvePoints),
    };
  }

  private frequency(): { bands: Band[]; tones: Tones | null } {
    let spectrum: Spectrum | null = this.spectrum;
    if (spectrum.frames < MIN_FRAMES) {
      // Too short for the full frame size: analyze the kept opening with the largest frame that gives enough frames.
      const length = this.headFill / this.channels;
      let size = spectrum.size / 2;
      while (size >= 1024 && Math.floor((length - size) / (size / 2)) + 1 < MIN_FRAMES) size /= 2;
      spectrum = null;
      if (size >= 1024 && this.head) {
        spectrum = new Spectrum(size, this.stereo, this.silencePower);
        spectrum.feed(this.head.subarray(0, this.headFill), this.channels);
      }
    }
    const nyquist = this.sampleRate / 2;
    if (!spectrum) return { bands: BANDS.map(([name, lowHz, highHz]) => ({ name, lowHz, highHz, db: null })), tones: null };
    const df = this.sampleRate / spectrum.size;
    const bands = BANDS.map(([name, lowHz, highHz]): Band => {
      if (lowHz >= nyquist) return { name, lowHz, highHz, db: null };
      let sum = 0;
      for (let k = Math.ceil(lowHz / df); k * df < Math.min(highHz, nyquist) && k < spectrum.size / 2; k++) sum += spectrum.all[k]!;
      const band: Band = { name, lowHz, highHz, db: db((sum * spectrum.scale) / spectrum.frames) };
      if (highHz > nyquist) band.measuredToHz = nyquist;
      return band;
    });
    return { bands, tones: tones(spectrum, df, nyquist, this.silencePower) };
  }

  private timeline(ebur128: EburFrame[], tickTime: (i: number) => number, time: (s: number) => number): Timeline {
    const { silenceDb } = this.options;
    const ticks = this.tickPower;
    const runs = (test: (i: number) => boolean, count: number, minLength: number) => {
      const out: [number, number][] = [];
      for (let i = 0; i < count;) {
        if (!test(i)) { i++; continue; }
        let j = i;
        while (j < count && test(j)) j++;
        if (j - i >= minLength) out.push([i, j]);
        i = j;
      }
      return out;
    };

    const silent = runs((i) => ticks[i]! < this.silencePower, ticks.length, Math.round(MIN_SILENCE_S * 100));
    const silences = {
      count: silent.length,
      totalS: round(silent.reduce((s, [a, b]) => s + (b - a) * 0.01, 0), 2),
      list: silent.slice(0, LIST * 2).map(([a, b]) => ({ start: tickTime(a), end: Math.min(tickTime(b), time(this.position)) })),
    };

    // Room tone, on 100 ms blocks.
    const blocks: number[] = [];
    for (let i = 0; i < ticks.length; i += 10) {
      const part = ticks.slice(i, i + 10);
      blocks.push(part.reduce((s, p) => s + p, 0) / part.length);
    }
    const sounding = blocks.filter((p) => p >= this.silencePower).sort((a, b) => a - b);
    const roomTone: Timeline["roomTone"] = { floorDb: null, list: [] };
    if (sounding.length) {
      const floor = sounding[Math.floor(sounding.length * 0.1)]!, median = sounding[Math.floor(sounding.length / 2)]!;
      roomTone.floorDb = db(floor);
      const ceiling = floor * 10 ** (ROOM_TONE_RANGE_DB / 10);
      if (ceiling > median * 10 ** (-ROOM_TONE_GAP_DB / 10)) {
        roomTone.note = `Nothing stands ${ROOM_TONE_GAP_DB} dB below the program's median level: no stretch is clearly room tone.`;
      } else {
        roomTone.list = runs((i) => blocks[i]! >= this.silencePower && blocks[i]! <= ceiling, blocks.length, MIN_ROOM_TONE_S * 10)
          .sort((a, b) => b[1] - b[0] - (a[1] - a[0]) || a[0] - b[0])
          .slice(0, 5)
          .map(([a, b]) => {
            const part = blocks.slice(a, b);
            return {
              start: tickTime(a * 10), end: Math.min(tickTime(b * 10), time(this.position)),
              db: db(part.reduce((s, p) => s + p, 0) / part.length)!,
              spreadDb: round(10 * Math.log10(Math.max(...part) / Math.min(...part)), 2),
            };
          });
      }
    }

    const order = this.tickPeak.map((_, i) => i).filter((i) => this.tickPeak[i]! > 0).sort((a, b) => this.tickPeak[b]! - this.tickPeak[a]!);
    const peaks: Timeline["peaks"] = [];
    for (const i of order) {
      const at = this.tickPeakAt[i]!;
      if (peaks.some((p) => Math.abs(p.time - at / this.sampleRate) < PEAK_SPACING_S)) continue;
      peaks.push({ time: time(at), dbfs: round(20 * Math.log10(this.tickPeak[i]!), 2) });
      if (peaks.length === LIST) break;
    }

    // Clipping on either channel, joined where the events overlap or nearly touch.
    const events = this.clips.flatMap((c) => c.events).sort((a, b) => a.start - b.start);
    const merged: ClipEvent[] = [];
    for (const e of events) {
      const last = merged.at(-1);
      if (last && e.start - last.end <= CLIP_MERGE_S * this.sampleRate) {
        last.end = Math.max(last.end, e.end); last.samples += e.samples;
        for (const c of e.channels) last.channels.add(c);
      } else merged.push({ ...e, channels: new Set(e.channels) });
    }
    const clipped = {
      count: merged.length,
      samples: merged.reduce((s, e) => s + e.samples, 0),
      runs: this.clips.reduce((s, c) => s + c.runs, 0),
      longest: Math.max(0, ...this.clips.map((c) => c.longest)),
      channels: this.clips.map((c, channel) => ({ channel, runs: c.runs, samples: c.samples, longest: c.longest })),
      list: merged.slice(0, LIST).map((e) => ({ start: time(e.start), end: time(e.end), channels: [...e.channels].sort(), samples: e.samples })),
    };

    // True-peak overs, from FFmpeg's 4× oversampled peak of each 100 ms frame.
    const overs: Timeline["overs"]["list"] = [];
    let count = 0, previous = 0;
    for (const f of ebur128) {
      if (f.truePeak !== null && f.truePeak > 0) {
        const last = overs.at(-1);
        if (last && Math.abs(last.end - previous) < 1e-6) { last.end = f.t; last.maxDbtp = Math.max(last.maxDbtp, f.truePeak); }
        else { count++; if (overs.length < LIST + 1) overs.push({ start: round(previous, 3), end: f.t, maxDbtp: f.truePeak }); }
      }
      previous = f.t;
    }
    return { silenceDb, silences, roomTone, peaks, clipped, overs: { count, list: overs.slice(0, LIST) } };
  }

  private image(tickTime: (i: number) => number): Stereo {
    const sum = (a: number[]) => a.reduce((s, v) => s + v, 0);
    const LL = sum(this.blockLL), RR = sum(this.blockRR), LR = sum(this.blockLR), n = this.position;
    const correlation = (ll: number, rr: number, lr: number) => (ll > 0 && rr > 0 ? lr / Math.sqrt(ll * rr) : null);
    let min: Stereo["minCorrelation"] = null;
    const window = 10, samples = 10 * this.tick;
    for (let i = 0; i + window <= this.blockLL.length; i++) {
      const ll = sum(this.blockLL.slice(i, i + window)), rr = sum(this.blockRR.slice(i, i + window)), lr = sum(this.blockLR.slice(i, i + window));
      if ((ll + rr) / (2 * window * samples) < this.silencePower) continue;
      const value = correlation(ll, rr, lr);
      if (value !== null && (!min || value < min.value)) min = { start: tickTime(i * 10), end: tickTime((i + window) * 10), value: round(value, 3) };
    }
    const all = correlation(LL, RR, LR);
    return {
      correlation: all === null ? null : round(all, 3),
      minCorrelation: min,
      balanceDb: LL > 0 && RR > 0 ? round(10 * Math.log10(LL / RR), 2) : null,
      midDb: db((LL + RR + 2 * LR) / 4 / n),
      sideDb: db(Math.max(0, LL + RR - 2 * LR) / 4 / n),
    };
  }
}

function tones(spectrum: Spectrum, df: number, nyquist: number, silencePower: number): Tones {
  const resolutionHz = round(df, 3);
  if (!spectrum.activeFrames) return { resolutionHz, found: 0, list: [], hum: null };
  const half = spectrum.size / 2;
  const p = new Float64Array(half);
  for (let k = 1; k < half; k++) p[k] = spectrum.active[k]! / spectrum.activeFrames;
  const found: Tone[] = [];
  const scratch = new Float64Array(2 * 256 + 1);
  for (let k = Math.max(3, Math.ceil(20 / df)); k < half - 3 && k * df <= Math.min(20000, nyquist); k++) {
    if (!(p[k]! > p[k - 1]! && p[k]! >= p[k + 1]!)) continue;
    const reach = Math.min(256, Math.max(8, Math.round(0.1 * k)));
    let m = 0;
    for (let j = Math.max(1, k - reach); j <= Math.min(half - 1, k + reach); j++) if (Math.abs(j - k) > 3) scratch[m++] = p[j]!;
    const baseline = scratch.subarray(0, m).sort()[Math.floor(m / 2)]!;
    const prominence = 10 * Math.log10(p[k]! / baseline);
    if (!(prominence >= MIN_PROMINENCE_DB)) continue;

    // Grandke's estimator, exact for one tone under a Hann window.
    const a = Math.sqrt(p[k - 1]!), b = Math.sqrt(p[k]!), c = Math.sqrt(p[k + 1]!);
    const ratio = c > a ? c / b : a / b;
    const offset = ((2 * ratio - 1) / (ratio + 1)) * (c > a ? 1 : -1);
    let power = 0;
    for (let j = k - 3; j <= k + 3; j++) power += p[j]!;
    // Below the silence level nothing counts: there, even the rounding of 32-bit samples draws lines.
    if (power * spectrum.scale < silencePower) continue;
    const halfPower = p[k]! / 2;
    let left = k, right = k;
    while (left > 1 && p[left - 1]! >= halfPower) left--;
    while (right < half - 1 && p[right + 1]! >= halfPower) right++;
    const lo = left - 1 + (halfPower - p[left - 1]!) / (p[left]! - p[left - 1]!);
    const hi = right + (p[right]! - halfPower) / (p[right]! - p[right + 1]!);
    const width = hi - lo;
    const variation = 10 * Math.log10(spectrum.active[k]! / spectrum.activeFrames) - (10 / Math.LN10) * (spectrum.logActive[k]! / spectrum.activeFrames);
    const hz = (k + offset) * df;
    found.push({
      hz: round(hz, 2),
      db: db(power * spectrum.scale)!,
      prominenceDb: round(prominence, 1),
      q: round(hz / (width * df), 1),
      qIsLowerBound: width < 2,
      variationDb: round(Math.max(0, variation), 2),
      steady: variation < MAX_VARIATION_DB,
    });
  }
  const hum = mains(found.filter((t) => t.steady), df, nyquist);
  // Steady tones first, the ones a notch or de-hummer acts on; then the loudest.
  const list = [...found].sort((x, y) => Number(y.steady) - Number(x.steady) || y.db - x.db).slice(0, TONES).sort((x, y) => x.hz - y.hz);
  return { resolutionHz, found: found.length, list, hum };
}

/** Decides between 50 and 60 Hz hum by the harmonics of each present, leaving out those they share (multiples of 300 Hz). */
function mains(steady: Tone[], df: number, nyquist: number): Tones["hum"] {
  const match = (base: number) => {
    const hits: { k: number; tone: Tone }[] = [];
    for (let k = 1; k <= 20 && k * base < nyquist; k++) {
      const target = k * base, tolerance = Math.max(1.5 * df, 0.01 * target);
      const tone = steady.filter((t) => Math.abs(t.hz - target) <= tolerance).sort((x, y) => Math.abs(x.hz - target) - Math.abs(y.hz - target))[0];
      if (tone) hits.push({ k, tone });
    }
    const own = hits.filter(({ k }) => (k * base) % 300 !== 0).length;
    return { hits, own, valid: hits.some(({ k }) => k <= 3) };
  };
  const fifty = match(50), sixty = match(60);
  const evidence = { "50": fifty.valid ? fifty.own : 0, "60": sixty.valid ? sixty.own : 0 };
  if (evidence["50"] === evidence["60"]) return null;
  const [mainsHz, win] = evidence["50"] > evidence["60"] ? ([50, fifty] as const) : ([60, sixty] as const);
  const weights = win.hits.map(({ tone }) => 10 ** (tone.db / 10));
  const total = weights.reduce((s, w) => s + w, 0);
  for (const { tone } of win.hits) tone.hum = true;
  return {
    mainsHz,
    fundamentalHz: round(win.hits.reduce((s, { k, tone }, i) => s + (tone.hz / k) * weights[i]!, 0) / total, 2),
    harmonics: win.hits.map(({ k }) => k),
    db: db(total)!,
    evidence,
  };
}

export interface EburFrame { t: number; momentary: number | null; shortTerm: number | null; truePeak: number | null }

/** FFmpeg writes −120.7 LUFS where a window holds no audio yet. */
const lufs = (text: string) => {
  const v = Number(text);
  return Number.isFinite(v) && v > -120 ? v : null;
};

export function parseEburFrame(line: string): EburFrame | null {
  const m = /\bt:\s*([\d.]+)\s.*?\bM:\s*(\S+)\s+S:\s*(\S+).*?\bFTPK:((?:\s+(?:-?[\d.]+|-?inf|nan))+)\s+dBFS/.exec(line);
  if (!m) return null;
  const peaks = m[4]!.trim().split(/\s+/).map(Number).filter(Number.isFinite);
  return { t: round(Number(m[1]), 3), momentary: lufs(m[2]!), shortTerm: lufs(m[3]!), truePeak: peaks.length ? Math.max(...peaks) : null };
}

/** FFmpeg prints one frame true peak per channel of the file. */
const channelsOf = (line: string) => /\bFTPK:((?:\s+(?:-?[\d.]+|-?inf|nan))+)\s+dBFS/.exec(line)![1]!.trim().split(/\s+/).length;

function loudness(frames: EburFrame[], points: number): Loudness {
  const max = (key: "momentary" | "shortTerm") => {
    let best: { lufs: number; time: number } | null = null;
    for (const f of frames) { const v = f[key]; if (v !== null && (!best || v > best.lufs)) best = { lufs: v, time: f.t }; }
    return best;
  };
  const curve: Loudness["curve"] = [];
  const n = Math.min(points, frames.length);
  for (let i = 0; i < n; i++) {
    const part = frames.slice(Math.floor((i * frames.length) / n), Math.floor(((i + 1) * frames.length) / n));
    const top = (key: "momentary" | "shortTerm") => part.reduce<number | null>((m, f) => (f[key] !== null && (m === null || f[key]! > m) ? f[key] : m), null);
    curve.push({ t: part.at(-1)!.t, m: top("momentary"), s: top("shortTerm") });
  }
  return { momentaryMax: max("momentary"), shortTermMax: max("shortTerm"), curve };
}

/** Reads the header of the WAV FFmpeg streams, and returns its format and where the samples start, or null if incomplete. */
export function parseWavHeader(b: Buffer): { channels: number; sampleRate: number; dataOffset: number } | null {
  if (b.length < 12) return null;
  if (b.toString("latin1", 0, 4) !== "RIFF" || b.toString("latin1", 8, 12) !== "WAVE") throw new Error("not a WAV stream");
  let at = 12, format: { channels: number; sampleRate: number } | null = null;
  while (at + 8 <= b.length) {
    const id = b.toString("latin1", at, at + 4), size = b.readUInt32LE(at + 4);
    if (id === "data") return format ? { ...format, dataOffset: at + 8 } : null;
    if (at + 8 + size > b.length) return null;
    if (id === "fmt ") {
      const tag = b.readUInt16LE(at + 8), bits = b.readUInt16LE(at + 22);
      const float = tag === 3 || (tag === 0xfffe && b.readUInt16LE(at + 32) === 3);
      if (!float || bits !== 32) throw new Error(`unexpected sample format ${tag}/${bits}`);
      format = { channels: b.readUInt16LE(at + 10), sampleRate: b.readUInt32LE(at + 12) };
    }
    at += 8 + size + (size % 2);
  }
  return null;
}

/** Decodes the file once with FFmpeg: 32-bit float samples for the analysis, and EBU R128 frames from the same pass. */
export function listen(ffmpeg: string, path: string, options: ListenOptions): Promise<Listening> {
  const graph = "[0:a:0]asplit=2[a][b];[a]aformat=sample_fmts=flt:channel_layouts=mono|stereo[pcm];[b]ebur128=peak=true:framelog=verbose[e]";
  const args = ["-hide_banner", "-nostats", "-nostdin", "-v", "verbose", "-i", path, "-filter_complex", graph,
    "-map", "[pcm]", "-c:a", "pcm_f32le", "-f", "wav", "pipe:1", "-map", "[e]", "-f", "null", "-"];
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpeg, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const frames: EburFrame[] = [];
    let fileChannels = 0, last = "";
    let listener: Listener | null = null, pending: Buffer = Buffer.alloc(0), failure: Error | null = null;
    createInterface({ input: child.stderr }).on("line", (line) => {
      const f = parseEburFrame(line);
      if (f) { frames.push(f); if (!fileChannels) fileChannels = channelsOf(line); }
      else if (line.trim()) last = line.trim();
    });
    child.stdout.on("data", (chunk: Buffer) => {
      if (failure) return;
      try {
        pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
        if (!listener) {
          const header = parseWavHeader(pending);
          if (!header) return;
          listener = new Listener(header.sampleRate, header.channels as 1 | 2, options);
          pending = pending.subarray(header.dataOffset);
        }
        const usable = pending.length - (pending.length % (4 * listener.channels));
        if (!usable) return;
        // Copy to an aligned buffer: a chunk may start at any byte.
        const samples = new Float32Array(usable / 4);
        Buffer.from(samples.buffer).set(pending.subarray(0, usable));
        pending = pending.subarray(usable);
        listener.push(samples);
      } catch (e) {
        failure = e as Error;
        child.kill();
      }
    });
    child.once("error", (e: NodeJS.ErrnoException) =>
      reject(e.code === "ENOENT" ? new AuditionError("FFMPEG_MISSING", "FFmpeg was not found.", "Install FFmpeg or set AUDITION_MCP_FFMPEG to its path.") : e));
    child.once("close", (code) => {
      if (failure || code !== 0 || !listener) {
        reject(new AuditionError("MEASURE_FAILED", `FFmpeg could not analyze ${path}: ${failure?.message ?? last}`));
        return;
      }
      resolve(listener.finish(fileChannels || listener.channels, frames));
    });
  });
}
