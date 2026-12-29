/**
 * Rack effect parameters in the units Audition shows, for the effects and parameters whose scale was measured.
 * The session file stores each one as a fraction of its range; the conversions below were found by writing values,
 * mixing down and measuring the result (e2e/run.mjs, "unit" steps), and are offered only over the span measured.
 * A few are labelled "window": their scale was read in the effect's own window (both ends of its slider and the default
 * Audition stores), Audition saves the value back as written, and audio confirms the direction but not the size.
 * Parameters are found by index, never by the names Audition writes in its interface language.
 */
export interface Context {
  sampleRate: number;
}

export interface UnitParameter {
  name: string;
  index: number;
  unit: string;
  min: (c: Context) => number;
  max: (c: Context) => number;
  /** When only some values were measured. */
  choices?: readonly number[];
  toUnit: (fraction: number, c: Context) => number;
  toFraction: (value: number, c: Context) => number;
  /** How the scale is known: measured in audio, or read in the window with its direction confirmed in audio. */
  proof: "audio" | "window";
}

interface Effect {
  name: string;
  parameters: UnitParameter[];
  /** Index and value a parameter's scale depends on; a different value there leaves the scale unproven. */
  requires?: { index: number; value: number; for: string[] };
}

const fixed = (n: number) => () => n;
const linear = (name: string, index: number, unit: string, offset: number, span: number, min: number, max: number, proof: "audio" | "window" = "audio"): UnitParameter => ({
  name, index, unit, min: fixed(min), max: fixed(max), proof,
  toUnit: (v) => offset + span * v,
  toFraction: (x) => (x - offset) / span,
});
const onOff = (name: string, index: number): UnitParameter => ({ name, index, unit: "on", min: fixed(0), max: fixed(1), choices: [0, 1], toUnit: (v) => v, toFraction: (x) => x, proof: "audio" });
/** Frequencies stored as a fraction of the span from `low` Hz to half the session's sample rate. */
const frequency = (name: string, index: number, low: number, measuredLow: number): UnitParameter => ({
  name, index, unit: "Hz", min: fixed(measuredLow), max: (c) => c.sampleRate / 2, proof: "audio",
  toUnit: (v, c) => low + (c.sampleRate / 2 - low) * v,
  toFraction: (x, c) => (x - low) / (c.sampleRate / 2 - low),
});

const eqBands = [1, 2, 3, 4, 5].flatMap((n) => {
  const i = 4 * n;
  return [
    frequency(`Band ${n} Frequency`, i, 20, 20),
    // Q of the RBJ peaking filter, matched at Q 0.5, 1.25, 2.5, 5 and 12.5; the band's gain held at Q 50.
    linear(`Band ${n} Q`, i + 1, "Q", 0, 2500, 0.5, 50),
    linear(`Band ${n} Gain`, i + 2, "dB", -48, 96, -24, 24),
    onOff(`Band ${n} On`, i + 3),
  ];
});

const EFFECTS: Record<string, Effect> = {
  // Parametric Equalizer. Gains measured at -24, +12 and +24 dB; frequencies at 48 and 44.1 kHz.
  "8edcd326-33de-4a4d-985b-f1bf48ed1427": {
    name: "ParametricEQ",
    parameters: [
      linear("Output Gain", 24, "dB", -96, 144, -24, 12),
      // A first-order shelf: at its frequency it is 3 dB short of its gain.
      frequency("Low Shelf Frequency", 0, 20, 20),
      linear("Low Shelf Gain", 1, "dB", -48, 96, -24, 24),
      onOff("Low Shelf On", 29),
      frequency("High Shelf Frequency", 2, 20, 20),
      linear("High Shelf Gain", 3, "dB", -48, 96, -24, 24),
      onOff("High Shelf On", 30),
      ...eqBands,
      // Filters: -3 dB at their frequency.
      onOff("High Pass On", 37),
      frequency("High Pass Frequency", 38, 20, 20),
      { ...linear("High Pass Slope", 39, "dB/octave", 0, 60, 12, 24), choices: [12, 24] },
      onOff("Low Pass On", 40),
      frequency("Low Pass Frequency", 41, 20, 20),
      { ...linear("Low Pass Slope", 42, "dB/octave", 0, 60, 12, 24), choices: [12, 24] },
    ],
    // Q was measured with Constant Q, the default.
    requires: { index: 25, value: 1, for: eqBands.filter((p) => p.unit === "Q").map((p) => p.name) },
  },
  // Hard Limiter.
  "e0b23f05-f1a7-4ef7-9b50-7ec3e3002058": {
    name: "HardLimit",
    parameters: [
      linear("Ceiling", 0, "dBFS", -100, 100, -25, -0.1),
      linear("Input Boost", 1, "dB", -100, 150, -50, 25),
    ],
  },
  // Adaptive Noise Reduction. The window shows 0 to 40 dB and stores 20 dB as 0.5; asked for 10, 20 and 40 dB, it
  // took 8.2, 11.6 and 12.3 dB off stationary noise: it adapts, so the amount is an upper bound, not a result.
  "f83ad984-04c6-4474-b8c0-e31d98875cfe": { name: "AdaptiveNoiseReduction", parameters: [linear("Reduce Noise By", 0, "dB", 0, 40, 0, 40, "window")] },
  // Speech Volume Leveler. The window shows -20 to -10 dB RMS and stores -12 as 0.8; on a steady tone a lower target
  // gave a lower output, by less than the target moved.
  "3034b5c2-23a7-43b6-a1ef-9c4047f4368d": { name: "IntraClip", parameters: [linear("Target Volume Level", 0, "dB RMS", -20, 10, -20, -10, "window")] },
  // Notch Filter: six notches, depth measured at -48 and -25 dB.
  "ee38cdc5-5914-4a75-b7dd-73a265e55c31": {
    name: "NotchFilter",
    parameters: [1, 2, 3, 4, 5, 6].flatMap((n) => [
      frequency(`Notch ${n} Frequency`, n - 1, 0.5, 20),
      linear(`Notch ${n} Gain`, n + 5, "dB", -96, 192, -48, 0),
      onOff(`Notch ${n} On`, n + 11),
    ]),
  },
};

export const unitEffect = (componentID: string): Effect | undefined => EFFECTS[componentID];

export function unitParameter(componentID: string, name: string): UnitParameter | undefined {
  const wanted = name.toLowerCase();
  return EFFECTS[componentID]?.parameters.find((p) => p.name.toLowerCase() === wanted);
}

const round = (x: number) => Number(x.toPrecision(6));

/** The value in its unit, rounded to what a 32-bit float holds. */
export const inUnit = (p: UnitParameter, fraction: number, c: Context) => round(p.toUnit(fraction, c));

/** Why a value cannot be written in this unit, or null. */
export function unitProblem(p: UnitParameter, value: number, c: Context): string | null {
  if (!Number.isFinite(value)) return "it is not a finite number";
  if (p.choices && !p.choices.includes(value)) return `the values measured are ${p.choices.join(", ")} ${p.unit}`;
  const [min, max] = [p.min(c), p.max(c)];
  if (value < min || value > max) return `the measured span is ${round(min)} to ${round(max)} ${p.unit}`;
  return null;
}
