// Bundles the server into dist/server/cli.js (npm dependencies external) and the standalone zero-dependency
// jarvy-node CLI into dist/server/jarvy-node.mjs (A115). The jarvy-node bundle intentionally omits the root
// package.json version so UI/server-only releases preserve its exact SHA-256 and compute nodes get 304.
import { chmodSync, rmSync } from "node:fs";
import { build } from "esbuild";

rmSync("dist/server", { recursive: true, force: true });
await build({
  entryPoints: ["src/server/cli.ts"],
  outfile: "dist/server/cli.js",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  packages: "external",
  logLevel: "warning",
});

await build({
  entryPoints: ["src/connect/node-cli.ts"],
  outfile: "dist/server/jarvy-node.mjs",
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
chmodSync("dist/server/jarvy-node.mjs", 0o755);
