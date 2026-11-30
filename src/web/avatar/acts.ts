import type { Face } from "./face";
import { ACTS, type Act, type ActName, type ActPose, type Kick } from "./clips";
import { mulberry32, type SpringImpulse } from "./springs";

export { ACTS, type Act, type ActName, type ActPose, type Kick };

const TAU = Math.PI * 2;
const clamp = (x: number, a = 0, b = 1) => Math.min(b, Math.max(a, x));
const lerp = (a: number, b: number, u: number) => a + (b - a) * u;

const IDLE: [ActName, number][] = [["flick", 3], ["tilt", 3], ["look", 2], ["sway", 2], ["stretch", 2]];
const ASLEEP: [ActName, number][] = [["flick", 3], ["sway", 3]];
const GAP = 8, SPREAD = 12;
const QUIET = 150;
const AWAKE = 45_000;
const SURPRISE = 1 / 8;

export interface PersonaOutput {
  face: Face;
  zoom: number;
  blinkScale: number;
  impulses: SpringImpulse[];
}

/** The cat's layered one-shot acts, drag/carry inertia, poke→purr combo, and asymmetric biological blink (Layer 2).
 * Produces desired targets and velocity impulses fed into `FaceFilter` (120 Hz) so interrupting any act or dragging
 * the cat always preserves position and velocity with zero visual seam. */
export class Persona {
  private readonly rand: () => number;
  private act: Act | null = null;
  private name: ActName | null = null;
  private at = 0;
  private beatIndex = 0;
  private last = 0;
  private carried = false;
  private dragSway = 0;
  private quiet = 0;
  private next = 0;
  private lastAct: ActName | null = null;
  private blink = -1e9;
  private blinkAt = 0;
  private doubleBlinkPending = false;
  private hold = 0;
  private lastPokeAt = -1e9;
  private pendingImpulses: SpringImpulse[] = [];

  constructor(seed = Math.floor(Math.random() * 0xffffffff)) {
    this.rand = mulberry32(seed || 2);
  }

  /** The act under way, or null. */
  get playing(): string | null { return this.name; }

  /** Plays an act from its start, smoothly interrupting any active one via downstream springs; ignored while carried. */
  play(name: ActName, now: number, weak = false) {
    if (this.carried || (weak && this.act && (now - this.at) / 1000 < .8)) return;
    this.act = ACTS[name];
    this.name = name;
    this.at = now;
    this.beatIndex = 0;
    this.lastAct = name;
  }

  /** Interactive tap/petting combo: 1st tap = shy `poke`, tapping again within 3.2 s = contented `purr` nuzzle! */
  poke(now: number) {
    if (this.carried) return;
    const repeat = now - this.lastPokeAt < 3200;
    this.lastPokeAt = now;
    this.play(repeat ? "purr" : "poke", now);
  }

  /** Picked up to move: stays round & natural right under the pointer, leaning softly with drag inertia instead of
   * stretching vertically; put down, it settles with a light elastic bounce. */
  carry(up: boolean, now: number) {
    if (up === this.carried) return;
    this.carried = up;
    this.dragSway = 0;
    if (up) {
      this.act = null;
      this.name = null;
      this.at = now;
      this.pendingImpulses.push({ squash: .45, earL: -.7, earR: -.7 });
    } else {
      this.act = ACTS.land;
      this.name = "land";
      this.at = now;
      this.beatIndex = 0;
    }
  }

  /** Feeds pointer drag velocity (px/s) while moved so the cat leans gently with motion inertia and springs back round. */
  drag(vxPxPerSec: number, vyPxPerSec = 0) {
    if (!this.carried) return;
    const sway = clamp(-vxPxPerSec / 2400, -0.22, 0.22);
    const vSquash = clamp(vyPxPerSec / 4500, -0.35, 0.35);
    this.dragSway = clamp(this.dragSway * 0.76 + sway * 0.52, -0.24, 0.24);
    this.pendingImpulses.push({ tilt: sway * 1.4, squash: vSquash, earL: -sway * 1.5, earR: sway * 1.5 });
  }

  /** Schedules organic idle acts while at rest; sleeps quietly with subtle ear/sway movements. */
  idle(now: number, ms: number, busy: boolean, asleep = false) {
    this.quiet = busy ? 0 : this.quiet + ms;
    if (!this.next) { this.next = now + (GAP + this.rand() * SPREAD) * 1000; return; }
    if (busy || this.act || this.carried || now < this.next) return;
    if (!asleep && this.quiet > QUIET * 1000) {
      this.next = now + AWAKE;
      this.quiet = 0;
      this.play("doze", now);
      return;
    }
    const pool = (asleep || this.lastAct === "doze" ? ASLEEP : IDLE).filter(([name]) => name !== this.lastAct);
    const total = pool.reduce((sum, [, weight]) => sum + weight, 0);
    let pick = this.rand() * total, name: ActName = pool[0]![0];
    for (const [candidate, weight] of pool) { pick -= weight; if (pick <= 0) { name = candidate; break; } }
    this.next = now + (GAP + this.rand() * SPREAD) * 1000;
    this.play(!asleep && this.rand() < SURPRISE ? "puff" : name, now);
  }

  /** Overlays the active act onto `base` and returns target `Face`, target `zoom`, biological `blinkScale`, and any
   * beat/interaction impulses for `FaceFilter`. */
  apply(base: Face, now: number): PersonaOutput {
    const dt = this.last ? Math.min(.05, Math.max(0, (now - this.last) / 1000)) : 0;
    this.last = now;
    const local = (now - this.at) / 1000;
    if (this.act && !this.carried && local > this.act.dur) {
      this.act = null;
      this.name = null;
      this.beatIndex = 0;
    }
    const act = this.act;
    const impulses = this.pendingImpulses.length ? this.pendingImpulses.splice(0) : [];

    this.hold = this.carried ? Math.min(1, this.hold + dt / .10) : Math.max(0, this.hold - dt / .18);
    this.dragSway *= Math.exp(-dt * 8);

    const w = this.carried
      ? 1
      : act
        ? (act === ACTS.land ? 1 : clamp(local / .10)) * clamp((act.dur - local) / .20)
        : 0;

    const pose: ActPose = this.carried
      ? { squash: .97, tilt: .04 * Math.sin(TAU * .9 * local) + this.dragSway, eyeScale: 1.05, earL: .16, earR: .16 }
      : act ? act.pose(local) : {};

    // Fire every beat strictly once by index.
    if (act && !this.carried && act.beats) {
      while (this.beatIndex < act.beats.length && local >= act.beats[this.beatIndex]![0]) {
        const [, fire] = act.beats[this.beatIndex]!;
        this.beatIndex++;
        fire({
          squash: v => impulses.push({ squash: v }),
          tilt: v => impulses.push({ tilt: v }),
          ears: (l, r) => impulses.push({ earL: l, earR: r }),
        });
      }
    }

    const face: Face = { ...base, look: [base.look[0], base.look[1]] };
    const blend = <K extends keyof Face>(key: K, value: number | undefined) => {
      if (value !== undefined) (face[key] as number) = lerp(face[key] as number, value, w);
    };
    blend("eyeScale", pose.eyeScale);
    blend("lid", pose.lid);
    blend("lidTilt", pose.lidTilt);
    blend("open", pose.open);
    blend("happy", pose.happy);
    blend("closed", pose.closed);
    blend("smile", pose.smile);
    blend("blush", pose.blush);
    blend("mouthOpen", pose.mouthOpen);
    blend("earL", pose.earL);
    blend("earR", pose.earR);
    if (pose.spin !== undefined) face.spin += pose.spin * w;
    if (pose.yaw !== undefined) face.yaw += pose.yaw * w;
    if (pose.look) face.look = [lerp(face.look[0], pose.look[0], w), lerp(face.look[1], pose.look[1], w)];
    if (w > .35) {
      if (pose.kind !== undefined) face.kind = pose.kind;
      if (pose.mouth !== undefined) face.mouth = pose.mouth;
    }

    const wantedSquash = pose.squash === undefined ? 1 : pose.squash;
    face.squash = face.squash * lerp(1, wantedSquash, w);
    face.tilt += (pose.tilt ?? 0) * w;
    face.lift += (pose.lift ?? 0) * w + .045 * this.hold;
    face.earL += .03 * this.hold;
    face.earR += .03 * this.hold;

    // Asymmetric natural blink (~220 ms: fast 42% close, soft 58% open) with 16% chance of a charming double-blink.
    if (face.kind === 0 && face.closed < .35 && face.open > .45 && now >= this.blinkAt && now - this.blink > 260) {
      this.blink = now;
      if (this.doubleBlinkPending) {
        this.doubleBlinkPending = false;
        this.blinkAt = now + 2400 + this.rand() * 3400;
      } else if (this.rand() < 0.16) {
        this.doubleBlinkPending = true;
        this.blinkAt = now + 290 + this.rand() * 90;
      } else {
        this.blinkAt = now + 2200 + this.rand() * 3600;
      }
    }
    let blinkScale = 1;
    const bu = (now - this.blink) / 220;
    if (bu >= 0 && bu <= 1) {
      const closedAmt = bu < 0.42
        ? Math.sin((bu / 0.42) * (Math.PI / 2))
        : Math.cos(((bu - 0.42) / 0.58) * (Math.PI / 2));
      blinkScale = 1 - 0.94 * closedAmt;
    }

    return { face, zoom: pose.zoom ? lerp(1, pose.zoom, w) : 1, blinkScale, impulses };
  }

  /** A short wobble impulse, for a run that failed. */
  shake() {
    this.pendingImpulses.push({ squash: -2.0, tilt: 1.8, earL: 1.6, earR: -1.6 });
  }
}
