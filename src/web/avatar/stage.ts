import { crownAt, makeFigure, type Figure } from "./face";
import { Rig, type FigureInput } from "./motion";
import { Persona } from "./acts";
import { FaceFilter } from "./springs";
import { crownMark } from "./snapshot";

/** Below this width (CSS pixels) a figure is small: the rail's cat. */
const SMALL = 64;
/** How often a small figure on its own is drawn (ms): at rest, and while it works, acts, has the pointer on it or
 * settles after an act. A larger figure on screen is drawn every frame. */
const RESTING = 200, LIVELY = 33, SETTLING = 800;
/** A WebGL figure, or null where one can't be made (no WebGL, WebGL drawn without a GPU, or the shader did not build). */
function make(): Figure | null { try { return makeFigure({ gpu: true }) ?? null; } catch { return null; } }

interface CanvasEntry {
  zoom: number;
  shadow: boolean;
  figure: Figure | null;
  width: number;
  observer: ResizeObserver | null;
}

/** A live figure (A76) drawn every frame: `Rig` (biological continuous motion) → `Persona` (one-shot acts, drag sway,
 * blinks) → `FaceFilter` (120 Hz velocity-preserving spring rig + discrete morph bridges), painted on every canvas
 * added to it. Drawing pauses while hidden or offscreen; falls back cleanly to static avatars without a GPU (A88). */
export class FigureStage {
  readonly persona = new Persona();
  readonly input: FigureInput = { motion: "sleep", mood: "normal", lookX: 0, lookY: 0 };
  color = 0; crown = false;
  /** The pointer is on a small figure: it is drawn at the lively rate, so its eyes follow smoothly. */
  near = false;
  /** Runs at the start of each frame, before the face is worked out: to aim the eyes or turn the head. */
  onFrame: ((now: number) => void) | null = null;
  private readonly rig = new Rig();
  private readonly filter = new FaceFilter();
  private readonly canvases = new Map<HTMLCanvasElement, CanvasEntry>();
  private readonly reduced = matchMedia("(prefers-reduced-motion: reduce)");
  /** The figure made by `start` to see whether one can be drawn, given to the first canvas that needs one. */
  private spare: Figure | null = null;
  private running = false; private frame = 0; private last = 0; private drawn = 0; private stirred = 0;

  shake() {
    if (!this.reduced.matches) this.persona.play("startle", performance.now());
    else this.filter.kick({ squash: -1.8, tilt: 1.5, earL: 1.6, earR: 1.6 });
  }

  /** Draws on `canvas` too, at `zoom` (a little under 1, so a stretch or a lift never touches the edge), until the
   * returned function is called. Tracks CSS size via `ResizeObserver` to avoid per-frame layout reads. */
  add(canvas: HTMLCanvasElement, zoom: number, shadow = true): () => void {
    const entry: CanvasEntry = { zoom, shadow, figure: null, width: canvas.offsetWidth, observer: null };
    if (typeof ResizeObserver !== "undefined") {
      entry.observer = new ResizeObserver(entries => {
        const w = entries[0]?.contentRect.width;
        entry.width = w !== undefined ? Math.round(w) : canvas.offsetWidth;
      });
      entry.observer.observe(canvas);
    }
    this.canvases.set(canvas, entry);
    return () => {
      const current = this.canvases.get(canvas);
      current?.observer?.disconnect();
      current?.figure?.dispose();
      this.canvases.delete(canvas);
    };
  }

  /** The largest of its canvases on screen, or null: where the eyes look from. */
  largest(): HTMLCanvasElement | null {
    let best: HTMLCanvasElement | null = null, bestW = 0;
    for (const [canvas, entry] of this.canvases) {
      const w = entry.width || canvas.offsetWidth;
      if (w > bestW) { best = canvas; bestW = w; }
    }
    return best;
  }

  /** Starts drawing; false where the figure can't be drawn. */
  start(): boolean {
    if (this.running) return true;
    this.spare = make();
    if (!this.spare) return false;
    this.running = true;
    document.addEventListener("visibilitychange", this.visibility); this.visibility();
    return true;
  }

  stop() {
    document.removeEventListener("visibilitychange", this.visibility); cancelAnimationFrame(this.frame);
    this.running = false; this.spare?.dispose(); this.spare = null;
    this.filter.resetClock();
    for (const entry of this.canvases.values()) {
      entry.observer?.disconnect();
      entry.figure?.dispose();
      entry.figure = null;
    }
  }

  private readonly visibility = () => {
    cancelAnimationFrame(this.frame);
    if (document.hidden) {
      this.last = 0;
      this.filter.resetClock();
    } else {
      this.frame = requestAnimationFrame(this.tick);
    }
  };

  private readonly tick = (now: number) => {
    this.frame = requestAnimationFrame(this.tick);
    const shown: [HTMLCanvasElement, CanvasEntry, number][] = [];
    for (const [canvas, entry] of this.canvases) {
      const w = entry.width > 0 ? entry.width : canvas.offsetWidth;
      if (w > 0) { entry.width = w; shown.push([canvas, entry, w]); }
    }
    if (!this.running || !shown.length) { this.last = 0; this.filter.resetClock(); return; }
    const input = this.input, busy = input.motion !== "idle" && input.motion !== "sleep";
    const small = shown.every(([, , w]) => w < SMALL);
    if (small) {
      if (this.near || this.persona.playing || busy) this.stirred = now;
      if (now - this.drawn < (now - this.stirred < SETTLING ? LIVELY : RESTING) - 4) return;
    }
    this.drawn = now;
    this.onFrame?.(now);
    input.reduced = this.reduced.matches;

    const rigOut = this.rig.frame(now, input);
    if (rigOut.impulse) this.filter.kick(rigOut.impulse);
    if (!input.reduced && !small) this.persona.idle(now, this.last ? Math.min(50, now - this.last) : 16, busy, input.motion === "sleep");
    this.last = now;
    const actOut = this.persona.apply(rigOut.face, now);
    for (const imp of actOut.impulses) this.filter.kick(imp);
    const { face, zoom: swell } = this.filter.step(actOut.face, actOut.zoom, now, !!input.reduced, actOut.blinkScale);

    const dpr = Math.min(2, devicePixelRatio || 1);
    for (const [canvas, entry, width] of shown) {
      const paint = canvas.getContext("2d"), pixels = Math.round(width * dpr), zoom = entry.zoom * swell;
      if (!paint) continue;
      if (!entry.figure) { entry.figure = this.spare ?? make(); this.spare = null; }
      if (!entry.figure) continue;
      if (canvas.width !== pixels) canvas.width = canvas.height = pixels; else paint.clearRect(0, 0, pixels, pixels);
      entry.figure.paint(paint, pixels, this.color, face, { zoom, shadow: entry.shadow });
      if (this.crown) {
        paint.globalAlpha = Math.min(1, Math.max(0, Math.cos(face.spin) * 1.6 - .2));
        crownMark(paint, pixels, crownAt(face, zoom));
        paint.globalAlpha = 1;
      }
    }
  };
}
