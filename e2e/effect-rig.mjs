// One effect on one track over a known signal: set its parameters through the server, mix down, measure.
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

let count = 0;

/** With effect null the track starts with an empty rack. */
export async function rig(call, dir, effect, signal) {
  const name = effect ? effect.replace("Effects.", "") : "Plain";
  const file = join(dir, `${name}-${++count}`);
  await writeFile(`${file}.wav`, signal);
  const source = await call("open", { path: `${file}.wav` });
  let session = await call("create_session", { path: `${file}.sesx` });
  const track = await call("add_track", { document: session.id, name });
  await call("add_clip", { document: session.id, track: track.id, source: source.id });
  if (effect) await call("add_effect", { document: session.id, track: track.id, effect });
  await call("save", { document: session.id });
  const effectOf = async () => (await call("session_read", { document: session.id })).tracks.find((t) => t.name === name).effects.find((e) => e.id === "slot0");

  return {
    effect: effectOf,
    /** Level of the signal itself, without the effect. */
    dry: () => call("analyze", { document: source.id }),
    /** Writes the values with audition_session_edit, which reopens the session. */
    async set(values) {
      const changes = Object.entries(values).map(([parameter, value]) => ({ track: name, component: "slot0", parameter, value }));
      const r = await call("session_edit", { document: session.id, changes });
      session = r.document;
      return r;
    },
    /** Switches the effect on or off. */
    async power(on) {
      const r = await call("session_edit", { document: session.id, changes: [{ track: name, component: "slot0", powered: on }] });
      session = r.document;
      return r;
    },
    session: () => session,
    track: name,
    /** Sends changes for this track with audition_session_edit. */
    async edit(changes) {
      const r = await call("session_edit", { document: session.id, changes: changes.map((c) => ({ track: name, ...c })) });
      session = r.document;
      return r;
    },
    async read() { return (await call("session_read", { document: session.id })).tracks.find((t) => t.name === name); },
    path: `${file}.sesx`,
    /** Level of a mixdown of the whole session. */
    async measure() {
      const mix = await call("mixdown", { document: session.id });
      try { return await call("analyze", { document: mix.id }); } finally { await call("close", { document: mix.id, discard: true }); }
    },
    /** The effect as Audition itself writes it: the session is marked changed, saved by Audition, then read. */
    async resaved() {
      await call("script", { code: "for (var i = 0; i < app.documents.length; i++) if (app.documents[i].id === args.id) app.documents[i].dirty = true;", args: { id: session.id } });
      await call("save", { document: session.id });
      return effectOf();
    },
    /** Plays the session for some seconds with the mix at -120 dB, so nothing is heard, then has Audition save it. */
    async play(seconds) {
      let r = await call("session_edit", { document: session.id, changes: [{ track: "mix", volumeDb: -120 }] });
      session = r.document;
      await call("transport", { document: session.id, position: 0 });
      await call("transport", { document: session.id, action: "play" });
      await new Promise((done) => setTimeout(done, seconds * 1000));
      await call("transport", { document: session.id, action: "stop" });
      await call("save", { document: session.id });
      r = await call("session_edit", { document: session.id, changes: [{ track: "mix", volumeDb: 0 }] });
      session = r.document;
    },
    async close() {
      await call("close", { document: session.id, discard: true });
      await call("close", { document: source.id, discard: true });
    },
  };
}
