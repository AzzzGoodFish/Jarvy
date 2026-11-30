import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

// Bundle the browser-targeted TypeScript avatar modules once for Node ESM testing (resolving extensionless imports).
const tmpDir = mkdtempSync(join(tmpdir(), "jarvy-avatar-test-"));
const bundlePath = join(tmpDir, "avatar-engine.mjs");
await build({
  stdin: {
    contents: `
      export { FACE, crownAt } from "./src/web/avatar/face.ts";
      export { Rig, pointerLook } from "./src/web/avatar/motion.ts";
      export { ACTS, Persona } from "./src/web/avatar/acts.ts";
      export { FaceFilter, cubicBezier } from "./src/web/avatar/springs.ts";
    `,
    resolveDir: process.cwd(),
    loader: "ts",
  },
  outfile: bundlePath,
  bundle: true,
  format: "esm",
  platform: "neutral",
  target: "es2022",
});
const { FACE, crownAt, Rig, pointerLook, ACTS, Persona, FaceFilter, cubicBezier } = await import(pathToFileURL(bundlePath).href);
test.after(() => rmSync(tmpDir, { recursive: true, force: true }));

function assertFiniteFace(face, context) {
  for (const [k, v] of Object.entries(face)) {
    if (Array.isArray(v)) {
      for (const n of v) assert.ok(Number.isFinite(n), `${context}: non-finite ${k}`);
    } else {
      assert.ok(Number.isFinite(v), `${context}: non-finite ${k}=${v}`);
    }
  }
}

test("all 15 acts fire every scheduled beat (regression for beat = at + 1 skip bug)", () => {
  for (const [name, act] of Object.entries(ACTS)) {
    const expectedBeats = act.beats?.length ?? 0;
    const persona = new Persona(42);
    persona.play(name, 1000);
    let firedImpulses = 0;
    for (let ms = 1000; ms <= 1000 + act.dur * 1000 + 80; ms += 16) {
      const out = persona.apply({ ...FACE, look: [0, 0] }, ms);
      firedImpulses += out.impulses.length;
    }
    assert.ok(
      firedImpulses >= expectedBeats,
      `act "${name}" expected >= ${expectedBeats} beat impulses, got ${firedImpulses}`,
    );
  }
});

test("FaceFilter 120 Hz spring physics is frame-rate independent (60 Hz vs 144 Hz)", () => {
  const target = { ...FACE, yaw: 0.35, tilt: 0.16, earL: 0.05, earR: 0.45, happy: 1, blush: 0.9, look: [0.05, -0.03] };

  const runAt = fps => {
    const filter = new FaceFilter();
    filter.step({ ...FACE, look: [0, 0] }, 1, 0);
    const stepMs = 1000 / fps;
    let out;
    for (let t = stepMs; t <= 420; t += stepMs) {
      out = filter.step(target, 1, t);
    }
    return out.face;
  };

  const f60 = runAt(60);
  const f144 = runAt(144);
  for (const key of ["yaw", "tilt", "earL", "earR", "happy", "blush", "squash"]) {
    assert.ok(
      Math.abs(f60[key] - f144[key]) < 0.025,
      `${key} drifted across frame rates: 60Hz=${f60[key]} vs 144Hz=${f144[key]}`,
    );
  }
});

test("seamless transitions: motion switches, mood changes, and mid-act interruptions never teleport or produce NaN", () => {
  const rig = new Rig(7);
  const persona = new Persona(13);
  const filter = new FaceFilter();

  const timeline = [
    { at: 0, motion: "sleep", mood: "normal" },
    { at: 600, motion: "idle", mood: "normal", act: "stretch" },
    { at: 1200, motion: "think", mood: "normal", act: "poke" }, // interrupt stretch mid-flight
    { at: 1700, motion: "read", mood: "normal" },
    { at: 2400, motion: "work", mood: "normal", fast: true },
    { at: 3000, motion: "busy", mood: "dizzy" },
    { at: 3600, motion: "turn", mood: "happy", act: "dance" },
    { at: 4100, motion: "idle", mood: "normal", carry: true },  // interrupt dance with drag carry
    { at: 4600, motion: "idle", mood: "normal", carry: false }, // drop & land
    { at: 5200, motion: "yawn", mood: "sad" },
  ];

  let prev = null;
  let stageIdx = 0;
  let state = { motion: "sleep", mood: "normal", lookX: 0, lookY: 0, faceX: -1 };

  for (let ms = 0; ms <= 5800; ms += 16) {
    if (stageIdx < timeline.length && ms >= timeline[stageIdx].at) {
      const ev = timeline[stageIdx++];
      state = { ...state, motion: ev.motion, mood: ev.mood, fast: !!ev.fast };
      if (ev.act) persona.play(ev.act, ms);
      if (ev.carry !== undefined) persona.carry(ev.carry, ms);
    }
    if (ms >= 4150 && ms <= 4500) persona.drag(ms % 80 < 40 ? 600 : -600);

    const rigOut = rig.frame(ms, state);
    if (rigOut.impulse) filter.kick(rigOut.impulse);
    const actOut = persona.apply(rigOut.face, ms);
    for (const imp of actOut.impulses) filter.kick(imp);
    const { face } = filter.step(actOut.face, actOut.zoom, ms, false, actOut.blinkScale);

    assertFiniteFace(face, `t=${ms}ms`);

    if (prev) {
      // Every continuous body/facial parameter must transition smoothly without single-frame teleports.
      assert.ok(Math.abs(face.earL - prev.earL) < 0.25, `earL jump at ${ms}ms: ${prev.earL} -> ${face.earL}`);
      assert.ok(Math.abs(face.earR - prev.earR) < 0.25, `earR jump at ${ms}ms: ${prev.earR} -> ${face.earR}`);
      assert.ok(Math.abs(face.happy - prev.happy) < 0.22, `happy jump at ${ms}ms: ${prev.happy} -> ${face.happy}`);
      assert.ok(Math.abs(face.closed - prev.closed) < 0.22, `closed jump at ${ms}ms: ${prev.closed} -> ${face.closed}`);
      assert.ok(Math.abs(face.lid - prev.lid) < 0.22, `lid jump at ${ms}ms: ${prev.lid} -> ${face.lid}`);
      assert.ok(Math.abs(face.blush - prev.blush) < 0.15, `blush jump at ${ms}ms: ${prev.blush} -> ${face.blush}`);
      assert.ok(Math.abs(face.tilt - prev.tilt) < 0.18, `tilt jump at ${ms}ms: ${prev.tilt} -> ${face.tilt}`);
      assert.ok(Math.abs(face.lift - prev.lift) < 0.14, `lift jump at ${ms}ms: ${prev.lift} -> ${face.lift}`);
      assert.ok(Math.abs(face.squash - prev.squash) < 0.18, `squash jump at ${ms}ms: ${prev.squash} -> ${face.squash}`);
    }
    prev = face;
  }
});

test("sleep uses continuous closed morph and mouth swaps scale smoothly through zero", () => {
  const filter = new FaceFilter();
  const base = { ...FACE, look: [0, 0] };
  filter.step(base, 1, 0);

  // Switch to sleep (kind: 4 legacy or closed: 1) -> stays on kind 0 while closed rises smoothly
  let sawIntermediateClosed = false;
  for (let ms = 16; ms <= 400; ms += 16) {
    const { face } = filter.step({ ...base, kind: 4 }, 1, ms);
    assert.equal(face.kind, 0, "sleep should morph via continuous closed on kind 0");
    if (face.closed > 0.15 && face.closed < 0.85) sawIntermediateClosed = true;
  }
  assert.ok(sawIntermediateClosed, "closed eye morph should pass smoothly through intermediate values");

  // Mouth swap 2 -> 5 shrinks to near-0 before swapping ID, then springs open
  for (let ms = 416; ms <= 700; ms += 16) filter.step({ ...base, mouth: 2 }, 1, ms);
  let sawSwapNearZero = false;
  let prevMouth = 2;
  for (let ms = 716; ms <= 1200; ms += 16) {
    const { face } = filter.step({ ...base, mouth: 5 }, 1, ms);
    if (prevMouth === 2 && face.mouth === 5) {
      assert.ok(face.mouthScale <= 0.35, `mouth swapped with too large mouthScale=${face.mouthScale}`);
      sawSwapNearZero = true;
    }
    prevMouth = face.mouth;
  }
  assert.ok(sawSwapNearZero, "mouth should transition cleanly from 2 to 5");
});

test("cubicBezier overshoot and 3D crownAt projection behave accurately", () => {
  const back = cubicBezier(0.22, 1.36, 0.36, 1);
  assert.equal(back(0), 0);
  assert.equal(back(1), 1);
  assert.ok(back(0.55) > 1.0, "cubicBezier overshoot curve should exceed 1.0 mid-flight");

  const rest = crownAt(FACE, 0.9);
  assert.ok(Math.abs(rest.x - 0.5) < 1e-4, "rest crown should be centered horizontally");
  assert.ok(rest.y > 0.05 && rest.y < 0.35, `rest crown y should sit atop head, got ${rest.y}`);

  const lifted = crownAt({ ...FACE, lift: 0.25 }, 0.9);
  assert.ok(lifted.y < rest.y, "lifted cat moves crown upward on screen");
  const tilted = crownAt({ ...FACE, tilt: 0.2 }, 0.9);
  assert.ok(tilted.x < rest.x, "tilted cat shifts crown horizontally with head");
});

test("real-cat poke combo triggers poke then purr, and think alternates tilt with ear flicks", () => {
  const persona = new Persona(99);
  persona.poke(1000);
  assert.equal(persona.playing, "poke");
  persona.poke(2000);
  assert.equal(persona.playing, "purr");
  persona.poke(6000);
  assert.equal(persona.playing, "poke");

  const rig = new Rig(17);
  let minTilt = 1, maxTilt = -1, flicks = 0;
  for (let ms = 0; ms <= 5000; ms += 32) {
    const out = rig.frame(ms, { motion: "think", mood: "normal", lookX: 0, lookY: 0, faceX: 0 });
    minTilt = Math.min(minTilt, out.face.tilt);
    maxTilt = Math.max(maxTilt, out.face.tilt);
    if (out.impulse && ((out.impulse.earL ?? 0) < -2 || (out.impulse.earR ?? 0) < -2)) flicks++;
  }
  assert.ok(minTilt < -0.08 && maxTilt > 0.08, `think should alternate left/right tilt, got [${minTilt}, ${maxTilt}]`);
  assert.ok(flicks >= 1, `think should fire puzzled ear-flick impulses, got ${flicks}`);

  const box = { left: 100, top: 100, width: 88, height: 88 };
  const near = pointerLook({ x: 220, y: 144 }, box, 240);
  const far = pointerLook({ x: 600, y: 500 }, box, 240);
  assert.ok(near[0] > 0.3 && Math.abs(near[1]) < 0.01, `expected right gaze near cat, got ${near}`);
  assert.deepEqual(far, [0, 0], "distant pointer outside radius should not pull gaze");
});
