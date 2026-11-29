// Bundles the server into dist/server/cli.js (npm dependencies external) and the standalone zero-dependency
// jarvy-node CLI into both packages/jarvy-node/dist/cli.js and dist/server/jarvy-node.mjs (A115).
import { chmodSync, copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { build } from "esbuild";

const rootPkg = JSON.parse(readFileSync("package.json", "utf8"));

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

mkdirSync("packages/jarvy-node/dist", { recursive: true });
const nodeBuild = {
  entryPoints: ["src/connect/node-cli.ts"],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  external: ["bufferutil", "utf-8-validate"],
  define: {
    __JARVY_NODE_VERSION__: JSON.stringify(rootPkg.version),
  },
  banner: {
    js: '#!/usr/bin/env node\nimport { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
  },
  logLevel: "warning",
};

await build({ ...nodeBuild, outfile: "packages/jarvy-node/dist/cli.js" });
chmodSync("packages/jarvy-node/dist/cli.js", 0o755);
copyFileSync("packages/jarvy-node/dist/cli.js", "dist/server/jarvy-node.mjs");
chmodSync("dist/server/jarvy-node.mjs", 0o755);
copyFileSync("LICENSE", "packages/jarvy-node/LICENSE");

const nodePkgPath = "packages/jarvy-node/package.json";
const nodePkg = JSON.parse(readFileSync(nodePkgPath, "utf8"));
if (nodePkg.version !== rootPkg.version) {
  nodePkg.version = rootPkg.version;
  writeFileSync(nodePkgPath, `${JSON.stringify(nodePkg, null, 2)}\n`);
}
