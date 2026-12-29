/**
 * Some Audition effects keep their settings in one binary block, <presetChunkData>, instead of <parameter> elements.
 * In Audition 27 most blocks are: 1 version byte, " nafetS", a uint32, then 32-bit little-endian fields. Dynamics
 * packs its block instead: a version byte, then each section's on/off byte followed by its 32-bit fields.
 *
 * The fields carry no names. Each one listed here was identified in the effect's own window and then proven:
 * written to a session, mixed down and measured, and saved back unchanged by Audition (see e2e/run.mjs).
 * A block whose version or length differs from the one proven (with its learned part, where proven) is not read,
 * because its layout may differ.
 */
export interface ChunkParameter {
  /** Position of the 32-bit field after the 12-byte header; for a packed block, the setting's number. */
  field: number;
  /** For a packed block: where the value starts, in bytes. */
  offset?: number;
  /** A one-byte switch, 0 or 1, instead of a 32-bit float. */
  onOff?: boolean;
  name: string;
  unit: string;
  /**
   * Bounds that follow from what the setting is, not from Audition: Audition saves any value in the block as
   * written, so it cannot tell us its own limits. A ratio is at least 1:1, an amount shown as a percentage is
   * 0 to 1, a frequency is above 0 Hz. Values beyond these are refused before the session is touched.
   */
  min?: number;
  max?: number;
  integer?: boolean;
}

interface Layout {
  version: number;
  length: number;
  /** Packed blocks carry no " nafetS" header. */
  packed?: boolean;
  /**
   * What the effect has learned from the audio, saved after the settings: a uint32 count at `countAt`, 0 in a fresh
   * block, then that many values of `itemBytes` each. The settings keep their place; the learned part is kept as is.
   */
  learned?: { countAt: number; itemBytes: number };
  parameters: ChunkParameter[];
}

const MAGIC = " nafetS";
const ms = { unit: "ms", min: 0 };
const HEADER = 12;

const compressor = (version: number): Layout => ({
  version,
  length: 36,
  parameters: [
    { field: 0, name: "Output Gain", unit: "dB" },
    { field: 1, name: "Threshold", unit: "dB" },
    { field: 2, name: "Ratio", unit: "x:1", min: 1 },
    { field: 3, name: "Attack", unit: "ms", min: 0 },
    { field: 4, name: "Release", unit: "ms", min: 0 },
  ],
});

/** By componentID, as the session file names the effect. */
const LAYOUTS: Record<string, Layout> = {
  // Single-band Compressor
  "2da3e2bc-5005-481c-bbeb-7689d3169edf": compressor(1),
  // Tube-modeled Compressor
  "f527fd12-24bf-411f-a46e-5b997cec32d4": compressor(1),
  // Dynamics: AutoGate, Compressor, Expander and Limiter, each with its own switch. The block holds the values the
  // window shows, in its units; bytes 1 to 3 are always 0 and are not read.
  "1eee85a7-3087-439e-906d-dc6204330e25": {
    version: 0x12,
    length: 60,
    packed: true,
    parameters: [
      { field: 0, offset: 4, onOff: true, name: "AutoGate On", unit: "on" },
      { field: 1, offset: 5, name: "AutoGate Threshold", unit: "dB" },
      { field: 2, offset: 9, name: "AutoGate Attack", ...ms },
      { field: 3, offset: 13, name: "AutoGate Release", ...ms },
      { field: 4, offset: 17, name: "AutoGate Hold", ...ms },
      { field: 5, offset: 21, onOff: true, name: "Compressor On", unit: "on" },
      { field: 6, offset: 22, name: "Compressor Threshold", unit: "dB" },
      { field: 7, offset: 26, name: "Compressor Ratio", unit: "x:1", min: 1 },
      { field: 8, offset: 30, name: "Compressor Attack", ...ms },
      { field: 9, offset: 34, name: "Compressor Release", ...ms },
      { field: 10, offset: 38, name: "Compressor Makeup", unit: "dB" },
      { field: 11, offset: 42, onOff: true, name: "Expander On", unit: "on" },
      { field: 12, offset: 43, name: "Expander Threshold", unit: "dB" },
      { field: 13, offset: 47, name: "Expander Ratio", unit: "x:1", min: 1 },
      { field: 14, offset: 51, onOff: true, name: "Limiter On", unit: "on" },
      { field: 15, offset: 52, name: "Limiter Threshold", unit: "dB" },
      { field: 16, offset: 56, name: "Limiter Release", ...ms },
    ],
  },
  // DeEsser
  "ffbe710f-cd69-4139-ad26-65603616d9d4": {
    version: 4,
    length: 40,
    parameters: [
      { field: 0, name: "Threshold", unit: "dB" },
      { field: 3, name: "Center Frequency", unit: "Hz", min: Number.MIN_VALUE },
    ],
  },
  // DeHummer
  "25f78adc-442b-4221-8a59-d19d3bf14687": {
    version: 3,
    length: 36,
    parameters: [
      { field: 0, name: "Frequency", unit: "Hz", min: Number.MIN_VALUE },
      { field: 2, name: "Gain", unit: "dB" },
      { field: 5, name: "Number of Harmonics", unit: "", min: 1, integer: true },
    ],
  },
  // DeNoise. Once it has run over audio, Audition 27 can save its noise estimate after the settings: 4098 doubles,
  // 32,820 bytes in all. Amount stays at its place and governs the sound in either form (e2e and README).
  "c6762838-e451-4d22-9c90-b0eaa734605a": {
    version: 2, length: 36, learned: { countAt: 32, itemBytes: 8 },
    parameters: [{ field: 0, name: "Amount", unit: "0-1 (shown as %)", min: 0, max: 1 }],
  },
  // DeReverb. After playback it is saved in the same longer form as DeNoise (32,820 bytes), Amount at its place.
  "aeb0b5ea-5024-4f02-8097-81f8fd7aba92": {
    version: 2, length: 36, learned: { countAt: 32, itemBytes: 8 },
    parameters: [{ field: 0, name: "Amount", unit: "0-1 (shown as %)", min: 0, max: 1 }],
  },
};

/** Why a value does not fit a setting, or null when it does. */
export function outOfBounds(p: ChunkParameter, value: number): string | null {
  if (!Number.isFinite(value)) return "it is not a finite number";
  if (p.onOff && value !== 0 && value !== 1) return "it is 0 (off) or 1 (on)";
  if (p.integer && !Number.isInteger(value)) return "it must be a whole number";
  if (p.min !== undefined && value < p.min) return p.min === Number.MIN_VALUE ? "it must be above 0" : `the lowest is ${p.min}`;
  if (p.max !== undefined && value > p.max) return `the highest is ${p.max}`;
  return null;
}

export class PresetChunk {
  private constructor(
    private readonly bytes: Buffer,
    readonly parameters: ChunkParameter[],
  ) {}

  /** The block, if this effect's layout is known and the block matches it. */
  static read(componentId: string, base64: string): PresetChunk | null {
    const layout = LAYOUTS[componentId];
    if (!layout) return null;
    const bytes = Buffer.from(base64.trim(), "base64");
    const learned = layout.learned && bytes.length >= layout.length ? layout.learned.itemBytes * bytes.readUInt32LE(layout.learned.countAt) : 0;
    const valid = bytes.length === layout.length + learned && bytes[0] === layout.version && (layout.packed || bytes.toString("latin1", 1, HEADER - 4) === MAGIC);
    return valid ? new PresetChunk(bytes, layout.parameters) : null;
  }

  /** The value as Audition reads it: a 32-bit float, shown to 7 significant digits. */
  get(p: ChunkParameter): number {
    const at = p.offset ?? HEADER + 4 * p.field;
    return p.onOff ? this.bytes[at]! : Number(this.bytes.readFloatLE(at).toPrecision(7));
  }

  set(p: ChunkParameter, value: number): void {
    const at = p.offset ?? HEADER + 4 * p.field;
    if (p.onOff) this.bytes[at] = value;
    else this.bytes.writeFloatLE(value, at);
  }

  toBase64(): string {
    return this.bytes.toString("base64");
  }
}
