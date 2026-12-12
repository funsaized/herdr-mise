import { existsSync, readFileSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { gzipSync } from "node:zlib";

const dist = new URL("../client/dist", import.meta.url).pathname;
const manifestPath = join(dist, ".vite", "manifest.json");
const webglLimit = 400 * 1024;
const transferLimit = 1.5 * 1024 * 1024;
if (!existsSync(manifestPath))
  throw new Error("Vite manifest missing; run the production build first.");
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
const chunks = Object.values(manifest);
const entry = chunks.find((chunk) => chunk.isEntry);
if (!entry) throw new Error("No Vite entry chunk found.");
const webgl = chunks.find((chunk) => chunk.name === "WebGLRenderer");
if (!webgl)
  throw new Error("WebGL renderer chunk missing from the production graph.");
const loaded = new Set();
function include(item) {
  if (loaded.has(item.file)) return;
  loaded.add(item.file);
  for (const dependency of item.imports ?? []) include(manifest[dependency]);
}
include(entry);
include(webgl);

const runtime = [...loaded].filter((file) => file.endsWith(".js"));
const emitted = readdirSync(dist, { recursive: true, withFileTypes: true })
  .filter((file) => file.isFile() && file.name !== "manifest.json")
  .map((file) => join(file.parentPath, file.name));

function measure(files) {
  let raw = 0,
    gzip = 0;
  for (const file of files) {
    const data = readFileSync(file);
    raw += data.byteLength;
    gzip += gzipSync(data).length;
  }
  return { raw, gzip };
}
const js = measure(runtime.map((file) => join(dist, file)));
const total = measure(emitted);
console.log(
  `Loaded WebGL JS: ${js.raw} bytes raw / ${js.gzip} bytes gzip (${runtime.map((file) => basename(file)).join(", ")})`,
);
console.log(
  `Total emitted client: ${total.raw} bytes raw (not all assets load on every visit) / ${total.gzip} bytes gzip size estimate`,
);
console.log(
  `Size limits: WebGL path ${webglLimit} bytes gzip; total emitted ${transferLimit} bytes gzip (estimates, not HTTP wire measurements)`,
);
if (js.gzip > webglLimit || total.gzip > transferLimit) process.exit(1);
