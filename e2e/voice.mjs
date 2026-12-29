// A voice chain built from what audition_analyze hears: a synthetic voice to test it with, the rules that pick
// each effect from a measurement, and a run that applies them in a session and measures the mix again.
import { join } from "node:path";
import { floatWav } from "./response.mjs";

/**
 * About 20 s of a voiced, vowel-shaped tone with a moving pitch, in phrases with pauses between them, plus mains
 * hum at 60 Hz and two harmonics, hiss and short clicks. Everything is seeded, so every run is the same file.
 */
export function syntheticVoice(seconds = 20, rate = 48000) {
  let seed = 7;
  const random = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  const vowels = [[700, 1200, 2600], [400, 2000, 2800], [300, 900, 2400]];
  const formant = (f, [a, b, c]) => Math.exp(-(((f - a) / 110) ** 2)) + 0.6 * Math.exp(-(((f - b) / 140) ** 2)) + 0.3 * Math.exp(-(((f - c) / 200) ** 2)) + 0.03;
  const clicks = Array.from({ length: 12 }, () => Math.floor(random() * (seconds - 1) * rate) + rate / 2);
  let phase = 0;
  const hiss = 10 ** (-62 / 20) * Math.sqrt(3);
  const sample = (t) => {
    const f0 = 125 * (1 + 0.06 * Math.sin(2 * Math.PI * 0.7 * t) + 0.03 * Math.sin(2 * Math.PI * 3.1 * t));
    phase += (2 * Math.PI * f0) / rate;
    const inPhrase = t % 3.5 < 2.6 && t > 0.4 && t < seconds - 0.4;
    let voice = 0;
    if (inPhrase) {
      const syllable = Math.floor(t * 4), vowel = vowels[syllable % 3];
      const envelope = 0.15 + 0.85 * Math.sin(Math.PI * ((t * 4) % 1)) ** 2;
      for (let k = 1; k * f0 < 8000; k++) voice += (formant(k * f0, vowel) / k) * Math.sin(k * phase);
      voice *= 0.36 * envelope;
    }
    const hum = 0.01 * Math.sin(2 * Math.PI * 60 * t) + 0.004 * Math.sin(2 * Math.PI * 180 * t + 1) + 0.002 * Math.sin(2 * Math.PI * 300 * t + 2);
    const n = Math.round(t * rate), click = clicks.some((c) => n >= c && n < c + 3) ? [0.9, -0.6, 0.3][n - clicks.find((c) => n >= c && n < c + 3)] : 0;
    return voice + hum + hiss * (2 * random() - 1) + click;
  };
  return floatWav(seconds, rate, sample);
}

/**
 * The repairs the measurements call for, each with the measurement behind it. Settings are only those whose
 * units were proven by measurement; the rest stay at Audition's defaults.
 */
export function planRepair(a) {
  const chain = [], reasons = [];
  const hum = a.tones?.hum;
  if (hum) {
    // A notch on each harmonic heard, up to the six notches the filter has.
    const notches = hum.harmonics.slice(0, 6).map((k) => hum.fundamentalHz * k);
    const settings = {};
    for (let n = 1; n <= 6; n++) {
      if (n <= notches.length) Object.assign(settings, { [`Notch ${n} Frequency`]: notches[n - 1], [`Notch ${n} Gain`]: -48, [`Notch ${n} On`]: 1 });
      else settings[`Notch ${n} On`] = 0;
    }
    chain.push({ effect: "NotchFilter", settings });
    reasons.push(`hum: ${hum.mainsHz} Hz mains at ${hum.db} dB with harmonics ${hum.harmonics.join(", ")}: notches at ${notches.map((f) => +f.toFixed(1)).join(", ")} Hz, -48 dB`);
  }
  // Peaks far above the loudest short-term loudness are not voice: speech peaks sit some 10 to 15 dB above it.
  const shortTerm = a.loudness.shortTermMax?.lufs, peak = a.levels.samplePeakDbfs;
  if (shortTerm !== undefined && peak !== null && peak - shortTerm >= 18) {
    chain.push({ effect: "AutoClickRemover", settings: {} });
    reasons.push(`clicks: sample peak ${peak} dBFS is ${(peak - shortTerm).toFixed(1)} dB above the loudest short-term loudness (${shortTerm} LUFS); remover at its defaults, whose scale is not measured`);
  }
  const floor = a.timeline.roomTone.floorDb;
  if (floor !== null && floor > -65) {
    chain.push({ effect: "DeNoise", settings: {} });
    reasons.push(`noise: the room tone between phrases is ${floor} dB; DeNoise at its default amount`);
  }
  if (a.timeline.clipped.count) reasons.push(`clipping: ${a.timeline.clipped.count} stretches clipped; none of the measured effects repairs it, so it stays`);
  return { chain, reasons };
}

/**
 * The level last, from a measurement of the repaired mix: removing hum, clicks and noise changes the loudness.
 * The hard limiter gives the gain and holds the peaks under the ceiling; the loudness it reaches is measured after.
 */
export function planLevel(levels, { targetLufs = -16, ceilingDbfs = -1 } = {}) {
  const lufs = levels.integratedLufs, peak = levels.truePeakDbtp;
  if (lufs === null || (Math.abs(lufs - targetLufs) <= 1 && (peak === null || peak <= ceilingDbfs))) return null;
  const boost = Math.min(25, Math.max(-50, +(targetLufs - lufs).toFixed(2)));
  return {
    step: { effect: "HardLimit", settings: { "Input Boost": boost, Ceiling: ceilingDbfs } },
    reason: `level: ${lufs} LUFS integrated, ${peak} dBTP after the repairs: ${boost} dB into a limiter at ${ceilingDbfs} dBFS, toward ${targetLufs} LUFS`,
  };
}

const summary = (a) => ({
  integratedLufs: a.levels.integratedLufs, truePeakDbtp: a.levels.truePeakDbtp, samplePeakDbfs: a.levels.samplePeakDbfs,
  loudnessRangeLu: a.levels.loudnessRangeLu, shortTermMaxLufs: a.loudness.shortTermMax?.lufs ?? null,
  hum: a.tones?.hum ? { hz: a.tones.hum.fundamentalHz, db: a.tones.hum.db, harmonics: a.tones.hum.harmonics } : null,
  steadyTones: a.tones?.list.filter((t) => t.steady).map((t) => ({ hz: t.hz, db: t.db })) ?? [],
  roomToneDb: a.timeline.roomTone.floorDb, silences: a.timeline.silences.count, clipped: a.timeline.clipped.count,
  bands: Object.fromEntries(a.bands.map((b) => [b.name, b.db])),
});

/** A level of a tone near hz in an analysis, or null. */
export const toneDb = (a, hz) => a.tones?.list.find((t) => Math.abs(t.hz - hz) < 1)?.db ?? null;

/**
 * Analyzes the file and builds the repairs it calls for on one track of a new session; measures that mix and
 * adds the level stage it calls for; writes the final mix to `output` and analyzes it again.
 */
export async function runChain(call, dir, file, output, options) {
  const source = await call("open", { path: file });
  let session;
  try {
    const before = await call("analyze", { document: source.id, detail: "full" });
    const plan = planRepair(before);
    session = await call("create_session", { path: join(dir, `chain-${process.pid}-${Date.now()}.sesx`), sampleRate: source.sampleRate });
    const track = await call("add_track", { document: session.id, name: "Voice" });
    await call("add_clip", { document: session.id, track: track.id, source: source.id });
    await call("save", { document: session.id });
    const verified = [];
    const add = async (steps, from) => {
      let r = await call("session_edit", { document: session.id, changes: steps.map((e, i) => ({ track: "Voice", insert: e.effect, position: from + i })) });
      session = r.document;
      const settings = steps.flatMap((e, i) => Object.entries(e.settings).map(([parameter, value]) => ({ track: "Voice", component: `slot${from + i}`, parameter, value })));
      if (settings.length) { r = await call("session_edit", { document: session.id, changes: settings }); session = r.document; verified.push(...r.verified); }
    };
    if (plan.chain.length) await add(plan.chain, 0);
    const repaired = await call("mixdown", { document: session.id });
    let level;
    try { level = planLevel(await call("analyze", { document: repaired.id }), options); }
    finally { await call("close", { document: repaired.id, discard: true }); }
    if (level) { await add([level.step], plan.chain.length); plan.chain.push(level.step); plan.reasons.push(level.reason); }
    const mix = await call("mixdown", { document: session.id });
    let after;
    try {
      await call("export", { document: mix.id, path: output, format: "wav", bitDepth: 32 });
      after = await call("analyze", { document: mix.id, detail: "full" });
    } finally { await call("close", { document: mix.id, discard: true }); }
    return { plan, verified, before: summary(before), after: summary(after), raw: { before, after } };
  } finally {
    if (session) await call("close", { document: session.id, discard: true });
    await call("close", { document: source.id, discard: true });
  }
}
