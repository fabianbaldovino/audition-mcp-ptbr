import { DOMParser, XMLSerializer, type Document, type Element } from "@xmldom/xmldom";
import { AuditionError } from "../errors.js";
import { EFFECT_NAMES, effectDefaults, effectOf, RACK_SLOTS, rackParts, type EffectName } from "./effects.js";
import { outOfBounds, PresetChunk } from "./preset-chunk.js";
import { inUnit, unitEffect, unitParameter, unitProblem, type UnitParameter } from "./units.js";

/** One change to a session file. `track` is a track id, name or "mix"; `clip` is a clip id or name on any track. */
export interface SessionChange {
  track?: string | undefined;
  clip?: string | undefined;
  volumeDb?: number | undefined;
  pan?: number | undefined;
  fadeIn?: number | undefined;
  fadeOut?: number | undefined;
  component?: string | undefined;
  parameter?: string | undefined;
  value?: number | undefined;
  powered?: boolean | undefined;
  /** Puts this effect in the rack of the track or clip, with Audition's default settings. */
  insert?: EffectName | undefined;
  /** For insert: the slot, from 0. If it is taken, it and the effects after it move down one slot. Default: after the last effect. */
  position?: number | undefined;
  /** Takes the component, a rack effect, out of the rack. */
  remove?: boolean | undefined;
  /** Sends the track to a bus, by id or name, or to "mix". */
  output?: string | undefined;
}

export interface ComponentInfo {
  id: string;
  type: string;
  name: string;
  powered: boolean;
  parameters: { index: number; name: string; value: number; unit?: string }[];
  /** For effects whose scales were measured: the same settings in the units Audition shows. Set them by these names. */
  settings?: { name: string; value: number; unit: string; proof: "audio" | "window" }[];
  /** For effects that keep their settings in a binary block: what of it can be set. */
  note?: string;
}

/** A value the session should hold after a change, and the value it holds. */
export interface Check {
  target: string;
  field: string;
  expected: number | boolean | string;
  found: number | boolean | string | null;
  tolerance: number;
  ok: boolean;
  /** The saved file holds the effect's binary block in a form this server cannot read: the value could not be checked. */
  unreadable?: true;
}

const PARTIAL = "Only the parameters listed can be set; the effect's other settings are kept as they are.";
const OPAQUE = "This effect keeps its settings in a binary block this server cannot read or set. Only 'powered' can be changed.";

/**
 * Rack effect parameters are stored normalized to 0..1. Of the 462 that Audition 27 wrote for its 48 rack effects,
 * only these held a whole number above 1, so they are choices, not fractions (componentID:index).
 * A value outside 0..1 elsewhere is not kept: Audition replaces it with the default, and may reset the effect's
 * other parameters with it.
 */
const WHOLE_NUMBERS = new Set([
  "0a1016a3-74e6-4c93-8b6c-e058a1419bf1:15", // Center Channel Extractor
  "0a1016a3-74e6-4c93-8b6c-e058a1419bf1:19",
  "31d33f85-3288-489e-8390-d03c60d9ce6c:9", // Chorus
]);

/**
 * Track layouts measured into a stereo bus or the mix, on Audition 27. Audition writes a mono track's output the way
 * it writes a stereo one's, and pans it into the stereo bus with the session's pan law.
 */
const ROUTABLE = new Set(["stereo", "mono"]);

const fail = (code: string, message: string, hint?: string): never => {
  throw new AuditionError(code, message, hint);
};
const attr = (el: Element, name: string) => el.getAttribute(name) ?? "";
const children = (el: Element, tag: string) =>
  Array.from(el.childNodes).filter((n): n is Element => n.nodeType === 1 && n.nodeName === tag);
const child = (el: Element, tag: string) => children(el, tag)[0];
const toAmplitude = (db: number) => 10 ** (db / 20);
const toDb = (amplitude: number) => (amplitude > 0 ? Number((20 * Math.log10(amplitude)).toFixed(3)) : null);
const format = (value: number) => String(Number(value.toFixed(12)));
/** Audition stores values as 32-bit floats. */
const float32 = (value: number) => Math.max(1e-6, Math.abs(value) * 1e-6);

const escapeXml = (text: string) => text.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

/**
 * An empty stereo session. Audition can only create one through a dialog, so the server writes the file.
 * Logarithmic panning keeps a centered track at its level; Audition's own default lowers it by 3 dB.
 */
export function emptySession(name: string, sampleRate: number): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="no" ?>
<!DOCTYPE sesx>
<sesx version="1.9">
<session appBuild="27.0" appVersion="27.0" audioChannelType="stereo" bitDepth="32" duration="${sampleRate * 30}" sampleRate="${sampleRate}">
<name>${escapeXml(name)}</name>
<tracks>
<masterTrack automationLaneOpenState="false" id="10000" index="1" select="false" visible="true"><trackParameters trackHeight="134" trackHue="-1" trackMinimized="false"><name>Mix</name></trackParameters><trackAudioParameters audioChannelType="stereo" automationMode="1" monitoring="false" recordArmed="false" solo="false" soloSafe="true"/></masterTrack>
</tracks>
<sessionState ctiPosition="0" smpteStart="0"><mixingOptionState defaultPanModeLogarithmic="true" panPower="-3" playOverlappingClips="false"/></sessionState>
</session>
<files/>
</sesx>
`;
}

/** An Audition session (.sesx), edited in place so everything the server does not know stays untouched. */
export class SessionFile {
  /**
   * The effect each applied change named. Later inserts and removals in the same request renumber slots, so a change
   * is verified against where its effect ended up, not against the slot it was named by.
   */
  private readonly targets = new WeakMap<SessionChange, Element>();

  private constructor(
    private readonly doc: Document,
    private readonly session: Element,
    readonly sampleRate: number,
  ) {}

  static parse(xml: string): SessionFile {
    let doc: Document;
    try {
      const onError = (level: string, message: string) => {
        if (level !== "warning") throw new Error(message);
      };
      doc = new DOMParser({ onError }).parseFromString(xml.replace(/^\uFEFF/, ""), "text/xml");
    } catch (e) {
      return fail("BAD_SESSION", `The session file is not valid XML: ${(e as Error).message}`);
    }
    const root = doc.documentElement;
    const session = root?.nodeName === "sesx" ? child(root, "session") : undefined;
    if (!session) return fail("BAD_SESSION", "The file is not an Audition session (.sesx).");
    return new SessionFile(doc, session, Number(attr(session, "sampleRate")));
  }

  toString(): string {
    return new XMLSerializer().serializeToString(this.doc);
  }

  describe() {
    return {
      sampleRate: this.sampleRate,
      tracks: this.tracks().map((track) => ({
        id: attr(track, "id"),
        name: this.trackName(track),
        kind: track.nodeName.replace(/Track$/, ""),
        ...this.levels(track),
        effects: this.components(track).map((c) => this.info(c)),
        clips: children(track, "audioClip").map((clip) => ({
          id: attr(clip, "id"),
          name: attr(clip, "name"),
          start: Number(attr(clip, "startPoint")) / this.sampleRate,
          end: Number(attr(clip, "endPoint")) / this.sampleRate,
          ...this.levels(clip),
          effects: this.components(clip).map((c) => this.info(c)),
        })),
      })),
    };
  }

  /**
   * Applies one change. Anything that cannot be stored as asked is refused before the file changes.
   * Slots are named as they are when the change comes: after the changes before it in the request.
   * Returns the change as it was applied, for verify: an insert carries the slot it took.
   */
  apply(change: SessionChange): SessionChange {
    const owner = this.owner(change);
    if (change.insert !== undefined || change.remove) return this.editRack(owner, change);
    if (change.position !== undefined) fail("BAD_CHANGE", "position goes with insert.");
    const route = change.output === undefined ? undefined : this.routeTarget(owner, change.output);
    const component = change.component === undefined ? undefined : this.findComponent(owner, change.component);
    if (!component && (change.parameter !== undefined || change.value !== undefined || change.powered !== undefined)) {
      fail("BAD_CHANGE", "parameter, value and powered need a component.");
    }
    if ((change.parameter === undefined) !== (change.value === undefined)) fail("BAD_CHANGE", "parameter and value go together.");
    for (const tag of ["fadeIn", "fadeOut"] as const) if (change[tag] !== undefined) this.checkFade(owner, tag, change[tag]);
    const panner = change.pan === undefined ? undefined : this.panner(owner);
    const target = component && change.parameter !== undefined ? this.parameterTarget(component, change.parameter, change.value!) : undefined;

    // Everything is valid: write.
    if (change.volumeDb !== undefined) this.write(this.fader(owner), "volume", toAmplitude(change.volumeDb));
    if (panner) this.write(panner, "0", change.pan!);
    if (change.fadeIn !== undefined) this.setFade(owner, "fadeIn", change.fadeIn);
    if (change.fadeOut !== undefined) this.setFade(owner, "fadeOut", change.fadeOut);
    if (component && change.powered !== undefined) this.powerElement(component).setAttribute("powered", String(change.powered));
    target?.();
    if (route) route.output.setAttribute("outputID", route.id);
    const applied = { ...change };
    if (component) this.targets.set(applied, component);
    return applied;
  }

  /**
   * Compares a file Audition saved with the state this file reached after `applied`, the changes apply returned.
   * Each rack an insert or removal touched must hold the same effects in the same slots. Every other field is
   * checked on the effect it was set on, wherever that effect ended up; the last change to a field wins, and a
   * setting on an effect removed later in the request is not checked.
   */
  verify(saved: SessionFile, applied: SessionChange[]): Check[] {
    const last = new Map<string, Check>();
    const racks = new Map<Element, SessionChange>();
    for (const change of applied) {
      const owner = this.owner(change);
      if (change.insert !== undefined || change.remove) {
        racks.set(owner, { track: change.track, clip: change.clip });
        continue;
      }
      const component = this.targets.get(change);
      if (component && !this.components(owner).includes(component)) continue;
      const settled = component ? { ...change, component: this.componentId(component) } : change;
      for (const c of saved.check(settled)) last.set(`${c.target}|${c.field}`, c);
    }
    for (const [owner, where] of racks) {
      const expected = this.rackListing(owner);
      const found = saved.rackListing(saved.owner(where));
      last.set(`${this.where(owner)}|rack`, { target: this.where(owner), field: "rack", expected, found, tolerance: 0, ok: found === expected });
    }
    return [...last.values()];
  }

  /** The effects in a rack by slot, as "0:HardLimit 1:ParametricEQ"; "empty" for none. */
  private rackListing(owner: Element): string {
    const slots = children(child(owner, "effectsRack") ?? owner, "slot").filter((s) => child(s, "component"));
    const name = (s: Element) => {
      const id = attr(child(s, "component")!, "componentID");
      return effectOf(id) ?? (attr(child(s, "component")!, "name") || id);
    };
    return slots.map((s) => [Number(attr(s, "slotIndex")), name(s)] as const).sort((a, b) => a[0] - b[0]).map(([i, n]) => `${i}:${n}`).join(" ") || "empty";
  }

  private where(owner: Element): string {
    return owner.nodeName === "audioClip" ? `clip ${attr(owner, "id")} on track ${attr(owner.parentNode as Element, "id")}` : `track ${attr(owner, "id")}`;
  }

  /**
   * Checks a route and returns where it writes. Only stereo and mono into stereo are proven by measurement; a route
   * that leads back to the track would feed it its own output.
   */
  private routeTarget(owner: Element, key: string): { output: Element; id: string } {
    if (owner.nodeName !== "audioTrack" && owner.nodeName !== "busTrack") fail("BAD_CHANGE", "output belongs to audio and bus tracks.");
    const tracks = this.tracks();
    const buses = tracks.filter((t) => t.nodeName === "busTrack");
    const byId = buses.filter((t) => attr(t, "id") === key);
    const matches = byId.length ? byId : buses.filter((t) => this.trackName(t) === key);
    const target = key === "mix" ? tracks.find((t) => t.nodeName === "masterTrack") : matches.length === 1 ? matches[0] : undefined;
    if (!target) return fail("NOT_FOUND", `No single bus track is "${key}".`, `Buses: ${buses.map((b) => `${attr(b, "id")} ${this.trackName(b)}`).join(", ") || "none"}`);
    const layout = (t: Element) => attr(this.mixer(t), "audioChannelType");
    if (!ROUTABLE.has(layout(owner)) || layout(target) !== "stereo") {
      fail("NOT_SUPPORTED", `Routing ${layout(owner)} into ${layout(target)} is not proven.`, "Only stereo and mono tracks into stereo buses or the mix.");
    }
    for (let t: Element | undefined = target, steps = 0; t && t.nodeName !== "masterTrack"; steps++) {
      if (t === owner || steps > tracks.length) fail("LOOP", `Sending "${this.trackName(owner)}" to "${key}" would feed the track its own output.`);
      const next = child(this.mixer(t), "trackOutput");
      t = next && attr(next, "type") === "trackID" ? tracks.find((x) => attr(x, "id") === attr(next, "outputID")) : undefined;
    }
    const output = child(this.mixer(owner), "trackOutput");
    if (!output || attr(output, "type") !== "trackID") return fail("NOT_SUPPORTED", `Track "${this.trackName(owner)}" does not send to a track in the session file.`);
    return { output, id: attr(target, "id") };
  }

  /** Puts an effect in a rack, creating the rack as Audition writes it if there is none, or takes one out. */
  private editRack(owner: Element, change: SessionChange): SessionChange {
    const others = (["volumeDb", "pan", "fadeIn", "fadeOut", "parameter", "value", "powered", "output"] as const).filter((k) => change[k] !== undefined);
    if (others.length || (change.insert !== undefined && change.remove)) {
      fail("BAD_CHANGE", "An insert or a removal is a change of its own.", others.length ? `Send ${others.join(", ")} as another change.` : undefined);
    }
    if (change.remove) {
      if (change.component === undefined) return fail("BAD_CHANGE", "remove needs the component, as slot0.");
      const slot = this.slotOf(this.findComponent(owner, change.component)) ?? fail("BAD_CHANGE", `"${change.component}" is a mixer part, not an effect in the rack.`);
      slot.parentNode!.removeChild(slot);
      return { ...change, position: Number(attr(slot, "slotIndex")) };
    }
    const name = change.insert!;
    if (change.component !== undefined) fail("BAD_CHANGE", "insert takes no component.");
    if (!EFFECT_NAMES.includes(name)) fail("NOT_SUPPORTED", `"${name}" is not an effect the server can insert.`, `Available: ${EFFECT_NAMES.join(", ")}`);
    const rack = child(owner, "effectsRack") ?? this.createRack(owner);
    const taken = new Map(children(rack, "slot").map((s) => [Number(attr(s, "slotIndex")), s] as const));
    const position = change.position ?? Math.max(-1, ...taken.keys()) + 1;
    if (!Number.isInteger(position) || position < 0 || position >= RACK_SLOTS) fail("BAD_VALUE", `A rack has slots 0 to ${RACK_SLOTS - 1}.`);
    let free = position;
    while (taken.has(free)) free++;
    if (free >= RACK_SLOTS) fail("RACK_FULL", `No slot is free from ${position} on.`, "Remove an effect first.");
    for (let i = free - 1; i >= position; i--) taken.get(i)!.setAttribute("slotIndex", String(i + 1));
    const slot = this.create("slot", { powered: "true", slotIndex: String(position) });
    slot.appendChild(this.newEffect(name));
    rack.insertBefore(slot, children(rack, "slot").find((s) => Number(attr(s, "slotIndex")) > position) ?? null);
    return { ...change, position };
  }

  /** A rack with the parts Audition writes in every rack: a clip's comes first, a track's after its audio settings. */
  private createRack(owner: Element): Element {
    const rack = this.create("effectsRack", { preFader: "true" });
    for (const part of rackParts) {
      const component = this.create("component", { ...(part.componentID ? { componentID: part.componentID } : {}), id: part.id, powered: "true" });
      for (const [index, value] of part.parameters) component.appendChild(this.create("parameter", { index: String(index), parameterValue: String(value) }));
      rack.appendChild(component);
    }
    const after = owner.nodeName === "audioClip" ? null : this.mixer(owner);
    owner.insertBefore(rack, after ? after.nextSibling : owner.firstChild);
    return rack;
  }

  /** The effect with the settings Audition gives it when it is added. */
  private newEffect(name: EffectName): Element {
    const defaults = effectDefaults(name);
    const component = this.create("component", { componentID: defaults.componentID });
    if (defaults.chunk) {
      const data = this.create("presetChunkData", {});
      data.appendChild(this.doc.createCDATASection(defaults.chunk));
      component.appendChild(data);
    }
    for (const [index, value] of defaults.parameters ?? []) component.appendChild(this.create("parameter", { index: String(index), parameterValue: String(value) }));
    return component;
  }

  /** What the file holds for each field of a change that is not an insert or removal, against what was asked. */
  check(change: SessionChange): Check[] {
    if (change.insert !== undefined || change.remove) fail("BAD_CHANGE", "A rack edit is checked by verify, on the whole rack.");
    const owner = this.owner(change);
    const where = this.where(owner);
    const out: Check[] = [];
    const add = (field: string, expected: number | boolean | string, found: number | boolean | string | null, tolerance: number) =>
      out.push({ target: where, field, expected, found, tolerance, ok: found !== null && (typeof expected === "number" ? Math.abs((found as number) - expected) <= tolerance : found === expected) });
    if (change.output !== undefined) {
      const output = child(this.mixer(owner), "trackOutput");
      const target = change.output === "mix" ? this.tracks().find((t) => t.nodeName === "masterTrack") : this.tracks().find((t) => t.nodeName === "busTrack" && (attr(t, "id") === change.output || this.trackName(t) === change.output));
      add("output", target ? attr(target, "id") : change.output, output ? attr(output, "outputID") : null, 0);
    }
    if (change.volumeDb !== undefined) add("volumeDb", change.volumeDb, this.levels(owner).volumeDb, 1e-4);
    if (change.pan !== undefined) add("pan", change.pan, this.levels(owner).pan, float32(change.pan));
    for (const tag of ["fadeIn", "fadeOut"] as const) {
      if (change[tag] === undefined) continue;
      const fade = child(owner, tag);
      const found = fade ? (Number(attr(fade, "endPoint")) - Number(attr(fade, "startPoint"))) / this.sampleRate : null;
      add(tag, Math.round(change[tag]! * this.sampleRate) / this.sampleRate, found, 0.5 / this.sampleRate);
    }
    if (change.component !== undefined) {
      const component = this.findComponent(owner, change.component);
      const name = `${this.componentId(component)}`;
      if (change.powered !== undefined) add(`${name}.powered`, change.powered, this.isPowered(component), 0);
      const unit = change.parameter === undefined || !this.slotOf(component) ? undefined : unitParameter(attr(component, "componentID"), change.parameter);
      if (unit && change.value !== undefined) {
        const raw = this.rawValue(component, unit.index);
        const span = Math.abs(unit.toUnit(1, this) - unit.toUnit(0, this));
        add(`${name}.${unit.name}`, change.value, raw === null ? null : inUnit(unit, raw, this), span * 1e-6 + float32(change.value));
      } else if (change.parameter !== undefined && change.value !== undefined) {
        add(`${name}.${change.parameter}`, change.value, this.parameterValue(component, change.parameter), float32(change.value));
        if (child(component, "presetChunkData") && !this.chunk(component)) out[out.length - 1]!.unreadable = true;
      }
    }
    return out;
  }

  private tracks(): Element[] {
    const list = child(this.session, "tracks");
    return list ? Array.from(list.childNodes).filter((n): n is Element => n.nodeType === 1) : [];
  }

  private trackName(track: Element): string {
    const parameters = child(track, "trackParameters");
    return (parameters && child(parameters, "name")?.textContent) ?? "";
  }

  /** Where the mixer parts live: tracks keep them one level down, clips directly. */
  private mixer(owner: Element): Element {
    if (owner.nodeName === "audioClip") return owner;
    return child(owner, "trackAudioParameters") ?? fail("NO_AUDIO", `The track "${this.trackName(owner)}" has no audio settings.`);
  }

  /** The mixer parts, then the effects in the rack's slots. A clip's rack is its first child, a track's follows its audio settings. */
  private components(owner: Element): Element[] {
    const mixer = owner.nodeName === "audioClip" ? owner : child(owner, "trackAudioParameters");
    const rack = child(owner, "effectsRack");
    return [
      ...(mixer ? children(mixer, "component") : []),
      ...(rack ? children(rack, "slot").flatMap((slot) => children(slot, "component")) : []),
    ];
  }

  private slotOf(component: Element): Element | null {
    const parent = component.parentNode as Element | null;
    return parent?.nodeName === "slot" ? parent : null;
  }

  /** A rack effect is switched on and off on its slot; a mixer part on itself. */
  private powerElement(component: Element): Element {
    return this.slotOf(component) ?? component;
  }

  private isPowered(component: Element): boolean {
    return attr(this.powerElement(component), "powered") !== "false";
  }

  /** Rack effects carry no id in the file; their slot names them, as "slot0" for the first. */
  private componentId(component: Element): string {
    const slot = this.slotOf(component);
    return attr(component, "id") || (slot ? `slot${attr(slot, "slotIndex")}` : "");
  }

  private info(component: Element): ComponentInfo {
    const base = {
      id: this.componentId(component),
      type: attr(component, "componentID"),
      name: attr(component, "name"),
      powered: this.isPowered(component),
    };
    if (child(component, "presetChunkData")) {
      const chunk = this.chunk(component);
      if (!chunk) return { ...base, parameters: [], note: OPAQUE };
      return { ...base, parameters: chunk.parameters.map((p) => ({ index: p.field, name: p.name, value: chunk.get(p), unit: p.unit })), note: PARTIAL };
    }
    const units = this.slotOf(component) ? unitEffect(base.type) : undefined;
    const settings = units?.parameters.flatMap((p) => {
      const raw = this.rawValue(component, p.index);
      return raw === null ? [] : [{ name: p.name, value: inUnit(p, raw, this), unit: p.unit, proof: p.proof }];
    });
    return {
      ...base,
      ...(settings ? { settings } : {}),
      parameters: children(component, "parameter").map((p) => ({
        index: Number(attr(p, "index")),
        name: attr(p, "name"),
        value: Number(attr(p, "parameterValue")),
      })),
    };
  }

  private chunk(component: Element): PresetChunk | null {
    const data = child(component, "presetChunkData");
    return data ? PresetChunk.read(attr(component, "componentID"), data.textContent ?? "") : null;
  }

  private levels(owner: Element) {
    const read = (type: string) => {
      const part = this.components(owner).find((c) => attr(c, "componentID") === `Audition.${type}`);
      const p = part && children(part, "parameter").find((x) => attr(x, "index") === "0");
      return p ? Number(attr(p, "parameterValue")) : undefined;
    };
    return { volumeDb: toDb(read("Fader") ?? 1), pan: read("StereoPanner") ?? 0 };
  }

  private owner(change: SessionChange): Element {
    const pick = (matches: Element[], what: string): Element => {
      if (matches.length === 1) return matches[0]!;
      return fail(matches.length ? "AMBIGUOUS" : "NOT_FOUND", `${matches.length || "No"} ${what} in the saved session.`, "Use the id from audition_session_read; clip ids repeat on every track, so name the track too.");
    };
    // An id wins over a name, so a track called "2" cannot hide the track with that id.
    const byIdOrName = (all: Element[], key: string, name: (el: Element) => string) => {
      const ids = all.filter((el) => attr(el, "id") === key);
      return ids.length ? ids : all.filter((el) => name(el) === key);
    };
    let scope = this.tracks();
    if (change.track !== undefined) {
      const key = change.track;
      const matches = key === "mix" ? scope.filter((t) => t.nodeName === "masterTrack") : byIdOrName(scope, key, (t) => this.trackName(t));
      scope = [pick(matches, `tracks match "${key}"`)];
    }
    if (change.clip === undefined) return change.track === undefined ? fail("BAD_CHANGE", "Name a track or a clip.") : scope[0]!;
    const clips = scope.flatMap((t) => children(t, "audioClip"));
    return pick(byIdOrName(clips, change.clip, (c) => attr(c, "name")), `clips match "${change.clip}"`);
  }

  private findComponent(owner: Element, key: string): Element {
    const all = this.components(owner);
    const wanted = key.toLowerCase();
    const keys = [(c: Element) => this.componentId(c), (c: Element) => attr(c, "name"), (c: Element) => attr(c, "componentID")];
    const matches = keys.map((key) => all.filter((c) => key(c).toLowerCase() === wanted)).find((m) => m.length);
    if (matches?.length === 1) return matches[0]!;
    return fail(matches ? "AMBIGUOUS" : "NOT_FOUND", `${matches?.length ?? "No"} effects match "${key}".`, `Available: ${all.map((c) => this.componentId(c)).join(", ")}`);
  }

  /** Checks a parameter change and returns the write, so nothing is written until every part of the change is valid. */
  private parameterTarget(component: Element, name: string, value: number): () => void {
    const label = attr(component, "name") || this.componentId(component);
    if (!Number.isFinite(value)) fail("BAD_VALUE", `The value for "${name}" is not a finite number.`);
    if (child(component, "presetChunkData")) {
      const chunk = this.chunk(component);
      if (!chunk) return fail("NOT_EDITABLE", `"${label}" keeps its settings in a binary block this server cannot set.`, "Set it in Audition, or save a favorite.");
      const wanted = name.toLowerCase();
      const p = chunk.parameters.find((x) => x.name.toLowerCase() === wanted || String(x.field) === name);
      if (!p) return fail("NOT_EDITABLE", `"${name}" is not a setting this server can change on "${label}".`, `Settable: ${chunk.parameters.map((x) => `${x.name} (${x.field})`).join(", ")}`);
      const why = outOfBounds(p, value);
      if (why) fail("BAD_VALUE", `${value} does not fit ${p.name} on "${label}": ${why}.`);
      return () => {
        chunk.set(p, value);
        const data = child(component, "presetChunkData")!;
        while (data.firstChild) data.removeChild(data.firstChild);
        data.appendChild(this.doc.createCDATASection(chunk.toBase64()));
      };
    }
    const type = attr(component, "componentID");
    const unit = this.slotOf(component) ? unitParameter(type, name) : undefined;
    if (unit) return this.unitTarget(component, label, unit, value);
    if (!this.slotOf(component) && type !== "Audition.EQ") {
      fail("BAD_CHANGE", `"${label}" is a mixer part.`, "Use volumeDb and pan, or audition_update_track for mute and solo.");
    }
    const target = this.parameter(component, name);
    const index = attr(target, "index");
    if (WHOLE_NUMBERS.has(`${type}:${index}`)) {
      if (!Number.isInteger(value) || value < 0) fail("BAD_VALUE", `"${name}" on "${label}" is a choice: a whole number from 0.`);
    } else if (value < 0 || value > 1) {
      fail("BAD_VALUE", `${value} is outside 0..1, the scale "${name}" on "${label}" is stored in.`, "Audition would replace it with the default. Values are fractions of the parameter's range, as audition_session_read shows them.");
    }
    return () => target.setAttribute("parameterValue", format(value));
  }

  /** A setting in its unit: checked against the span measured, then stored as the fraction Audition keeps. */
  private unitTarget(component: Element, label: string, p: UnitParameter, value: number): () => void {
    const requires = unitEffect(attr(component, "componentID"))?.requires;
    const condition = requires && this.rawValue(component, requires.index);
    if (requires?.for.includes(p.name) && condition !== requires.value) {
      fail("NOT_PROVEN", `${p.name} on "${label}" was measured with parameter ${requires.index} at ${requires.value}; here it is ${condition}.`);
    }
    const why = unitProblem(p, value, this);
    if (why) fail("BAD_VALUE", `${value} ${p.unit} does not fit ${p.name} on "${label}": ${why}.`);
    const target = this.parameter(component, String(p.index));
    return () => target.setAttribute("parameterValue", format(p.toFraction(value, this)));
  }

  private rawValue(component: Element, index: number): number | null {
    const p = children(component, "parameter").find((x) => attr(x, "index") === String(index));
    return p ? Number(attr(p, "parameterValue")) : null;
  }

  private parameter(component: Element, name: string): Element {
    const wanted = name.toLowerCase();
    const all = children(component, "parameter");
    const matches = all.filter((p) => attr(p, "index") === name || attr(p, "name").toLowerCase() === wanted);
    const byIndex = matches.filter((p) => attr(p, "index") === name);
    const found = byIndex.length === 1 ? byIndex : matches;
    if (found.length !== 1) {
      fail("NOT_FOUND", `The effect has ${found.length || "no"} parameters matching "${name}".`, `Available: ${all.map((p) => `${attr(p, "index")} ${attr(p, "name")}`.trim()).join(", ")}`);
    }
    const target = found[0]!;
    if (children(target, "parameterKeyframe").length || children(target, "parameterKeyframes").length) {
      fail("AUTOMATED", `"${name}" is automated in this session.`, "Its keyframes would override a fixed value. Remove them in Audition first.");
    }
    return target;
  }

  private parameterValue(component: Element, name: string): number | null {
    if (child(component, "presetChunkData")) {
      const chunk = this.chunk(component);
      const p = chunk?.parameters.find((x) => x.name.toLowerCase() === name.toLowerCase() || String(x.field) === name);
      return chunk && p ? chunk.get(p) : null;
    }
    const wanted = name.toLowerCase();
    const p = children(component, "parameter").find((x) => attr(x, "index") === name) ?? children(component, "parameter").find((x) => attr(x, "name").toLowerCase() === wanted);
    return p ? Number(attr(p, "parameterValue")) : null;
  }

  private write(component: Element, name: string, value: number): void {
    this.parameter(component, name).setAttribute("parameterValue", format(value));
  }

  /** The volume section, or a new one written the way Audition writes it. */
  private fader(owner: Element): Element {
    const found = this.components(owner).find((c) => attr(c, "componentID") === "Audition.Fader");
    if (found) return found;
    const clip = owner.nodeName === "audioClip";
    const component = this.create("component", { componentID: "Audition.Fader", id: clip ? "clipGain" : "trackFader", name: "volume", powered: "true" });
    for (const [index, name, value] of [["0", "volume", "1"], ["1", "static gain", "1"]] as const) {
      component.appendChild(this.create("parameter", { index, name, parameterValue: value }));
    }
    const mixer = this.mixer(owner);
    const after = clip ? (children(owner, "component")[0] ?? child(owner, "fadeIn") ?? child(owner, "fadeOut")) : undefined;
    mixer.insertBefore(component, after ?? null);
    return component;
  }

  /** Only a stereo track carries a panner; a 5.1 track routes through Audition.Output and a clip has none. */
  private panner(owner: Element): Element {
    const found = this.components(owner).find((c) => attr(c, "componentID") === "Audition.StereoPanner");
    if (found) return found;
    const what = owner.nodeName === "audioClip" ? `Clip ${attr(owner, "id")}` : `Track "${this.trackName(owner)}"`;
    return fail("NOT_SUPPORTED", `${what} has no stereo panner in the session, so pan cannot be set.`, "Pan applies to stereo tracks.");
  }

  /** Audition writes both fades on every clip; only their length is changed, so its curve is kept. */
  private checkFade(owner: Element, tag: "fadeIn" | "fadeOut", seconds: number): void {
    if (owner.nodeName !== "audioClip") fail("BAD_CHANGE", "Fades belong to clips.");
    const length = Number(attr(owner, "endPoint")) - Number(attr(owner, "startPoint"));
    if (Math.round(seconds * this.sampleRate) > length) fail("BAD_CHANGE", "The fade is longer than the clip.");
    if (!child(owner, tag)) fail("NOT_SUPPORTED", `Clip ${attr(owner, "id")} has no ${tag} in the session.`, "Save the session in Audition first: it writes both fades on every clip.");
  }

  private setFade(owner: Element, tag: "fadeIn" | "fadeOut", seconds: number): void {
    const length = Number(attr(owner, "endPoint")) - Number(attr(owner, "startPoint"));
    const samples = Math.round(seconds * this.sampleRate);
    const fade = child(owner, tag)!;
    fade.setAttribute("startPoint", String(tag === "fadeIn" ? 0 : length - samples));
    fade.setAttribute("endPoint", String(tag === "fadeIn" ? samples : length));
  }

  private create(tag: string, attributes: Record<string, string>): Element {
    const el = this.doc.createElement(tag);
    for (const [name, value] of Object.entries(attributes)) el.setAttribute(name, value);
    return el;
  }
}
