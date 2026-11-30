import { FACE, type Face } from "./face";
import { faceOf } from "./pose";
import { mulberry32, organicBreath, type SpringImpulse } from "./springs";
import type { BotMood } from "../../contract/models";

/** What the body does, from the Bot's status and live turn steps:
 * - `sleep`: stopped / deeply asleep with soft dream ear micro-twitches
 * - `idle`: awake at rest with organic breathing & ambient micro-saccades
 * - `think`: puzzled real-cat pondering — alternating head tilts, asymmetric airplane ear, periodic ear flicks
 * - `read`: serious saccadic line-by-line reading with tiny line-return nods
 * - `work`: burst-cadence focus with brief look-up checks
 * - `busy`: flustered retry / struggling (`><` + wavy mouth)
 * - `turn`: cheeky-cute facing you while talking
 * - `ask`: attentive cat seeking your answer — wide bright eyes, perked ears, eager tilt
 * - `yawn`: 3-phase cozy yawn during context compaction / handoff
 * - `stretch`: energetic celebratory stretch (demo hold & post-turn highlight) */
export type FigureMotion = "sleep" | "idle" | "think" | "work" | "busy" | "read" | "turn" | "ask" | "yawn" | "stretch";
/** faceX: which way the figure turns — +1 right, −1 left, 0 straight at you. lookX/lookY: where the pointer is, −1..1
 * (+X right, +Y up), or 0 when unknown. fast: tool calls move quicker than text. reduced: prefers-reduced-motion keeps
 * only static poses and blinks. */
export interface FigureInput { motion: FigureMotion; mood: BotMood; lookX: number; lookY: number; fast?: boolean; reduced?: boolean; faceX?: number; }

/** The marks a motion shows beside the head (never on it), so they can follow the theme: asleep, struggling, asking,
 * and pleased with a long turn. */
export const MARKS: Partial<Record<FigureMotion, "zz" | "sweat" | "ask" | "sparkle">> = { sleep: "zz", busy: "sweat", ask: "ask", stretch: "sparkle" };

/** Each motion's face; the mood's face shows through wherever a motion leaves it alone. Uses continuous `closed: 1` for
 * sleeping/content eyes so sleep ↔ awake morphs smoothly in the 3D SDF shader without a discrete snap. */
const POSES: Partial<Record<FigureMotion, Partial<Face>>> = {
  sleep: { closed: 1, earL: .38, earR: .38, look: [0, -.02] },
  think: { lid: .16, earL: .10, earR: .48 },
  work: { open: .68, lid: .14, earL: .14, earR: .14 },
  busy: { kind: 1, mouth: 5, earL: .50, earR: .50 },
  read: { lid: .32, earL: .18, earR: .26 },
  turn: { mouth: 2, mouthOpen: .8, smile: .45, earL: .10, earR: .10 },
  ask: { eyeScale: 1.12, smile: .30, earL: .06, earR: .26 },
  yawn: { lid: .38, open: .68, earL: .36, earR: .36 },
  stretch: { kind: 2, mouth: 2, mouthOpen: .8, smile: .50, blush: .8, earL: .06, earR: .06 },
};
/** The sleeping face, for a still avatar that stands in for the live figure (A88). */
export const ASLEEP: Partial<Face> = POSES.sleep ?? {};
/** How far the head turns towards the middle of the chat, per motion; it meets you to talk. */
const TURN = { rest: .2, turn: .02, ask: .06, read: .12 };

const TAU = Math.PI * 2;
const clamp = (x: number, a = 0, b = 1) => Math.min(b, Math.max(a, x));
const smoothstep = (e0: number, e1: number, x: number) => {
  const u = clamp((x - e0) / (e1 - e0));
  return u * u * (3 - 2 * u);
};

/** Computes proximity-scoped pointer gaze (`-1..1`, +X right, +Y up): the cat only tracks pointers within `radius` px
 * of its center, fading smoothly back to neutral near the edge so distant mouse movement never distracts it. */
export function pointerLook(
  pointer: { x: number; y: number } | null,
  box: { left: number; top: number; width: number; height: number },
  radius = Math.max(220, box.width * 2.4),
): [number, number] {
  if (!pointer) return [0, 0];
  const dx = pointer.x - (box.left + box.width / 2);
  const dy = (box.top + box.height / 2) - pointer.y;
  const dist = Math.hypot(dx, dy);
  if (dist >= radius) return [0, 0];
  const fade = 1 - smoothstep(radius * 0.62, radius, dist);
  const reach = radius * 0.65;
  return [clamp(dx / reach, -1, 1) * fade, clamp(dy / reach, -1, 1) * fade];
}

export interface RigOutput {
  face: Face;
  impulse?: SpringImpulse;
}

/** The live figure's continuous biological motion (Layer 1): generates organic target poses modeled after real cat body
 * language (mammalian breathing, ambient micro-saccades, puzzled head-tilting & ear-flicking `think`, saccadic `read`,
 * burst-cadence `work`, cozy 3-phase `yawn`). All smoothing & follow-through live downstream in `FaceFilter` (120 Hz). */
export class Rig {
  private readonly rand: () => number;
  private readonly phase: number;
  private start = 0;
  private motion: FigureMotion | null = null;
  private motionAt = 0;
  private prevMood: BotMood | null = null;

  // Ambient idle gaze wander (micro-saccades) so an awake resting cat feels subtly alive between acts.
  private ambientX = 0;
  private ambientY = 0;
  private ambientNext = 0;
  private earTwitchAt = 0;
  private earTwitchSide: -1 | 1 = 1;
  // Puzzled `think` ear-flick cadence & sleeping dream ear-flutter timer.
  private thinkFlickAt = 0;
  private sleepTwitchAt = 0;

  constructor(seed = Math.floor(Math.random() * 0xffffffff)) {
    this.rand = mulberry32(seed || 1);
    this.phase = this.rand() * 10;
  }

  /** Evaluates one frame's desired target `Face` and any state-transition impulse for the downstream spring rig. */
  frame(now: number, input: FigureInput): RigOutput {
    const m = input.motion, still = !!input.reduced, sleep = m === "sleep";
    const faceX = input.faceX ?? 0;
    const baseTurn = (m === "turn" || m === "ask" || m === "read" ? TURN[m] : TURN.rest) * faceX;
    let impulse: SpringImpulse | undefined;

    if (!this.start) this.start = now;
    if (m !== this.motion) {
      if (this.motion && !still) {
        const wake = this.motion === "sleep" && !sleep;
        impulse = sleep
          ? { squash: -.45, earL: .9, earR: .9 }
          : wake
            ? { squash: .85, lift: .35, earL: -1.6, earR: -1.6 }
            : m === "think"
              ? { tilt: .9, earR: -2.2 }
              : { squash: .55, earL: -.7, earR: -.7 };
      }
      this.motion = m;
      this.motionAt = now;
      if (m === "think") this.thinkFlickAt = now + 900 + this.rand() * 900;
      if (m === "sleep") this.sleepTwitchAt = now + 6000 + this.rand() * 6000;
    }
    if (this.prevMood && this.prevMood !== input.mood && !still && !impulse) {
      impulse = input.mood === "dizzy"
        ? { squash: -1.4, tilt: 1.4, earL: 1.4, earR: -1.4 }
        : input.mood === "happy"
          ? { squash: .6, earL: -1.1, earR: -1.1 }
          : { squash: .3 };
    }
    this.prevMood = input.mood;

    const t = (now - this.start) / 1000 + this.phase;
    const since = (now - this.motionAt) / 1000;
    const target: Face = { ...faceOf(input.mood), ...POSES[m] };
    const wave = (speed: number, amount: number) => still ? 0 : Math.sin(t * speed) * amount;
    const dizzy = !sleep && input.mood === "dizzy";

    // Ambient micro-saccades when awake and idle without strong pointer pull.
    const pointerActive = Math.hypot(input.lookX, input.lookY) > 0.04;
    if (!still && m === "idle" && !dizzy && !pointerActive) {
      if (!this.ambientNext) this.ambientNext = now + 1800 + this.rand() * 2200;
      if (now >= this.ambientNext) {
        if (this.ambientX !== 0 || this.ambientY !== 0) {
          this.ambientX = 0;
          this.ambientY = 0;
          this.ambientNext = now + 1600 + this.rand() * 2600;
        } else {
          const angle = this.rand() * TAU;
          const mag = 0.014 + this.rand() * 0.020;
          this.ambientX = Math.cos(angle) * mag;
          this.ambientY = Math.sin(angle) * mag * 0.65;
          this.ambientNext = now + 850 + this.rand() * 1400;
          if (this.rand() < 0.35 && now - this.earTwitchAt > 3500) {
            this.earTwitchAt = now;
            this.earTwitchSide = this.ambientX >= 0 ? 1 : -1;
            impulse = {
              ...impulse,
              earL: (impulse?.earL ?? 0) + (this.earTwitchSide < 0 ? -1.4 : 0),
              earR: (impulse?.earR ?? 0) + (this.earTwitchSide > 0 ? -1.4 : 0),
            };
          }
        }
      }
    } else if (pointerActive || m !== "idle") {
      this.ambientX = 0;
      this.ambientY = 0;
    }

    // Subtle dream ear-flutter during sleep.
    if (!still && sleep && this.sleepTwitchAt && now >= this.sleepTwitchAt) {
      this.sleepTwitchAt = now + 7000 + this.rand() * 7000;
      const left = this.rand() < 0.5;
      impulse = {
        ...impulse,
        earL: (impulse?.earL ?? 0) + (left ? -1.3 : 0),
        earR: (impulse?.earR ?? 0) + (left ? 0 : -1.3),
      };
    }

    // Pointer pulls gaze (fast spring in FaceFilter) and softly rotates the head (slower spring → eye-leads-head!).
    const watch = m === "idle" ? 1 : sleep ? .2 : .48;
    const ptrX = dizzy ? 0 : input.lookX * watch * .060;
    const ptrY = dizzy ? 0 : input.lookY * watch * .048;
    const gazeYaw = dizzy ? 0 : (pointerActive ? input.lookX * watch * .14 : this.ambientX * 2.2);

    // Organic mammalian breathing (brisker inhale, lingering exhale) with deeper slow rhythm while sleeping.
    const breath = still ? 0 : organicBreath(t, sleep ? 4.4 : 3.4);
    let squash = (sleep ? 1.05 : 1) + breath * (sleep ? .015 : .009);
    let lift = still ? 0 : Math.max(0, breath) * (sleep ? .003 : .004);
    let tilt = target.tilt + (still ? 0 : Math.sin(t * 0.62) * (sleep ? .008 : .006));
    let yaw = baseTurn + gazeYaw;
    let lookX = target.look[0] + ptrX + this.ambientX;
    let lookY = target.look[1] + ptrY + this.ambientY;
    let earL = target.earL + breath * (sleep ? .012 : .008);
    let earR = target.earR + breath * (sleep ? .012 : .008);

    if (m === "think") {
      // Real-cat puzzled pondering: alternates head tilt left/right every ~2.2 s, swaps asymmetric curious/airplane
      // ears with each side, glances upward-angled with occasional subtle squint, and flicks one ear when puzzling!
      if (!still) {
        const cycle = 4.6;
        const u = ((since + this.phase * 0.25) % cycle) / cycle;
        // Smooth stepped side switch: hold right-tilt (+1) on [0..0.44], smoothly flip to left-tilt (-1) on [0.44..0.56],
        // hold on [0.56..0.90], smoothly flip back on [0.90..1.0].
        const flip = smoothstep(0.42, 0.56, u) - smoothstep(0.88, 1.0, u);
        const side = 1 - 2 * flip; // +1 then -1
        const focusPulse = smoothstep(0.18, 0.30, u) * (1 - smoothstep(0.32, 0.42, u))
          + smoothstep(0.68, 0.78, u) * (1 - smoothstep(0.80, 0.88, u));

        tilt += side * 0.135 + wave(1.3, 0.018);
        yaw += side * 0.11 + wave(0.7, 0.03);
        lookX += side * 0.032 + wave(1.1, 0.010);
        lookY += 0.034 + 0.012 * focusPulse + wave(0.9, 0.008);
        // Asymmetric curious cat ears: upper side perks tall, lower side folds out inquisitively.
        const highEar = 0.06, lowEar = 0.52;
        earL = (side > 0 ? highEar : lowEar) + breath * 0.010;
        earR = (side > 0 ? lowEar : highEar) + breath * 0.010;
        target.lid = 0.14 + 0.12 * focusPulse;
        target.eyeScale = 1.0 + 0.06 * (1 - focusPulse);
        squash += -0.018 * focusPulse;

        // Periodic puzzled single-ear flick impulse!
        if (this.thinkFlickAt && now >= this.thinkFlickAt) {
          this.thinkFlickAt = now + 1900 + this.rand() * 1400;
          impulse = {
            ...impulse,
            earL: (impulse?.earL ?? 0) + (side < 0 ? -3.0 : 0),
            earR: (impulse?.earR ?? 0) + (side > 0 ? -3.0 : 0),
            tilt: (impulse?.tilt ?? 0) + side * 0.45,
          };
        }
      } else {
        tilt += 0.12;
        lookX += 0.025;
        lookY += 0.03;
      }
    } else if (m === "work" || m === "busy") {
      // Burst cadence: lively 2.6 s focus bursts punctuated by a brief 0.55 s check-up pause (never a flat metronome).
      const fast = m === "busy" || input.fast;
      const cycleLen = fast ? 2.9 : 3.4;
      const cyc = ((since + this.phase * 0.3) % cycleLen) / cycleLen;
      const burstEnv = still ? 0 : 1 - smoothstep(0.76, 0.84, cyc) * (1 - smoothstep(0.92, 1.0, cyc));
      const checkUp = still ? 0 : smoothstep(0.78, 0.86, cyc) * (1 - smoothstep(0.92, 0.99, cyc));
      const b = still ? 0 : Math.abs(Math.sin(TAU * t * (fast ? 1.85 : 1.45))) * burstEnv;
      squash += .030 * (1 - b) * burstEnv;
      lift += .014 * b + .006 * checkUp;
      const scanX = fast ? (wave(5.4, .013) + wave(2.1, .006)) * burstEnv : wave(1.85, .020) * burstEnv;
      lookX += scanX;
      lookY += -0.028 * burstEnv + 0.018 * checkUp;
      if (m === "busy") tilt += wave(1.6, .026);
      else tilt += wave(1.1, .014) * burstEnv - 0.025 * checkUp;
    } else if (m === "read") {
      // Saccadic line reading: 4 brief word-cluster fixations across a line, then a crisp return sweep to the next line.
      if (!still) {
        const lineDur = 2.2;
        const lineNum = Math.floor(since / lineDur);
        const u = (since % lineDur) / lineDur;
        const stepPos = (pos: number) => {
          const seg = pos * 4;
          const idx = Math.floor(seg);
          const frac = seg - idx;
          return (idx + smoothstep(0.68, 1.0, frac)) / 4;
        };
        const xNorm = u < 0.84 ? stepPos(u / 0.84) : 1 - smoothstep(0.84, 0.98, u);
        const row = (lineNum % 3) * 0.010;
        const sweepNod = smoothstep(0.84, 0.92, u) * (1 - smoothstep(0.92, 1.0, u));
        lookX += xNorm * 0.088 - 0.044;
        lookY += -0.032 - row - sweepNod * 0.012;
        tilt += wave(.65, .018) + (xNorm - 0.5) * 0.025;
        yaw += (xNorm - 0.5) * 0.06;
      } else {
        lookY -= 0.04;
      }
    } else if (m === "ask") {
      // Attentive cat waiting for your answer: bright wide eyes, eager slight lift, warm curious tilt.
      lookY += .024 + wave(1.0, .006);
      tilt += .135 + wave(1.05, .024);
      lift += .012 + Math.max(0, wave(1.2, .006));
      earL += wave(1.4, .016);
    } else if (m === "yawn") {
      // 3-phase cozy cat yawn (4.0 s cycle): drowsy blink-in → big soft eyes-shut stretch yawn with petite blooming
      // pill-oval mouth & rosy cheeks → contented sleepy exhale & gentle head settle.
      if (!still) {
        const u = (since % 4.0) / 4.0;
        const yawnIn = smoothstep(0.12, 0.32, u);
        const yawnOut = 1 - smoothstep(0.50, 0.72, u);
        const y = yawnIn * yawnOut;
        const exhale = smoothstep(0.56, 0.70, u) * (1 - smoothstep(0.76, 0.94, u));
        target.closed = y;
        target.lid = 0.36 * (1 - y) + 0.14 * exhale;
        target.open = 0.72 - 0.14 * exhale;
        target.smile = 0.25 * y + 0.38 * exhale;
        target.blush = 0.48 * y + 0.25 * exhale;
        if (y > 0.08) {
          target.mouth = 3;
          target.mouthOpen = 0.18 + 0.82 * y;
        } else if (exhale > 0.2) {
          target.mouth = 1;
          target.mouthOpen = 0.85;
        } else {
          target.mouth = 0;
        }
        squash += -0.035 * y + 0.055 * exhale;
        lift += 0.026 * y - 0.008 * exhale;
        tilt += -0.095 * y + 0.045 * exhale;
        lookY += 0.030 * y - 0.024 * exhale;
        earL += 0.16 * y - 0.06 * exhale;
        earR += 0.22 * y - 0.04 * exhale;
      } else {
        target.closed = 1;
        target.mouth = 3;
        target.mouthOpen = 0.75;
        target.blush = 0.35;
      }
    } else if (m === "stretch") {
      const s = still ? 0 : Math.sin(Math.PI * Math.min(1, (since % 3.6) / 1.8));
      squash -= .030 * s;
      lift += .034 * s;
    }

    return {
      face: {
        ...target,
        squash: squash * target.squash,
        lift,
        tilt,
        yaw,
        earL,
        earR,
        look: [lookX, lookY],
      },
      impulse,
    };
  }
}

export { FACE, type Face };
