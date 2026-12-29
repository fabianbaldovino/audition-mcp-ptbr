// Adds every effect Audition allows on a track and records the settings it writes: the effect catalog.
import { copyFile, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "./client.mjs";

// Commands of the Effects menu that manage racks or analyze, instead of adding an effect.
const NOT_EFFECTS = /Rack|Delete|Edit|Power|Analysis|Capture|Clear|PluginManager|Generate|Envelope|Silence|Reverse|Invert|MatchVolume|Repair|Stretch|Normalize|Process$|AutoPhase|PitchCorrectManual/;

const out = new URL("./results/", import.meta.url);
await mkdir(out, { recursive: true });
const path = join(await mkdtemp(join(tmpdir(), "audition-mcp-effects-")), "effects.sesx");
const { call, client } = await connect();
const session = await call("create_session", { path });
const catalog = {}, skipped = {};

const commands = (await call("commands", { search: "Effects." })).map((c) => c.id).filter((id) => !NOT_EFFECTS.test(id));
for (const effect of commands) {
  const track = await call("add_track", { document: session.id, name: effect });
  try {
    await call("add_effect", { document: session.id, track: track.id, effect });
    await call("save", { document: session.id });
    const saved = (await call("session_read", { document: session.id })).tracks.find((t) => t.name === effect);
    catalog[effect] = saved.effects.filter((e) => !/Fader|Mute|Panner/.test(e.type));
    console.log(`${effect}: ${catalog[effect].map((e) => `${e.type} (${e.parameters.length})`).join(", ") || "nothing added"}`);
  } catch (e) {
    skipped[effect] = e.message;
    console.log(`${effect}: ${e.message}`);
    if (e.code === "TIMEOUT") break;
  }
}
await writeFile(new URL("effects.json", out), JSON.stringify({ catalog, skipped }, null, 1));
await copyFile(path, new URL("effects.sesx", out));
await call("invoke", { document: session.id, commands: ["View.HideAllRackEffectWindows"] }).catch(() => {});
await call("close", { document: session.id, discard: true });
await client.close();
