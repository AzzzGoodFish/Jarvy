import type { Face } from "./face";
import { cubicBezier } from "./springs";

/** One-shot choreography clips laid over the cat's continuous motion (`ACTS`): each clip returns absolute target face
 * overrides and fires discrete `beats` strictly once by index into the unified 120 Hz spring rig. */
export interface Act {
  name: string;
  /** Seconds. */
  dur: number;
  pose: (t: number) => ActPose;
  beats?: [number, (kick: Kick) => void][];
}
/** What an act asks of the figure. `spin` turns the body about itself, in radians (a full circle: a whole spin). */
export interface ActPose extends Partial<Face> { spin?: number; zoom?: number }
export interface Kick { squash(v: number): void; tilt(v: number): void; ears(l: number, r: number): void }

const TAU = Math.PI * 2;
const clamp = (x: number, a = 0, b = 1) => Math.min(b, Math.max(a, x));
const lerp = (a: number, b: number, u: number) => a + (b - a) * u;
const easeInOut = cubicBezier(0.42, 0, 0.58, 1);
const easeOut = cubicBezier(0.18, 0.88, 0.32, 1);
/** Snappy elastic overshoot curve (inspired by Grok Bot's cubic-Bézier choreography clips). */
const easeOutBack = cubicBezier(0.22, 1.36, 0.36, 1);
/** 0 → 1 over [a, b], held at 1 after. */
const ramp = (t: number, a: number, b: number, ease = easeInOut) => ease(clamp((t - a) / (b - a)));
/** 0 → 1 → 0: in over [a, b], out over [c, d]. */
const span = (t: number, a: number, b: number, c: number, d: number, inEase = easeInOut, outEase = easeInOut) =>
  t < c ? ramp(t, a, b, inEase) : 1 - ramp(t, c, d, outEase);
/** A hop's height: a parabola from `at` for `T` seconds, `h` high. */
const hop = (t: number, at: number, T: number, h: number) => t < at || t > at + T ? 0 : 4 * h * ((t - at) / T) * (1 - (t - at) / T);

export const ACTS = {
  /** Real-cat pre-work wind-up: crouches low with alert forward ears, does two quick cat butt-wiggles, then springs
   * nimbly into action. */
  pounce: { name: "pounce", dur: 1.55,
    pose: t => {
      const crouch = span(t, 0, .14, .54, .64);
      const wiggleEnv = span(t, .14, .22, .52, .60);
      const wiggle = Math.sin(TAU * 4.6 * Math.max(0, t - .14)) * wiggleEnv;
      const air = hop(t, .60, .42, .21);
      const inAir = span(t, .60, .70, .96, 1.12);
      return {
        squash: 1 + .10 * crouch - .03 * clamp(air / .21), lift: air, tilt: .10 * wiggle, yaw: .05 * wiggle,
        earL: lerp(.22, .06, clamp(crouch + inAir)) + .04 * wiggle, earR: lerp(.22, .06, clamp(crouch + inAir)) - .04 * wiggle,
        lid: .10 * crouch, eyeScale: 1 + .10 * clamp(crouch + inAir), smile: .32 * inAir,
        mouth: t > .62 && t < 1.15 ? 2 : 0, mouthOpen: .65,
      };
    },
    beats: [[.22, k => k.ears(-1.4, 1.4)], [.44, k => k.ears(1.4, -1.4)], [1.02, k => { k.squash(1.4); k.ears(1.2, 1.2); }]] },
  /** Real-cat sudden shock on error/failure: instant wide-eyed airplane ears + startled micro-hop + rattled wobble. */
  startle: { name: "startle", dur: 1.45,
    pose: t => {
      const shock = span(t, 0, .06, .34, .68, easeOut, easeInOut);
      const air = hop(t, .02, .24, .17);
      const rattle = t > .24 && t < .95 ? Math.sin(TAU * 5.2 * (t - .24)) * .09 * (1 - ramp(t, .32, .95)) : 0;
      return {
        lift: air, squash: 1 - .035 * clamp(air / .17) + .09 * span(t, .24, .32, .45, .70), tilt: rattle,
        earL: lerp(.22, .72, shock), earR: lerp(.22, .72, shock), eyeScale: 1 + .20 * shock, open: 1 + .12 * shock,
        mouth: t > .02 && t < .48 ? 3 : 0, mouthOpen: .58 * shock,
      };
    },
    beats: [[.03, k => { k.ears(3.2, 3.2); k.squash(-.8); }], [.26, k => { k.squash(1.6); k.tilt(-2.0); }]] },
  /** Real-cat contented purr & nuzzle (long turn completed or repeated petting): softly closed smiling eyes, warm blush,
   * cat ω mouth, gentle leaning nuzzle, and a delicate high-frequency purr micro-vibration. */
  purr: { name: "purr", dur: 3.1,
    pose: t => {
      const on = span(t, .10, .42, 2.38, 2.90);
      const nuzzle = Math.sin(TAU * 0.65 * Math.max(0, t - .15)) * on;
      const vib = Math.sin(TAU * 10.5 * t) * on;
      return {
        closed: on * .88, smile: on * .58, blush: on * .88, mouth: on > .22 ? 1 : 0, mouthOpen: .92,
        tilt: .12 * nuzzle, yaw: .08 * nuzzle, squash: 1 + .025 * on + .011 * vib,
        earL: lerp(.22, .32, on) + .02 * nuzzle, earR: lerp(.22, .32, on) - .02 * nuzzle, look: [.016 * nuzzle, -.01 * on],
      };
    },
    beats: [[.20, k => k.squash(.6)]] },
  hop: { name: "hop", dur: 1.9,
    pose: t => {
      const air = hop(t, .20, .46, .26), crouch = span(t, 0, .14, .16, .23);
      return {
        squash: 1 + .12 * crouch - .035 * clamp(air / .26), lift: air, lid: .20 * crouch,
        eyeScale: 1 + .08 * span(t, .20, .30, .56, .74), smile: .30 * span(t, .20, .32, .72, .98),
        mouth: t > .20 && t < .92 ? 2 : 0, mouthOpen: .62,
      };
    },
    beats: [[.66, k => k.squash(1.7)]] },
  spin: { name: "spin", dur: 2.8,
    pose: t => {
      const up = span(t, .10, .52, 1.50, 1.82, easeOutBack, easeInOut);
      const dizzy = t > 1.62 && t < 2.60 ? Math.sin(TAU * (t - 1.62) * 1.4) * .055 * (1 - ramp(t, 1.90, 2.60)) : 0;
      return {
        spin: TAU * easeInOut(ramp(t, .52, 1.50)), lift: .045 * clamp(up), squash: 1 - .035 * clamp(up), tilt: dizzy,
        kind: t > 1.68 && t < 2.32 ? 3 : 0, eyeScale: 1 + .08 * clamp(up), smile: .35 * span(t, .52, .68, 1.45, 1.65),
        mouth: t > .55 && t < 1.58 ? 2 : 0, mouthOpen: .8, earL: lerp(.22, .09, clamp(up)), earR: lerp(.22, .09, clamp(up)),
      };
    },
    beats: [[1.54, k => { k.squash(1.2); k.ears(1.4, 1.4); }]] },
  hopSpin: { name: "hopSpin", dur: 2.8,
    pose: t => {
      const crouch = span(t, .06, .36, .48, .58), air = hop(t, .52, .82, .26), inAir = span(t, .52, .64, 1.24, 1.42);
      return {
        spin: TAU * easeInOut(ramp(t, .52, 1.34)), lift: air, squash: 1 + .12 * crouch - .035 * clamp(air / .26),
        lid: .20 * crouch, eyeScale: 1 + .10 * inAir, smile: .40 * inAir, mouth: t > .56 && t < 1.48 ? 2 : 0,
        mouthOpen: .75, blush: .45 * span(t, .48, .64, 1.25, 1.65),
      };
    },
    beats: [[1.35, k => { k.squash(1.5); k.tilt(1.0); k.ears(1.4, 1.4); }]] },
  joy: { name: "joy", dur: 2.3,
    pose: t => {
      const hops = [.10, .52, .94], lean = [.10, -.10, 0];
      let lift = 0, tilt = 0;
      hops.forEach((at, i) => {
        lift += hop(t, at, .30, .13);
        if (t > at - .10) tilt = lerp(i ? lean[i - 1]! : 0, lean[i]!, ramp(t, at - .10, at + .14, easeOutBack));
      });
      const on = span(t, 0, .14, 1.70, 2.02);
      return {
        lift, tilt: tilt * (1 - ramp(t, 1.32, 1.66)), happy: on, smile: on * .45, blush: on * .95,
        mouth: on > .25 ? 2 : 0, mouthOpen: .95, earL: lerp(.22, .11, on), earR: lerp(.22, .11, on),
      };
    },
    beats: [[.40, k => k.squash(1.45)], [.82, k => k.squash(1.45)], [1.24, k => k.squash(1.85)]] },
  sway: { name: "sway", dur: 3.8,
    pose: t => {
      const on = span(t, .15, .72, 3.05, 3.58), u = clamp((t - .30) / 3.0);
      const sway = Math.sin(TAU * (1.6 * u + .35 * (u - Math.sin(TAU * u) / TAU))) * on;
      return {
        tilt: .115 * sway, look: [.016 * sway, -.004 * on], mouth: on > .25 ? 1 : 0, lid: .12 * on, smile: .30 * on,
        blush: .32 * on, earL: lerp(.22, .16, on), earR: lerp(.22, .16, on),
      };
    } },
  flick: { name: "flick", dur: 1.8,
    pose: t => ({ look: [.035 * span(t, .05, .20, 1.10, 1.45), .012 * span(t, .05, .20, 1.10, 1.45)] }),
    beats: [[.20, k => k.ears(0, -4.0)], [.52, k => k.ears(0, -3.4)]] },
  tilt: { name: "tilt", dur: 2.4,
    pose: t => {
      const on = span(t, .05, .44, 1.60, 2.00, easeOutBack, easeInOut), c = clamp(on);
      return { tilt: .17 * on, earR: lerp(.22, .03, c), earL: lerp(.22, .42, c), eyeScale: 1 + .10 * c, smile: .22 * c, look: [0, .03 * c] };
    },
    beats: [[1.95, k => k.tilt(-.85)]] },
  look: { name: "look", dur: 3.0,
    pose: t => {
      const yaw = t < .90 ? -.42 * ramp(t, .12, .42, easeOut) : t < 1.90 ? lerp(-.42, .42, ramp(t, .96, 1.32)) : .42 * (1 - ramp(t, 2.02, 2.38));
      const eyes = t < .84 ? -ramp(t, .02, .14, easeOut) : t < 1.84 ? lerp(-1, 1, ramp(t, .84, .96, easeOut)) : 1 - ramp(t, 1.88, 2.02, easeOut);
      return { yaw, look: [.042 * eyes, .01] };
    },
    beats: [[.08, k => k.squash(.55)], [.92, k => k.squash(.55)], [1.95, k => k.squash(.45)]] },
  stretch: { name: "stretch", dur: 3.0,
    pose: t => {
      const up = span(t, 0, .95, 1.46, 1.72), eyes = span(t, .14, .38, 1.46, 1.70), glow = span(t, 1.60, 1.82, 2.48, 2.86);
      return {
        squash: 1 - .055 * up, zoom: 1 + .035 * up, lift: .035 * up, closed: eyes, mouth: t > .30 && t < 1.62 ? 1 : 0,
        earL: lerp(.22, .05, up), earR: lerp(.22, .05, up), tilt: .03 * Math.sin(TAU * t * .9) * up,
        happy: glow, smile: glow * .45, blush: glow * .5,
      };
    },
    beats: [[1.58, k => { k.squash(1.3); k.ears(1.4, 1.4); }]] },
  doze: { name: "doze", dur: 4.2,
    pose: t => {
      const doze = span(t, .10, 1.85, 2.34, 2.48), nod = doze * Math.max(0, Math.sin(TAU * t * .8));
      const wide = span(t, 2.40, 2.52, 2.90, 3.35), blink = (c: number) => .9 * Math.max(0, 1 - Math.abs(t - c) / .08);
      return {
        open: Math.max(.08, 1 - .86 * doze - blink(3.45) - blink(3.74)), closed: doze * .65, lid: .22 * doze,
        tilt: .08 * doze + .03 * nod, lift: -.012 * doze - .012 * nod + hop(t, 2.42, .24, .07), squash: 1 + .05 * doze,
        earL: .22 + .20 * doze, earR: .22 + .20 * doze, eyeScale: 1 + .16 * wide,
      };
    },
    beats: [[2.42, k => { k.ears(-3.2, -3.2); k.tilt(-1.1); }], [2.66, k => k.squash(1.2)]] },
  poke: { name: "poke", dur: 2.4,
    pose: t => {
      const squeeze = span(t, .10, .16, .40, .50), shy = span(t, .44, .64, 1.52, 1.98);
      return { kind: squeeze > .45 ? 1 : 0, blush: shy * .92, happy: shy * .75, smile: shy * .50, mouth: shy > .25 ? 2 : 0, mouthOpen: .72 };
    },
    beats: [[.14, k => { k.squash(2.2); k.tilt(-2.2); k.ears(2.4, 2.4); }]] },
  listen: { name: "listen", dur: 2.2,
    pose: t => {
      const on = span(t, .06, .20, 1.60, 1.95, easeOutBack, easeInOut), c = clamp(on);
      return { earL: lerp(.22, .05, c), earR: lerp(.22, .05, c), eyeScale: 1 + .12 * c, smile: .22 * c, lift: hop(t, .12, .22, .06), look: [-.02 * c, -.045 * c] };
    },
    beats: [[.10, k => k.ears(-2.8, -2.8)], [.34, k => k.squash(1.0)]] },
  dance: { name: "dance", dur: 3.4,
    pose: t => {
      const beat = .36, n = Math.floor(t / beat), u = (t % beat) / beat, on = span(t, 0, .22, 2.68, 3.08);
      const from = n === 0 ? 0 : (n % 2 ? .13 : -.13), to = n % 2 ? -.13 : .13;
      return {
        tilt: lerp(from, to, easeOutBack(clamp(u * 1.35))) * on, lift: t < 2.65 ? hop(u, .05, .90, .036) : 0,
        happy: on, smile: on * .45, blush: on * .82, mouth: on > .25 ? 2 : 0, mouthOpen: .9,
      };
    },
    beats: Array.from({ length: 7 }, (_, i) => [i * .36 + .04, (k: Kick) => k.squash(.95)] as [number, (k: Kick) => void]) },
  puff: { name: "puff", dur: 2.6,
    pose: t => {
      const puff = span(t, .05, .60, 1.38, 1.56, easeOutBack, easeInOut), swell = clamp(puff);
      return {
        zoom: 1 + .13 * puff, squash: 1 - .02 * puff, blush: .9 * swell, eyeScale: 1 - .06 * swell,
        mouth: t > 1.40 && t < 1.82 ? 3 : 0, mouthOpen: .58, lift: hop(t, 1.45, .22, .05),
      };
    },
    beats: [[1.47, k => { k.squash(1.4); k.ears(1.4, 1.4); }]] },
  /** Put down after being dragged: a gentle soft bounce back to rest (no jarring squeeze). */
  land: { name: "land", dur: .65,
    pose: t => ({ squash: 1 + .05 * span(t, .04, .14, .28, .55) }),
    beats: [[.08, k => { k.squash(1.1); k.tilt(.6); k.ears(.9, .9); }]] },
} as const satisfies Record<string, Act>;

export type ActName = keyof typeof ACTS;
