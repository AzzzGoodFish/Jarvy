import { useEffect, useState } from "react";

/** The turn a Bot is running, as `GET /api/bots/:id/live` sends it (A47). Structure only; `live-view.ts` words it. */
export interface LiveChat { id: string | null; type: "dm" | "channel" | "thread"; title: string; }
export interface LiveInput { path?: string; command?: string; action?: string; chat?: LiveChat; text?: string; options?: string[]; args?: string; }
export interface LiveOutput { head: string; tail: string; omitted: number; }
export interface LiveStep {
  id: string; kind: "thinking" | "text" | "tool" | "compaction" | "retry"; state: "running" | "ok" | "failed"; startedAt: number; endedAt: number | null;
  parentId: string | null; tool?: string; input?: LiveInput; text?: string; omitted?: number; output?: LiveOutput | null;
  tokensBefore?: number | null; tokensAfter?: number | null; attempt?: number; maxAttempts?: number;
}
export interface LiveTurn { startedAt: number; steps: LiveStep[]; dropped: number; }
export type LiveOutcome = "completed" | "interrupted" | "failed";
type Patch = { op: "step"; step: LiveStep } | { op: "text"; id: string; append: string } | { op: "drop"; id: string };
/** The server keeps the latest 4,000 characters of streamed text; the page trims the same way. */
const TEXT = 4000;

export interface LiveState {
  /** The turn running now, or null. */
  turn: LiveTurn | null;
  /** The last turn that ended while the page listened, with how it ended. */
  last: (LiveTurn & { outcome: LiveOutcome; endedAt: number }) | null;
  /** Server clock minus page clock, so running times count from the server's timestamps. */
  skew: number;
}
const EMPTY: LiveState = { turn: null, last: null, skew: 0 };

function apply(turn: LiveTurn, patches: Patch[]): LiveTurn {
  const steps = [...turn.steps];
  let dropped = turn.dropped;
  for (const patch of patches) {
    if (patch.op === "step") {
      const index = steps.findIndex(step => step.id === patch.step.id);
      if (index >= 0) steps[index] = patch.step; else steps.push(patch.step);
    } else if (patch.op === "text") {
      const index = steps.findIndex(step => step.id === patch.id), step = steps[index];
      if (!step) continue;
      const text = (step.text ?? "") + patch.append, over = Math.max(0, text.length - TEXT);
      steps[index] = { ...step, text: text.slice(over), omitted: (step.omitted ?? 0) + over };
    } else { const index = steps.findIndex(step => step.id === patch.id); if (index >= 0) { steps.splice(index, 1); dropped++; } }
  }
  return { ...turn, steps, dropped };
}

const QUIET_MS = 45_000, BACK_MS = 25_000, RETRY_BASE_MS = 2_000, RETRY_MAX_MS = 15_000;

/** Follows a Bot's live turn while `botId` is set. Automatically recovers from server restarts (`502`/`503` closing
 * `EventSource`), network switches, and tab wakeups by reconnecting and resyncing from the server's snapshot; the
 * last ended turn is kept for the 「done」 line and the panel. */
export function useLiveTurn(botId: string | null): LiveState {
  const [state, setState] = useState<LiveState>(EMPTY);
  useEffect(() => {
    setState(EMPTY);
    if (!botId) return;
    const url = `/api/bots/${encodeURIComponent(botId)}/live`;
    const read = <T,>(event: Event) => JSON.parse((event as MessageEvent<string>).data) as T;
    let source: EventSource | undefined, retryTimer: ReturnType<typeof setTimeout> | undefined;
    let heard = Date.now(), retryMs = RETRY_BASE_MS, stopped = false;

    const scheduleRetry = () => {
      if (stopped || retryTimer) return;
      const delay = retryMs;
      retryMs = Math.min(RETRY_MAX_MS, retryMs * 2);
      retryTimer = setTimeout(() => { retryTimer = undefined; open(); }, delay);
    };

    const open = () => {
      if (stopped) return;
      if (retryTimer) { clearTimeout(retryTimer); retryTimer = undefined; }
      source?.close();
      heard = Date.now();
      const next = new EventSource(url);
      const touch = () => { heard = Date.now(); retryMs = RETRY_BASE_MS; };
      next.addEventListener("heartbeat", touch);
      next.addEventListener("snapshot", event => {
        touch();
        const data = read<{ turn: LiveTurn | null; now: number }>(event);
        setState(previous => ({ ...previous, turn: data.turn, skew: data.now - Date.now() }));
      });
      next.addEventListener("start", event => {
        touch();
        const { turn } = read<{ turn: LiveTurn }>(event);
        setState(previous => ({ ...previous, turn }));
      });
      next.addEventListener("patch", event => {
        touch();
        const { patches } = read<{ patches: Patch[] }>(event);
        setState(previous => previous.turn ? { ...previous, turn: apply(previous.turn, patches) } : previous);
      });
      next.addEventListener("end", event => {
        touch();
        const { outcome, endedAt } = read<{ outcome: LiveOutcome; endedAt: number }>(event);
        setState(previous => previous.turn ? { ...previous, turn: null, last: { ...previous.turn, outcome, endedAt } } : previous);
      });
      // Non-200 replies (e.g. 502/503 during a server restart) move EventSource permanently to CLOSED; reopen with backoff.
      next.onerror = () => { if (next.readyState === EventSource.CLOSED) scheduleRetry(); };
      source = next;
    };

    const quietFor = (limit: number) => {
      if (!source || source.readyState === EventSource.CLOSED || Date.now() - heard > limit) open();
    };
    const timer = setInterval(() => quietFor(QUIET_MS), 10_000);
    const shown = () => { if (document.visibilityState === "visible") quietFor(BACK_MS); };
    window.addEventListener("online", open);
    document.addEventListener("visibilitychange", shown);
    window.addEventListener("pageshow", shown);
    open();
    return () => {
      stopped = true;
      clearInterval(timer);
      if (retryTimer) clearTimeout(retryTimer);
      window.removeEventListener("online", open);
      document.removeEventListener("visibilitychange", shown);
      window.removeEventListener("pageshow", shown);
      source?.close();
    };
  }, [botId]);
  return state;
}
