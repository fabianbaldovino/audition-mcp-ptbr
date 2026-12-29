import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const roaming = process.env.APPDATA ?? join(homedir(), "AppData", "Roaming");
// Files Audition must read or write. A packaged host app (MSIX) redirects writes under AppData to a private
// folder that Audition cannot see; the temp folder is not redirected.
const shared = join(tmpdir(), "audition-mcp");

export const config = {
  requests: join(shared, "requests"),
  temporary: join(shared, "temporary"),
  engine: fileURLToPath(new URL("./engine.jsx", import.meta.url)),
  ffmpeg: process.env.AUDITION_MCP_FFMPEG ?? "ffmpeg",
  /** Audition's own settings folder, where the favorites are. */
  settings: (version: string) => join(roaming, "Adobe", "Audition", version.split(".").slice(0, 2).join(".")),
};
