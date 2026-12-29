import { AUDITION_DEFAULTS } from "./effect-defaults.js";

/** The effects the server can put in a rack without opening their window, by stable English name. */
export type EffectName = keyof typeof AUDITION_DEFAULTS.effects;
export const EFFECT_NAMES = Object.keys(AUDITION_DEFAULTS.effects) as EffectName[];

/** Slots in an Audition rack. */
export const RACK_SLOTS = 16;

export interface EffectDefaults {
  componentID: string;
  parameters?: readonly (readonly [number, number])[];
  chunk?: string;
}

export const effectDefaults = (name: EffectName): EffectDefaults => AUDITION_DEFAULTS.effects[name];

/** The effect name of a component id, if it is one the server knows. */
export const effectOf = (componentID: string): EffectName | undefined =>
  EFFECT_NAMES.find((name) => AUDITION_DEFAULTS.effects[name].componentID === componentID);

export const rackParts = AUDITION_DEFAULTS.rack;
