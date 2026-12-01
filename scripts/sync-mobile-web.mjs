// Syncs the production Vite frontend bundle (`dist/web/`) into the Android app's bundled assets (`mobile/android/app/src/main/assets/web/`).
import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const srcWeb = resolve(root, "dist/web");
const dstWeb = resolve(root, "mobile/android/app/src/main/assets/web");

if (!existsSync(resolve(srcWeb, "index.html"))) {
  console.error("dist/web/index.html missing — run `npm run build` or `npx vite build` first.");
  process.exit(1);
}

rmSync(dstWeb, { recursive: true, force: true });
mkdirSync(dstWeb, { recursive: true });
cpSync(srcWeb, dstWeb, { recursive: true });
console.log(`Synced dist/web -> ${dstWeb}`);
