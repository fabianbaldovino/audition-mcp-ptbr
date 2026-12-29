import { describe, expect, it } from "vitest";
import { SessionFile } from "../src/session/session-file.js";

// Shaped like what Audition 27 writes: fades on every clip, a clip's rack as its first child, a 5.1 track
// with Audition.Output where a stereo track has its panner.
const FADES = (end: number) => `<fadeIn crossFadeLinkType="linkedAsymmetric" endPoint="0" shape="19" startPoint="0" type="log"/><fadeOut crossFadeLinkType="linkedAsymmetric" endPoint="${end}" shape="19" startPoint="${end}" type="log"/>`;
const RACK = (component: string, powered = "true") =>
  `<effectsRack preFader="true"><component componentID="Audition.ComponentGroup" id="rackMix" powered="true"><parameter index="0" parameterValue="0"/></component>` +
  `<component id="rackInput" powered="true"><parameter index="0" parameterValue="1"/></component>` +
  `<slot powered="${powered}" slotIndex="0">${component}</slot></effectsRack>`;
const EQ = `<component componentID="8edcd326-33de-4a4d-985b-f1bf48ed1427" name="Equalizador paramétrico"><parameter index="24" name="Gain" parameterValue="0.666"/><parameter index="26" name="Ordem" parameterValue="0"/></component>`;
const CHORUS = `<component componentID="31d33f85-3288-489e-8390-d03c60d9ce6c" name="Coro"><parameter index="9" name="Vozes" parameterValue="2"/></component>`;

const XML = `<?xml version="1.0" encoding="UTF-8" standalone="no" ?>
<!DOCTYPE sesx>
<sesx version="1.9"><session sampleRate="48000"><name>s</name><tracks>
<audioTrack id="10001" index="1"><trackParameters><name>Voz &amp; cia</name></trackParameters><trackAudioParameters>
<component componentID="Audition.Fader" id="trackFader" name="volume" powered="true"><parameter index="0" name="volume" parameterValue="1"/></component>
<component componentID="Audition.EQ" id="trackEQ" name="EQ" powered="true"><parameter index="24" name="Gain" parameterValue="0.5"/></component>
<component componentID="Audition.StereoPanner" id="trackPan" name="StereoPanner" powered="true"><parameter index="0" name="Deslocar" parameterValue="0"/></component>
</trackAudioParameters>
${RACK(EQ)}
<audioClip id="0" name="fala" startPoint="48000" endPoint="144000">${RACK(CHORUS)}<component componentID="Audition.Fader" id="clipGain" name="volume" powered="true"><parameter index="0" name="volume" parameterValue="1"/></component><custom keep="yes"/>${FADES(96000)}</audioClip>
<audioClip id="1" name="fala" startPoint="144000" endPoint="192000">${FADES(48000)}</audioClip></audioTrack>
<audioTrack id="10002" index="2"><trackParameters><name>Surround</name></trackParameters><trackAudioParameters>
<component componentID="Audition.Output" id="trackPan" name="Output" powered="true"><parameter index="0" parameterValue="0"/></component>
</trackAudioParameters><audioClip id="0" name="amb" startPoint="0" endPoint="48000">${FADES(48000)}</audioClip></audioTrack>
<masterTrack id="10000" index="3"><trackParameters><name>Mix</name></trackParameters><trackAudioParameters/></masterTrack>
</tracks></session></sesx>`;

const track = (f: SessionFile, i = 0) => f.describe().tracks[i]!;
const error = (run: () => void) => { try { run(); } catch (e) { return (e as { code: string }).code; } return "no error"; };

describe("SessionFile", () => {
  it("sets levels and fades, keeping Audition's fade curve", () => {
    const f = SessionFile.parse(XML);
    f.apply({ track: "Voz & cia", volumeDb: -6, pan: -25 });
    f.apply({ track: "mix", volumeDb: -1 });
    f.apply({ track: "10001", clip: "0", volumeDb: 3, fadeIn: 0.5, fadeOut: 0.25 });
    const again = SessionFile.parse(f.toString());
    expect(track(again)).toMatchObject({ volumeDb: -6, pan: -25 });
    expect(track(again, 2).volumeDb).toBe(-1);
    expect(track(again).clips[0]).toMatchObject({ start: 1, end: 3, volumeDb: 3 });
    expect(f.toString()).toMatch(/<fadeIn [^>]*endPoint="24000" shape="19" startPoint="0"/);
    expect(f.toString()).toMatch(/<fadeOut [^>]*endPoint="96000" shape="19" startPoint="84000"/);
  });

  it("switches a rack effect on its slot and a mixer part on itself", () => {
    const f = SessionFile.parse(XML);
    f.apply({ track: "10001", component: "slot0", powered: false });
    f.apply({ track: "10001", component: "trackEQ", powered: false });
    expect(f.toString()).toContain('<slot powered="false" slotIndex="0"><component componentID="8edcd326-33de-4a4d-985b-f1bf48ed1427" name="Equalizador paramétrico">');
    expect(f.toString()).toMatch(/id="trackEQ" name="EQ" powered="false"/);
    const fx = track(SessionFile.parse(f.toString())).effects;
    expect(fx.find((e) => e.id === "slot0")!.powered).toBe(false);
    expect(fx.find((e) => e.id === "trackEQ")!.powered).toBe(false);
    // Audition's own way of saying the effect is off, read as such.
    expect(track(SessionFile.parse(XML.replace(RACK(EQ), RACK(EQ, "false")))).effects.find((e) => e.id === "slot0")!.powered).toBe(false);
  });

  it("lists a clip's mixer parts and the effects in its rack, not the rack's own parts", () => {
    const clip = track(SessionFile.parse(XML)).clips[0]!;
    expect(clip.effects.map((e) => e.id)).toEqual(["clipGain", "slot0"]);
    expect(track(SessionFile.parse(XML)).effects.map((e) => e.id)).toEqual(["trackFader", "trackEQ", "trackPan", "slot0"]);
  });

  it("changes effect parameters and keeps everything it does not know", () => {
    const f = SessionFile.parse(XML);
    f.apply({ track: "10001", component: "eq", parameter: "gain", value: 0.75 });
    f.apply({ track: "10001", component: "slot0", parameter: "24", value: 0.25 });
    f.apply({ track: "10001", clip: "0", component: "slot0", parameter: "9", value: 3 });
    const t = track(SessionFile.parse(f.toString()));
    expect(t.effects.find((e) => e.id === "trackEQ")).toMatchObject({ parameters: [{ value: 0.75 }] });
    expect(t.effects.find((e) => e.id === "slot0")).toMatchObject({ name: "Equalizador paramétrico", parameters: [{ index: 24, value: 0.25 }, { index: 26 }] });
    expect(t.clips[0]!.effects.find((e) => e.id === "slot0")).toMatchObject({ parameters: [{ index: 9, value: 3 }] });
    expect(f.toString()).toContain('<custom keep="yes"/>');
    expect(f.toString()).toContain("<!DOCTYPE sesx>");
  });

  it("refuses what Audition would not keep, before changing anything", () => {
    const f = SessionFile.parse(XML);
    // Audition replaces a normalized value outside 0..1 with the default, and resets the effect's other values.
    expect(error(() => f.apply({ track: "10001", component: "slot0", parameter: "24", value: 120 }))).toBe("BAD_VALUE");
    expect(error(() => f.apply({ track: "10001", component: "slot0", parameter: "26", value: 2 }))).toBe("BAD_VALUE");
    expect(error(() => f.apply({ track: "10001", component: "slot0", parameter: "24", value: Number.NaN }))).toBe("BAD_VALUE");
    // A choice stored as a whole number takes whole numbers.
    expect(error(() => f.apply({ track: "10001", clip: "0", component: "slot0", parameter: "9", value: 2.5 }))).toBe("BAD_VALUE");
    // No panner on a 5.1 track or on a clip: nothing is added in its place.
    expect(error(() => f.apply({ track: "Surround", pan: 50 }))).toBe("NOT_SUPPORTED");
    expect(error(() => f.apply({ track: "10001", clip: "1", pan: 50 }))).toBe("NOT_SUPPORTED");
    expect(error(() => f.apply({ track: "10001", component: "slot0", parameter: "99", value: 0.5 }))).toBe("NOT_FOUND");
    expect(error(() => f.apply({ track: "10001", component: "trackFader", parameter: "0", value: 0.5 }))).toBe("BAD_CHANGE");
    // A change that fails in one part writes none of it.
    expect(error(() => f.apply({ track: "10001", volumeDb: -10, component: "slot0", parameter: "24", value: 2 }))).toBe("BAD_VALUE");
    expect(f.toString()).toBe(SessionFile.parse(XML).toString());
  });

  it("checks what a saved file holds against what was asked", () => {
    const asked = { track: "10001", volumeDb: -6, pan: 30, component: "slot0", parameter: "24", value: 0.75, powered: false };
    const f = SessionFile.parse(XML);
    f.apply(asked);
    expect(SessionFile.parse(f.toString()).check(asked).every((c) => c.ok)).toBe(true);
    // What Audition does with 120: the default comes back.
    const wrong = SessionFile.parse(XML).check({ track: "10001", component: "slot0", parameter: "24", value: 0.75 });
    expect(wrong).toEqual([{ target: "track 10001", field: "slot0.24", expected: 0.75, found: 0.666, tolerance: expect.any(Number), ok: false }]);
    const fade = SessionFile.parse(XML).check({ track: "10001", clip: "0", fadeIn: 0.5 });
    expect(fade[0]).toMatchObject({ target: "clip 0 on track 10001", field: "fadeIn", found: 0, ok: false });
  });

  it("sets the proven settings of an effect that keeps them in a binary block, and nothing else", () => {
    // The block a Single-band Compressor writes: version 1, " nafetS", 6, then six 32-bit floats.
    const block = (version: number, floats: number[]) => {
      const b = Buffer.alloc(12 + 4 * floats.length);
      b[0] = version; b.write(" nafetS", 1, "latin1"); b.writeUInt32LE(floats.length, 8);
      floats.forEach((v, i) => b.writeFloatLE(v, 12 + 4 * i));
      return b.toString("base64");
    };
    const slot = (i: number, id: string, data: string) =>
      `<slot slotIndex="${i}"><component componentID="${id}" name="fx${i}"><presetChunkData><![CDATA[${data}]]></presetChunkData></component></slot>`;
    const SBC = "2da3e2bc-5005-481c-bbeb-7689d3169edf";
    const xml = XML.replace(`<slot powered="true" slotIndex="0">${EQ}</slot>`, slot(0, SBC, block(1, [0, 0, 1, 10, 100, 0])) + slot(1, SBC, block(9, [0, 0, 1, 10, 100, 0])) + slot(2, "094e8ed0-1fcc-4bec-ac4a-b358c4ce1f27", block(7, [1])));
    const f = SessionFile.parse(xml);
    f.apply({ track: "10001", component: "slot0", parameter: "Threshold", value: -40 });
    f.apply({ track: "10001", component: "slot0", parameter: "2", value: 4 });
    const fx = SessionFile.parse(f.toString()).describe().tracks[0]!.effects.filter((e) => e.id.startsWith("slot"));
    expect(fx[0]).toMatchObject({ parameters: [{ name: "Output Gain", value: 0 }, { name: "Threshold", value: -40, unit: "dB" }, { name: "Ratio", value: 4 }, { name: "Attack", value: 10, unit: "ms" }, { name: "Release", value: 100, unit: "ms" }] });
    expect(Buffer.from(/CDATA\[([^\]]+)/.exec(f.toString())![1]!, "base64").readFloatLE(12 + 4 * 5)).toBe(0);
    expect(error(() => f.apply({ track: "10001", component: "slot0", parameter: "Ratio", value: 0.5 }))).toBe("BAD_VALUE");
    // Another version of the block, or an effect never proven, cannot be read or set; it can be switched off.
    for (const id of ["slot1", "slot2"]) {
      expect(fx.find((e) => e.id === id)).toMatchObject({ parameters: [], note: expect.stringContaining("cannot read or set") });
      expect(error(() => f.apply({ track: "10001", component: id, parameter: "0", value: 1 }))).toBe("NOT_EDITABLE");
    }
    f.apply({ track: "10001", component: "slot2", powered: false });
    expect(f.toString()).toContain('<slot slotIndex="2" powered="false">');
    // Attack and release, in ms, measured on a level step.
    f.apply({ track: "10001", component: "slot0", parameter: "Attack", value: 30 });
    expect(SessionFile.parse(f.toString()).describe().tracks[0]!.effects.find((e) => e.id === "slot0")!.parameters[3]).toMatchObject({ name: "Attack", value: 30 });
    expect(error(() => f.apply({ track: "10001", component: "slot0", parameter: "Release", value: -1 }))).toBe("BAD_VALUE");
    expect(error(() => f.apply({ track: "10001", component: "slot0", parameter: "5", value: 1 }))).toBe("NOT_EDITABLE");
  });

  it("sets measured parameters in their units, by stable English names, within the span measured", () => {
    const f = SessionFile.parse(XML);
    f.apply({ track: "mix", insert: "ParametricEQ" });
    f.apply({ track: "mix", component: "slot0", parameter: "Output Gain", value: 12 });
    f.apply({ track: "mix", component: "slot0", parameter: "band 3 frequency", value: 1000 });
    f.apply({ track: "mix", component: "slot0", parameter: "Band 3 Q", value: 2 });
    f.apply({ track: "mix", component: "slot0", parameter: "Band 3 Gain", value: -6 });
    f.apply({ track: "mix", component: "slot0", parameter: "High Pass Slope", value: 12 });
    const saved = SessionFile.parse(f.toString());
    const eq = saved.describe().tracks[2]!.effects[0]!;
    const raw = (i: number) => eq.parameters.find((p) => p.index === i)!.value;
    // The fractions the measurements give: (12 + 96) / 144, (1000 - 20) / 23980 at 48 kHz, 2 / 2500, (-6 + 48) / 96.
    expect(raw(24)).toBeCloseTo(0.75, 12);
    expect(raw(12)).toBeCloseTo(980 / 23980, 12);
    expect(raw(13)).toBeCloseTo(0.0008, 12);
    expect(raw(14)).toBeCloseTo(0.4375, 12);
    expect(raw(39)).toBeCloseTo(0.2, 12);
    expect(eq.settings).toEqual(expect.arrayContaining([
      { name: "Output Gain", value: 12, unit: "dB", proof: "audio" }, { name: "Band 3 Frequency", value: 1000, unit: "Hz", proof: "audio" },
      { name: "Band 3 Q", value: 2, unit: "Q", proof: "audio" }, { name: "Band 3 Gain", value: -6, unit: "dB", proof: "audio" }, { name: "Low Pass Frequency", value: 20000, unit: "Hz", proof: "audio" },
    ]));
    expect(saved.check({ track: "mix", component: "slot0", parameter: "Band 3 Frequency", value: 1000 })[0]).toMatchObject({ field: "slot0.Band 3 Frequency", found: 1000, ok: true });
    // Outside what was measured, or a value never measured.
    expect(error(() => f.apply({ track: "mix", component: "slot0", parameter: "Band 3 Gain", value: 30 }))).toBe("BAD_VALUE");
    expect(error(() => f.apply({ track: "mix", component: "slot0", parameter: "High Pass Slope", value: 18 }))).toBe("BAD_VALUE");
    expect(error(() => f.apply({ track: "mix", component: "slot0", parameter: "Band 3 Frequency", value: 30000 }))).toBe("BAD_VALUE");
    // Q was measured in Constant Q mode only.
    f.apply({ track: "mix", component: "slot0", parameter: "25", value: 0 });
    expect(error(() => f.apply({ track: "mix", component: "slot0", parameter: "Band 3 Q", value: 2 }))).toBe("NOT_PROVEN");
  });

  it("reads and sets Dynamics, whose block packs a switch byte before each section", () => {
    const f = SessionFile.parse(XML);
    f.apply({ track: "mix", insert: "Dynamics" });
    f.apply({ track: "mix", component: "slot0", parameter: "Compressor On", value: 1 });
    f.apply({ track: "mix", component: "slot0", parameter: "Compressor Threshold", value: -30 });
    f.apply({ track: "mix", component: "slot0", parameter: "Limiter Release", value: 80 });
    const block = Buffer.from(/presetChunkData><!\[CDATA\[([^\]]+)/.exec(f.toString())![1]!, "base64");
    expect([block[21], block.readFloatLE(22), block.readFloatLE(56), block[4]]).toEqual([1, -30, 80, 0]);
    const dynamics = SessionFile.parse(f.toString()).describe().tracks[2]!.effects[0]!;
    expect(dynamics.parameters.slice(0, 3)).toMatchObject([{ name: "AutoGate On", value: 0 }, { name: "AutoGate Threshold", value: -20 }, { name: "AutoGate Attack", value: 1 }]);
    expect(error(() => f.apply({ track: "mix", component: "slot0", parameter: "Expander On", value: 0.5 }))).toBe("BAD_VALUE");
    expect(error(() => f.apply({ track: "mix", component: "slot0", parameter: "Compressor Ratio", value: 0.5 }))).toBe("BAD_VALUE");
  });

  it("labels settings read in the effect's window apart from those measured in audio", () => {
    const f = SessionFile.parse(XML);
    f.apply({ track: "mix", insert: "IntraClip" });
    f.apply({ track: "mix", component: "slot0", parameter: "Target Volume Level", value: -16 });
    const leveler = SessionFile.parse(f.toString()).describe().tracks[2]!.effects[0]!;
    expect(leveler.settings).toEqual([{ name: "Target Volume Level", value: -16, unit: "dB RMS", proof: "window" }]);
    expect(leveler.parameters[0]!.value).toBeCloseTo(0.4, 6);
    expect(error(() => f.apply({ track: "mix", component: "slot0", parameter: "Target Volume Level", value: -25 }))).toBe("BAD_VALUE");
  });

  it("inserts effects in order, writing the rack where Audition does, and removes them", () => {
    const f = SessionFile.parse(XML);
    // Track 10001 already has the EQ in slot 0: a limiter in front moves it to slot 1.
    const applied = [f.apply({ track: "10001", insert: "HardLimit", position: 0 }), f.apply({ track: "10001", insert: "DeEsser" })];
    expect(applied).toMatchObject([{ position: 0 }, { position: 2 }]);
    // The mix has no rack: one is written after its audio settings, with the parts Audition puts in every rack.
    f.apply({ track: "mix", insert: "ParametricEQ" });
    f.apply({ track: "10002", clip: "0", insert: "DeNoise" });
    const saved = SessionFile.parse(f.toString());
    const slots = (fx: { id: string; type: string }[]) => fx.filter((e) => e.id.startsWith("slot")).map((e) => `${e.id} ${e.type.slice(0, 8)}`);
    expect(slots(saved.describe().tracks[0]!.effects)).toEqual(["slot0 e0b23f05", "slot1 8edcd326", "slot2 ffbe710f"]);
    expect(slots(saved.describe().tracks[2]!.effects)).toEqual(["slot0 8edcd326"]);
    expect(f.toString()).toMatch(/<trackAudioParameters\/><effectsRack preFader="true"><component componentID="Audition.ComponentGroup" id="rackMix"/);
    expect(f.toString()).toMatch(/<audioClip id="0" name="amb" startPoint="0" endPoint="48000"><effectsRack/);
    expect(saved.describe().tracks[1]!.clips[0]!.effects[0]).toMatchObject({ id: "slot0", parameters: [{ name: "Amount", value: 0.4 }] });
    expect(f.verify(saved, applied)).toEqual([expect.objectContaining({ field: "rack", expected: "0:HardLimit 1:ParametricEQ 2:DeEsser", ok: true })]);
    // Removed: the slot is empty and the others keep their places.
    expect(f.apply({ track: "10001", component: "slot1", remove: true })).toMatchObject({ position: 1 });
    expect(slots(SessionFile.parse(f.toString()).describe().tracks[0]!.effects)).toEqual(["slot0 e0b23f05", "slot2 ffbe710f"]);
    expect(f.verify(SessionFile.parse(f.toString()), applied)[0]).toMatchObject({ found: "0:HardLimit 2:DeEsser", ok: true });
  });

  it("refuses rack edits Audition cannot hold", () => {
    const f = SessionFile.parse(XML);
    expect(error(() => f.apply({ track: "10001", insert: "Reverb" as never }))).toBe("NOT_SUPPORTED");
    expect(error(() => f.apply({ track: "10001", insert: "ParametricEQ", volumeDb: -3 }))).toBe("BAD_CHANGE");
    expect(error(() => f.apply({ track: "10001", insert: "ParametricEQ", position: 16 }))).toBe("BAD_VALUE");
    expect(error(() => f.apply({ track: "10001", component: "trackFader", remove: true }))).toBe("BAD_CHANGE");
    expect(error(() => f.apply({ track: "10001", position: 2 }))).toBe("BAD_CHANGE");
    for (let i = 0; i < 15; i++) f.apply({ track: "10001", insert: "DeNoise" });
    expect(error(() => f.apply({ track: "10001", insert: "DeNoise", position: 3 }))).toBe("RACK_FULL");
  });

  it("routes stereo and mono tracks to stereo buses and the mix, refusing loops and unproven layouts", () => {
    const track = (tag: string, id: string, name: string, out: string, layout = "stereo") =>
      `<${tag} id="${id}"><trackParameters><name>${name}</name></trackParameters><trackAudioParameters audioChannelType="${layout}"><trackOutput outputID="${out}" type="${tag === "masterTrack" ? "hardwareOutput" : "trackID"}"/></trackAudioParameters></${tag}>`;
    const xml = `<sesx><session sampleRate="48000"><tracks>${track("audioTrack", "10001", "Voz", "10000")}${track("busTrack", "10002", "Bus A", "10000")}${track("busTrack", "10003", "Bus B", "10002")}${track("busTrack", "10004", "Mono", "10000", "mono")}${track("audioTrack", "10005", "Fala", "10000", "mono")}${track("audioTrack", "10006", "Surround", "10000", "5.1")}${track("masterTrack", "10000", "Mix", "1")}</tracks></session></sesx>`;
    const f = SessionFile.parse(xml);
    f.apply({ track: "Voz", output: "Bus B" });
    expect(f.toString()).toContain('<trackOutput outputID="10003" type="trackID"/>');
    expect(SessionFile.parse(f.toString()).check({ track: "Voz", output: "Bus B" })[0]).toMatchObject({ field: "output", expected: "10003", found: "10003", ok: true });
    // Bus B already feeds Bus A: Bus A into Bus B would be a loop.
    expect(error(() => f.apply({ track: "Bus A", output: "10003" }))).toBe("LOOP");
    expect(error(() => f.apply({ track: "Bus A", output: "Bus A" }))).toBe("LOOP");
    expect(error(() => f.apply({ track: "Voz", output: "Mono" }))).toBe("NOT_SUPPORTED");
    // A mono track into a stereo bus, as Audition writes it into the mix: measured. Into mono, or from 5.1: not.
    f.apply({ track: "Fala", output: "Bus A" });
    expect(f.toString()).toContain('<trackAudioParameters audioChannelType="mono"><trackOutput outputID="10002" type="trackID"/>');
    expect(error(() => f.apply({ track: "Fala", output: "Mono" }))).toBe("NOT_SUPPORTED");
    expect(error(() => f.apply({ track: "Surround", output: "Bus A" }))).toBe("NOT_SUPPORTED");
    expect(error(() => f.apply({ track: "Voz", output: "Voz" }))).toBe("NOT_FOUND");
    expect(error(() => f.apply({ track: "mix", output: "Bus A" }))).toBe("BAD_CHANGE");
    f.apply({ track: "Voz", output: "mix" });
    expect(f.toString()).toContain('<trackOutput outputID="10000" type="trackID"/></trackAudioParameters></audioTrack>');
  });

  it("refuses ambiguous, unknown and impossible changes", () => {
    const f = SessionFile.parse(XML);
    expect(error(() => f.apply({ clip: "0", volumeDb: 1 }))).toBe("AMBIGUOUS");
    expect(error(() => f.apply({ clip: "fala", volumeDb: 1 }))).toBe("AMBIGUOUS");
    expect(error(() => f.apply({ track: "x", volumeDb: 1 }))).toBe("NOT_FOUND");
    expect(error(() => f.apply({ track: "10001", clip: "0", fadeIn: 3 }))).toBe("BAD_CHANGE");
    expect(error(() => f.apply({ volumeDb: 1 }))).toBe("BAD_CHANGE");
    expect(error(() => SessionFile.parse("<other/>"))).toBe("BAD_SESSION");
    expect(error(() => SessionFile.parse("<sesx><session>"))).toBe("BAD_SESSION");
  });
});
