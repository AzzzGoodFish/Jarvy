import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { HealthEvent, HealthEventKind, HealthLevel, HealthSample } from "../../../contract/health.js";
import { redactHealthText, sanitizeMeta } from "./redact.js";

const SAMPLES_WINDOW_MS = 24 * 60 * 60_000;
const MAX_SAMPLES = 1_440;
const SAMPLES_COMPACT_AT = 1_650;
const MAX_EVENTS = 400;
const EVENTS_COMPACT_AT = 480;
const DEFAULT_COOLDOWN_MS = 10 * 60_000;

export interface PreviousRunMarker {
  readonly state: "running" | "clean";
  readonly startedAt: number;
  readonly pid: number;
  readonly version: string;
  readonly stoppedAt?: number;
}

/** Local-only persistence for 24h health samples, threshold/crash events, and clean-shutdown marker (A118).
 * Lives under `<dataDir>/health/`, deliberately excluded from S3 cloud sync and SQLite schemas. */
export class HealthStore {
  private readonly dir: string;
  private readonly samplesPath: string;
  private readonly eventsPath: string;
  private readonly markerPath: string;
  private samples: HealthSample[] = [];
  private events: HealthEvent[] = [];
  private sampleLinesOnDisk = 0;
  private eventLinesOnDisk = 0;
  private readonly lastEventByKind = new Map<string, number>();

  constructor(dataDir: string) {
    this.dir = join(dataDir, "health");
    this.samplesPath = join(this.dir, "samples.jsonl");
    this.eventsPath = join(this.dir, "events.jsonl");
    this.markerPath = join(this.dir, ".health-marker");
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    this.loadSamples();
    this.loadEvents();
  }

  private loadSamples(): void {
    if (!existsSync(this.samplesPath)) return;
    const cutoff = Date.now() - SAMPLES_WINDOW_MS;
    try {
      const lines = readFileSync(this.samplesPath, "utf8").trim().split("\n").filter(Boolean);
      this.sampleLinesOnDisk = lines.length;
      const loaded: HealthSample[] = [];
      for (const line of lines) {
        try {
          const s = JSON.parse(line) as HealthSample;
          if (typeof s.at === "number" && s.at >= cutoff) loaded.push(s);
        } catch { /* skip corrupt line */ }
      }
      this.samples = loaded.slice(-MAX_SAMPLES);
    } catch { /* ignore */ }
  }

  private loadEvents(): void {
    if (!existsSync(this.eventsPath)) return;
    try {
      const lines = readFileSync(this.eventsPath, "utf8").trim().split("\n").filter(Boolean);
      this.eventLinesOnDisk = lines.length;
      const loaded: HealthEvent[] = [];
      for (const line of lines) {
        try {
          const e = JSON.parse(line) as HealthEvent;
          if (typeof e.at === "number" && typeof e.kind === "string" && typeof e.message === "string") {
            loaded.push(e);
          }
        } catch { /* skip corrupt line */ }
      }
      this.events = loaded.slice(-MAX_EVENTS);
    } catch { /* ignore */ }
  }

  /** Marks this run active and returns any previous unclean-shutdown marker for crash/OOM pre-mortem reporting. */
  markRunning(startedAt: number, version: string): PreviousRunMarker | null {
    let previous: PreviousRunMarker | null = null;
    if (existsSync(this.markerPath)) {
      try {
        const parsed = JSON.parse(readFileSync(this.markerPath, "utf8")) as PreviousRunMarker;
        if (parsed && parsed.state === "running") previous = parsed;
      } catch { /* ignore corrupt marker */ }
    }
    const current: PreviousRunMarker = { state: "running", startedAt, pid: process.pid, version };
    try {
      writeFileSync(this.markerPath, `${JSON.stringify(current)}\n`, { mode: 0o600 });
    } catch { /* best-effort */ }
    return previous;
  }

  markCleanShutdown(startedAt: number, version: string): void {
    const clean: PreviousRunMarker = { state: "clean", startedAt, pid: process.pid, version, stoppedAt: Date.now() };
    try {
      writeFileSync(this.markerPath, `${JSON.stringify(clean)}\n`, { mode: 0o600 });
    } catch { /* best-effort */ }
  }

  appendSample(sample: HealthSample): void {
    const cutoff = sample.at - SAMPLES_WINDOW_MS;
    this.samples.push(sample);
    while (this.samples.length > MAX_SAMPLES || (this.samples[0] && this.samples[0].at < cutoff)) {
      this.samples.shift();
    }
    try {
      appendFileSync(this.samplesPath, `${JSON.stringify(sample)}\n`, { mode: 0o600 });
      this.sampleLinesOnDisk++;
      if (this.sampleLinesOnDisk >= SAMPLES_COMPACT_AT) {
        writeFileSync(this.samplesPath, `${this.samples.map(s => JSON.stringify(s)).join("\n")}\n`, { mode: 0o600 });
        this.sampleLinesOnDisk = this.samples.length;
      }
    } catch { /* best-effort */ }
  }

  recordEvent(params: {
    level: Exclude<HealthLevel, "ok">;
    kind: HealthEventKind;
    module: string;
    message: string;
    detail?: Record<string, unknown>;
    cooldownMs?: number;
    cooldownKey?: string;
  }): HealthEvent | null {
    const now = Date.now();
    const cooldown = params.cooldownMs ?? DEFAULT_COOLDOWN_MS;
    const key = params.cooldownKey ?? `${params.kind}:${params.module}`;
    if (cooldown > 0) {
      const prev = this.lastEventByKind.get(key) ?? 0;
      if (now - prev < cooldown) return null;
      this.lastEventByKind.set(key, now);
    }

    const detail = sanitizeMeta(params.detail);
    const event: HealthEvent = {
      id: randomUUID().slice(0, 12),
      at: now,
      level: params.level,
      kind: params.kind,
      module: params.module,
      message: redactHealthText(params.message),
      ...(detail ? { detail } : {}),
    };

    this.events.push(event);
    if (this.events.length > MAX_EVENTS) {
      this.events.splice(0, this.events.length - MAX_EVENTS);
    }
    try {
      appendFileSync(this.eventsPath, `${JSON.stringify(event)}\n`, { mode: 0o600 });
      this.eventLinesOnDisk++;
      if (this.eventLinesOnDisk >= EVENTS_COMPACT_AT) {
        writeFileSync(this.eventsPath, `${this.events.map(e => JSON.stringify(e)).join("\n")}\n`, { mode: 0o600 });
        this.eventLinesOnDisk = this.events.length;
      }
    } catch { /* best-effort */ }
    return event;
  }

  getSamples(): readonly HealthSample[] {
    return this.samples;
  }

  getEvents(limit = 60): readonly HealthEvent[] {
    return this.events.slice(-limit).reverse();
  }
}
