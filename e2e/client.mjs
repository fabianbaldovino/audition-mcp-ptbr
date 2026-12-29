// Starts the built server and calls its tools the way an assistant does.
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

export async function connect() {
  const client = new Client({ name: "e2e", version: "1" });
  const server = fileURLToPath(new URL("../dist/index.js", import.meta.url));
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [server], env: process.env }));
  const call = async (name, args = {}) => {
    const res = await client.callTool({ name: `audition_${name}`, arguments: args }, undefined, { timeout: 700_000 });
    const text = res.content[0].text;
    if (!res.isError) return JSON.parse(text);
    let e = {};
    try { e = JSON.parse(text); } catch { /* input validation errors are plain text */ }
    throw Object.assign(new Error(`${name}: ${e.error ?? "INVALID"} ${e.message ?? text} ${e.hint ?? ""}`), { code: e.error ?? "INVALID" });
  };
  return { call, client };
}

/** A 16-bit stereo WAV with the same sample on both channels; sample(i) is in -1..1. */
function wav(seconds, sample, rate = 48000) {
  const frames = seconds * rate;
  const b = Buffer.alloc(44 + frames * 4);
  b.write("RIFF", 0); b.writeUInt32LE(36 + frames * 4, 4); b.write("WAVEfmt ", 8); b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20); b.writeUInt16LE(2, 22); b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 4, 28);
  b.writeUInt16LE(4, 32); b.writeUInt16LE(16, 34); b.write("data", 36); b.writeUInt32LE(frames * 4, 40);
  for (let i = 0; i < frames; i++) {
    const v = Math.round(32767 * sample(i, rate));
    b.writeInt16LE(v, 44 + i * 4); b.writeInt16LE(v, 46 + i * 4);
  }
  return b;
}

/** A 32-bit float stereo sine at 997 Hz; its peak may exceed 1 (0 dBFS). */
export function floatSine(seconds, peak, rate = 48000) {
  const frames = seconds * rate;
  const b = Buffer.alloc(44 + frames * 8);
  b.write("RIFF", 0); b.writeUInt32LE(36 + frames * 8, 4); b.write("WAVEfmt ", 8); b.writeUInt32LE(16, 16);
  b.writeUInt16LE(3, 20); b.writeUInt16LE(2, 22); b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 8, 28);
  b.writeUInt16LE(8, 32); b.writeUInt16LE(32, 34); b.write("data", 36); b.writeUInt32LE(frames * 8, 40);
  for (let i = 0; i < frames; i++) {
    const v = peak * Math.sin((2 * Math.PI * 997 * i) / rate);
    b.writeFloatLE(v, 44 + i * 8); b.writeFloatLE(v, 48 + i * 8);
  }
  return b;
}

/** A stereo sine at -20 dBFS peak. At 997 Hz it measures -20 LUFS. */
export const sine = (seconds, rate = 48000, hz = 997) => wav(seconds, (i, r) => 0.1 * Math.sin((2 * Math.PI * hz * i) / r), rate);

/** White noise at -20 dBFS peak, the same every run. */
export function noise(seconds) {
  let x = 1;
  return wav(seconds, () => { x = (x * 48271) % 2147483647; return 0.1 * (2 * (x / 2147483647) - 1); });
}
