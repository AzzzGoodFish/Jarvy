import type { Face } from "./face";

/** 120 Hz fixed-timestep physics & curve primitives for the live cat avatar (inspired by Grok Bot's spring-driven
 * animation architecture): every continuous channel of `Face` flows through velocity-preserving semi-implicit Euler
 * springs, so state switches and interrupted acts never teleport, and eyes naturally lead head & ear follow-through. */

export const FIXED_DT = 1 / 120;
const MAX_FRAME_DT = 0.05;
const clamp = (x: number, a: number, b: number) => Math.min(b, Math.max(a, x));

/** Deterministic 32-bit PRNG (Mulberry32) for organic phase offsets, micro-saccades, and non-repetitive idle timing. */
export function mulberry32(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Exact CSS-style cubic-Bézier evaluator supporting overshoot (`y < 0` or `y > 1`) for expressive elastic clips. */
export function cubicBezier(x1: number, y1: number, x2: number, y2: number): (t: number) => number {
  const sampleX = (u: number) => ((1 - 3 * x2 + 3 * x1) * u + (3 * x2 - 6 * x1)) * u * u + 3 * x1 * u;
  const sampleY = (u: number) => ((1 - 3 * y2 + 3 * y1) * u + (3 * y2 - 6 * y1)) * u * u + 3 * y1 * u;
  const slopeX = (u: number) => 3 * (1 - 3 * x2 + 3 * x1) * u * u + 2 * (3 * x2 - 6 * x1) * u + 3 * x1;
  return (x: number) => {
    if (x <= 0) return 0;
    if (x >= 1) return 1;
    let u = x;
    for (let i = 0; i < 6; i++) {
      const dx = sampleX(u) - x;
      if (Math.abs(dx) < 1e-5) break;
      const d = slopeX(u);
      if (Math.abs(d) < 1e-5) break;
      u = clamp(u - dx / d, 0, 1);
    }
    return sampleY(u);
  };
}

/** Natural asymmetric mammalian breathing waveform (-1..1): brisker inhale (~40%), softer lingering exhale (~60%). */
export function organicBreath(t: number, period: number): number {
  const phase = (((t / period) % 1) + 1) % 1;
  const skewed = phase < 0.4 ? (phase / 0.4) * 0.5 : 0.5 + ((phase - 0.4) / 0.6) * 0.5;
  return -Math.cos(skewed * Math.PI * 2) * 0.92 + Math.sin(t * 0.73) * 0.08;
}

/** Semi-implicit Euler damped harmonic oscillator. */
export class Spring {
  value: number;
  velocity = 0;
  constructor(initial: number, readonly k: number, readonly c: number) {
    this.value = initial;
  }
  snap(value: number) {
    this.value = value;
    this.velocity = 0;
  }
  kick(dv: number) {
    this.velocity += dv;
  }
  step(target: number, dt: number): number {
    this.velocity += ((target - this.value) * this.k - this.velocity * this.c) * dt;
    this.value += this.velocity * dt;
    return this.value;
  }
}

export interface SpringImpulse {
  squash?: number;
  tilt?: number;
  yaw?: number;
  lift?: number;
  earL?: number;
  earR?: number;
}

/** Unified 120 Hz spring filter sitting downstream of `Rig + Persona`:
 * - Preserves position & velocity across every state switch, mood change, and interrupted act (zero teleporting).
 * - Eyes (`lookX/Y`) snap fastest, head (`yaw/tilt`) trails organically, and ears couple to body acceleration.
 * - Bridges discrete enum swaps (`kind`, `mouth`) through smooth micro-squeeze / scale-through transitions. */
export class FaceFilter {
  private readonly open = new Spring(1, 340, 26);
  private readonly happy = new Spring(0, 220, 20);
  private readonly closed = new Spring(0, 220, 20);
  private readonly eyeScale = new Spring(1, 250, 18);
  private readonly lid = new Spring(0, 220, 20);
  private readonly lidTilt = new Spring(0, 210, 20);
  private readonly smile = new Spring(0, 200, 19);
  private readonly blush = new Spring(0, 65, 14);
  private readonly mouthOpen = new Spring(1, 240, 19);
  private readonly mouthScale = new Spring(0, 300, 22);
  private readonly kindScale = new Spring(1, 360, 22);
  private readonly earL = new Spring(0.22, 250, 8.4);
  private readonly earR = new Spring(0.22, 250, 8.4);
  private readonly tilt = new Spring(0, 145, 10.2);
  private readonly lift = new Spring(0, 240, 16);
  private readonly squash = new Spring(1, 230, 10.6);
  private readonly yaw = new Spring(0, 85, 14);
  private readonly spin = new Spring(0, 260, 26);
  private readonly lookX = new Spring(0, 300, 24);
  private readonly lookY = new Spring(0, 280, 23);
  private readonly zoom = new Spring(1, 160, 14);

  private initialized = false;
  private lastNow = 0;
  private accum = 0;
  private shownKind = 0;
  private shownMouth = 0;
  private prevLiftV = 0;
  private prevTiltV = 0;
  private prevTurnV = 0;

  /** Injects a velocity impulse into the unified springs (beat landings, failure shake, ear flicks, drag swing). */
  kick(impulse: SpringImpulse) {
    if (impulse.squash) this.squash.kick(impulse.squash);
    if (impulse.tilt) this.tilt.kick(impulse.tilt);
    if (impulse.yaw) this.yaw.kick(impulse.yaw);
    if (impulse.lift) this.lift.kick(impulse.lift);
    if (impulse.earL) this.earL.kick(impulse.earL);
    if (impulse.earR) this.earR.kick(impulse.earR);
  }

  /** Resets timing accumulator after visibility pause so returning to the tab never simulates a huge leap. */
  resetClock() {
    this.lastNow = 0;
    this.accum = 0;
  }

  /** Advances the 120 Hz spring rig toward `target` and returns the smoothly filtered `Face` and `zoom`. */
  step(target: Face, targetZoom: number, now: number, reduced = false, blinkScale = 1): { face: Face; zoom: number } {
    // Fold `kind === 4` (content/sleeping downward arc) into continuous `closed = 1` on `kind === 0` so falling asleep
    // and waking up morph smoothly in the SDF shader without a discrete swap.
    const wantClosed = target.kind === 4 ? 1 : clamp(target.closed ?? 0, 0, 1);
    const wantKind = target.kind === 4 ? 0 : target.kind;
    const wantMouth = target.mouth;

    if (!this.initialized || reduced) {
      this.initialized = true;
      this.lastNow = now;
      this.accum = 0;
      this.shownKind = wantKind;
      this.shownMouth = wantMouth;
      this.open.snap(target.open);
      this.happy.snap(target.happy);
      this.closed.snap(wantClosed);
      this.eyeScale.snap(target.eyeScale);
      this.lid.snap(target.lid);
      this.lidTilt.snap(target.lidTilt);
      this.smile.snap(target.smile);
      this.blush.snap(target.blush);
      this.mouthOpen.snap(target.mouthOpen);
      this.mouthScale.snap(wantMouth > 0 ? 1 : 0);
      this.kindScale.snap(1);
      this.earL.snap(target.earL);
      this.earR.snap(target.earR);
      this.tilt.snap(target.tilt);
      this.lift.snap(target.lift);
      this.squash.snap(target.squash);
      this.yaw.snap(target.yaw);
      this.spin.snap(target.spin);
      this.lookX.snap(target.look[0]);
      this.lookY.snap(target.look[1]);
      this.zoom.snap(targetZoom);
      this.prevLiftV = this.prevTiltV = this.prevTurnV = 0;
      return {
        face: {
          ...target,
          kind: wantKind,
          closed: wantClosed,
          open: clamp(target.open * blinkScale, 0.06, 1.3),
          mouth: wantMouth,
          mouthScale: wantMouth > 0 ? 1 : 0,
        },
        zoom: targetZoom,
      };
    }

    const rawDt = this.lastNow ? clamp((now - this.lastNow) / 1000, 0, MAX_FRAME_DT) : FIXED_DT;
    this.lastNow = now;
    this.accum = Math.min(this.accum + rawDt, MAX_FRAME_DT);

    while (this.accum >= FIXED_DT) {
      this.accum -= FIXED_DT;
      this.stepFixed(target, wantKind, wantClosed, wantMouth, targetZoom, FIXED_DT);
    }

    const kindDip = clamp(this.kindScale.value, 0.45, 1.15);
    const finalOpen = clamp(this.open.value * blinkScale * (0.45 + 0.55 * kindDip), 0.06, 1.35);
    const finalEyeScale = clamp(this.eyeScale.value * (0.72 + 0.28 * kindDip), 0.5, 1.45);
    const finalMouthScale = this.shownMouth === 0 ? 0 : clamp(this.mouthScale.value, 0, 1.15);

    // Asymmetric mochi-cat elasticity: crisp lively downward bounce (up to ~1.20) while softly resisting skinny
    // vertical elongation (floor ~0.942) so landings feel bouncy and springy without losing the round cat silhouette.
    const rawSquash = this.squash.value;
    const finalSquash = rawSquash < 1
      ? 1 - 0.058 * Math.tanh((1 - rawSquash) / 0.065)
      : clamp(rawSquash, 1, 1.20);

    return {
      face: {
        open: finalOpen,
        happy: clamp(this.happy.value, 0, 1),
        closed: clamp(this.closed.value, 0, 1),
        eyeScale: finalEyeScale,
        kind: this.shownKind,
        lid: clamp(this.lid.value, 0, 0.9),
        lidTilt: clamp(this.lidTilt.value, -1.5, 1.5),
        smile: clamp(this.smile.value, 0, 1),
        blush: clamp(this.blush.value, 0, 1),
        mouth: this.shownMouth,
        mouthOpen: clamp(this.mouthOpen.value, 0.2, 1.5),
        mouthScale: finalMouthScale,
        earL: clamp(this.earL.value, -0.35, 0.95),
        earR: clamp(this.earR.value, -0.35, 0.95),
        tilt: clamp(this.tilt.value, -0.65, 0.65),
        lift: clamp(this.lift.value, -0.06, 0.45),
        squash: finalSquash,
        yaw: this.yaw.value,
        look: [clamp(this.lookX.value, -0.14, 0.14), clamp(this.lookY.value, -0.12, 0.12)],
        spin: this.spin.value,
      },
      zoom: clamp(this.zoom.value, 0.85, 1.25),
    };
  }

  private stepFixed(target: Face, wantKind: number, wantClosed: number, wantMouth: number, targetZoom: number, h: number) {
    // 1. Body & gaze springs
    this.lookX.step(target.look[0], h);
    this.lookY.step(target.look[1], h);
    this.yaw.step(target.yaw, h);
    this.spin.step(target.spin, h);
    this.lift.step(target.lift, h);
    this.tilt.step(target.tilt, h);
    this.squash.step(target.squash, h);
    this.zoom.step(targetZoom, h);

    // 2. Biological secondary motion: ears lag softly behind body vertical, roll, and turn accelerations (clamped so
    //    abrupt interruptions produce a crisp ear bounce rather than wild oscillation).
    const liftAcc = clamp((this.lift.velocity - this.prevLiftV) / h, -18, 18);
    const tiltAcc = clamp((this.tilt.velocity - this.prevTiltV) / h, -16, 16);
    const turnV = this.yaw.velocity + this.spin.velocity;
    const turnAcc = clamp((turnV - this.prevTurnV) / h, -24, 24);
    this.prevLiftV = this.lift.velocity;
    this.prevTiltV = this.tilt.velocity;
    this.prevTurnV = turnV;

    this.earL.kick((0.18 * liftAcc - 0.12 * tiltAcc - 0.08 * turnAcc) * h);
    this.earR.kick((0.18 * liftAcc + 0.12 * tiltAcc + 0.08 * turnAcc) * h);
    this.earL.step(target.earL, h);
    this.earR.step(target.earR, h);

    // 3. Facial continuous morph springs
    this.open.step(target.open, h);
    this.happy.step(target.happy, h);
    this.closed.step(wantClosed, h);
    this.eyeScale.step(target.eyeScale, h);
    this.lid.step(target.lid, h);
    this.lidTilt.step(target.lidTilt, h);
    this.smile.step(target.smile, h);
    this.blush.step(target.blush, h);
    this.mouthOpen.step(target.mouthOpen, h);

    // 4. Discrete eye-kind transition bridge: dip → swap at trough → elastic pop
    if (wantKind !== this.shownKind) {
      this.kindScale.step(0.45, h);
      if (this.kindScale.value <= 0.56) {
        this.shownKind = wantKind;
        this.kindScale.kick(2.4);
      }
    } else {
      this.kindScale.step(1, h);
    }

    // 5. Discrete mouth transition bridge: close to 0 → swap cleanly → spring open
    if (wantMouth !== this.shownMouth) {
      if (this.shownMouth === 0) {
        this.shownMouth = wantMouth;
        this.mouthScale.snap(0.05);
        this.mouthScale.kick(2.2);
      } else {
        this.mouthScale.step(0, h);
        if (this.mouthScale.value <= 0.09) {
          this.shownMouth = wantMouth;
          this.mouthScale.snap(wantMouth === 0 ? 0 : 0.06);
          if (wantMouth !== 0) this.mouthScale.kick(2.0);
        }
      }
    } else {
      this.mouthScale.step(this.shownMouth === 0 ? 0 : 1, h);
    }
  }
}
