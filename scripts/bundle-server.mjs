// Bundles the server into dist/server/server-cli.mjs (npm dependencies external), writes a thin dist/server/cli.js
// launcher that silences benign Node experimental warnings (`node:sqlite`, `EnvHttpProxyAgent`) before loading the
// bundle, and bundles the standalone zero-dependency jarvy-node CLI into dist/server/jarvy-node.mjs (A115).
// The jarvy-node bundle intentionally omits the root package.json version so UI/server-only releases preserve its
// exact SHA-256 and compute nodes receive 304 Not Modified.
import { chmodSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { build } from "esbuild";

mkdirSync("dist/server", { recursive: true });
await build({
  entryPoints: ["src/server/cli.ts"],
  outfile: "dist/server/.server-cli.mjs.tmp",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  packages: "external",
  logLevel: "warning",
});
renameSync("dist/server/.server-cli.mjs.tmp", "dist/server/server-cli.mjs");

const cliLauncher = `#!/usr/bin/env node
const origEmit = process.emitWarning.bind(process);
process.emitWarning = (warning, ...args) => {
  const msg = typeof warning === "string" ? warning : String(warning?.message ?? "");
  const opt = typeof args[0] === "object" && args[0] !== null ? args[0] : {};
  const type = typeof args[0] === "string" ? args[0] : String(opt.type ?? warning?.name ?? "");
  const code = typeof args[1] === "string" ? args[1] : String(opt.code ?? warning?.code ?? "");
  if (type === "ExperimentalWarning" && msg.includes("SQLite")) return;
  if (code === "UNDICI-EHPA" || msg.includes("EnvHttpProxyAgent")) return;
  return origEmit(warning, ...args);
};
await import("./server-cli.mjs");
`;
writeFileSync("dist/server/.cli.js.tmp", cliLauncher);
chmodSync("dist/server/.cli.js.tmp", 0o755);
renameSync("dist/server/.cli.js.tmp", "dist/server/cli.js");

await build({
  entryPoints: ["src/connect/node-cli.ts"],
  outfile: "dist/server/.jarvy-node.mjs.tmp",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  external: ["bufferutil", "utf-8-validate"],
  banner: {
    js: '#!/usr/bin/env node\nimport { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
  },
  logLevel: "warning",
});
chmodSync("dist/server/.jarvy-node.mjs.tmp", 0o755);
renameSync("dist/server/.jarvy-node.mjs.tmp", "dist/server/jarvy-node.mjs");
