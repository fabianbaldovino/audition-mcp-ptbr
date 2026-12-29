// Joins the JSX modules into the single file Audition evaluates, inside one private scope.
import { mkdir, readFile, writeFile } from "node:fs/promises";

const MODULES = ["json", "runtime", "ops"];
const root = new URL("../", import.meta.url);
const parts = await Promise.all(MODULES.map((m) => readFile(new URL(`jsx/${m}.jsx`, root), "utf8")));
await mkdir(new URL("dist/", root), { recursive: true });
await writeFile(new URL("dist/engine.jsx", root), `(function () {\n${parts.join("\n")}\nAuRuntime.run();\n}());\n`, "utf8");
