// Builds the desktop client into dist/: the main process (with the connector from src/connect, localhost UI bridge,
// and ws inside), the two preloads, the static first-run page, and the bundled web SPA (`dist/web`) so Jarvy servers
// can run with `--no-web` and `--api-gate` (A96/A117).
import { build } from "esbuild";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";

rmSync("dist", { recursive: true, force: true });
mkdirSync("dist/static", { recursive: true });
const common = {
  bundle: true, platform: "node", format: "cjs", target: "node22", external: ["electron", "bufferutil", "utf-8-validate"], logLevel: "warning",
  // The connector in ../src/connect takes its packages (ws) from here, not from the server's node_modules.
  nodePaths: [fileURLToPath(new URL("node_modules", import.meta.url))],
};
export const version = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
await build({ ...common, entryPoints: ["src/main.ts"], outfile: "dist/main.js", define: { JARVY_VERSION: JSON.stringify(version) } });
await build({ ...common, entryPoints: ["src/preload.ts"], outfile: "dist/preload.js" });
await build({ ...common, entryPoints: ["src/setup-preload.ts"], outfile: "dist/setup-preload.js" });
cpSync("static", "dist/static", { recursive: true });
cpSync("../src/web/public/icon-512.png", "dist/static/icon.png");

const webDist = fileURLToPath(new URL("../dist/web", import.meta.url));
if (existsSync(webDist)) {
  cpSync(webDist, "dist/web", { recursive: true });
} else {
  console.warn("[desktop/build] ../dist/web not found; run root `npm run build` first to bundle offline Web UI.");
}
