import { TERMINAL_WS_PREFIX, TERMINAL_WS_SUFFIX, type TerminalServerMessage } from "../../contract/terminal";

export type TerminalLinkState = "connecting" | "open" | "reconnecting" | "closed";

const PAUSE_DELAY_MS = 5_000;
/** How long to wait for a pong/snapshot after returning to a terminal before treating the TCP socket as dead. */
const RESUME_WATCHDOG_MS = 3_000;
/** Silence threshold before probing an already-open socket upon returning to the view or typing. */
const RETURN_PROBE_SILENCE_MS = 5_000;
/** Periodic client liveness probe while the terminal is visible and idle. */
const IDLE_PING_INTERVAL_MS = 20_000;
const PING_WATCHDOG_MS = 5_000;
const MAX_BACKOFF_MS = 15_000;

const wsUrl = (id: string) => {
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${window.location.host}${TERMINAL_WS_PREFIX}${encodeURIComponent(id)}${TERMINAL_WS_SUFFIX}`;
};

export interface TerminalSocketHandle {
  sendBinary(bytes: Uint8Array): void;
  sendResize(cols: number, rows: number): void;
  markServerSize(cols: number, rows: number): void;
  syncStream(immediate?: boolean): void;
  reconnect(): void;
  dispose(): void;
}

/** Manages one persistent terminal WebSocket with pause/resume streaming, immediate recovery from backoff on
 * view/network return, and a short liveness watchdog so half-open idle TCP sockets recover in ~3s instead of
 * waiting 15–21s for OS TCP retransmit timeouts. */
export function createTerminalSocket(options: {
  sessionId: string;
  isVisible: () => boolean;
  onLink: (next: TerminalLinkState | ((prev: TerminalLinkState) => TerminalLinkState)) => void;
  onBinary: (data: Uint8Array) => void;
  onMessage: (message: TerminalServerMessage) => void;
}): TerminalSocketHandle {
  const { sessionId, isVisible, onLink, onBinary, onMessage } = options;
  let ws: WebSocket | null = null;
  let disposed = false;
  let paused = false;
  let permanentClose = false;
  let lastHeardAt = Date.now();
  let lastSent = { cols: 0, rows: 0 };
  let backoff = 1000;
  let retryTimer: number | null = null;
  let pauseTimer: number | null = null;
  let watchdogTimer: number | null = null;
  let watchdogDeadline = 0;

  const isActiveView = () => isVisible() && document.visibilityState === "visible";

  const clearRetryTimer = () => {
    if (retryTimer !== null) {
      window.clearTimeout(retryTimer);
      retryTimer = null;
    }
  };

  const clearPauseTimer = () => {
    if (pauseTimer !== null) {
      window.clearTimeout(pauseTimer);
      pauseTimer = null;
    }
  };

  const clearWatchdog = () => {
    if (watchdogTimer !== null) {
      window.clearTimeout(watchdogTimer);
      watchdogTimer = null;
      watchdogDeadline = 0;
    }
  };

  const detachSocket = (socket: WebSocket | null, code: number, reason?: string) => {
    if (!socket) return;
    socket.onopen = null;
    socket.onmessage = null;
    socket.onclose = null;
    socket.onerror = null;
    if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
      try { socket.close(code, reason); } catch { /* ignore closing stale socket */ }
    }
  };

  const dropAndReconnect = () => {
    if (disposed) return;
    clearWatchdog();
    clearPauseTimer();
    clearRetryTimer();
    const stale = ws;
    ws = null;
    paused = false;
    detachSocket(stale, 4000, "liveness timeout");
    backoff = 1000;
    onLink("reconnecting");
    connect();
  };

  const armWatchdog = (timeoutMs: number) => {
    if (disposed || ws?.readyState !== WebSocket.OPEN) return;
    const target = Date.now() + timeoutMs;
    if (watchdogTimer !== null && watchdogDeadline <= target) return;
    clearWatchdog();
    watchdogDeadline = target;
    watchdogTimer = window.setTimeout(() => {
      watchdogTimer = null;
      watchdogDeadline = 0;
      if (!disposed && ws?.readyState === WebSocket.OPEN) dropAndReconnect();
    }, timeoutMs);
  };

  const sendPing = (timeoutMs: number) => {
    if (ws?.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(JSON.stringify({ t: "ping" }));
      armWatchdog(timeoutMs);
    } catch {
      dropAndReconnect();
    }
  };

  const sendPause = () => {
    clearPauseTimer();
    clearWatchdog();
    if (paused || ws?.readyState !== WebSocket.OPEN) return;
    paused = true;
    try { ws.send(JSON.stringify({ t: "pause" })); } catch { /* onclose handles reconnect */ }
  };

  const sendResume = () => {
    clearPauseTimer();
    if (!paused || ws?.readyState !== WebSocket.OPEN) return;
    paused = false;
    try {
      ws.send(JSON.stringify({ t: "resume" }));
      armWatchdog(RESUME_WATCHDOG_MS);
    } catch {
      dropAndReconnect();
    }
  };

  const connect = () => {
    if (disposed) return;
    clearRetryTimer();
    clearPauseTimer();
    clearWatchdog();
    paused = false;
    permanentClose = false;
    detachSocket(ws, 1000);
    ws = null;
    onLink(prev => prev === "reconnecting" ? "reconnecting" : "connecting");

    const next = new WebSocket(wsUrl(sessionId));
    next.binaryType = "arraybuffer";
    ws = next;

    next.onopen = () => {
      if (disposed || ws !== next) { detachSocket(next, 1000); return; }
      backoff = 1000;
      paused = false;
      lastHeardAt = Date.now();
      onLink("open");
      if (!isActiveView()) sendPause();
    };

    next.onmessage = event => {
      if (disposed || ws !== next) return;
      lastHeardAt = Date.now();
      clearWatchdog();
      if (event.data instanceof ArrayBuffer) {
        onBinary(new Uint8Array(event.data));
        return;
      }
      let msg: TerminalServerMessage;
      try { msg = JSON.parse(String(event.data)) as TerminalServerMessage; } catch { return; }
      if (msg.t === "pong") return;
      onMessage(msg);
    };

    next.onclose = event => {
      if (disposed || ws !== next) return;
      ws = null;
      clearPauseTimer();
      clearWatchdog();
      paused = false;
      if (event.code === 1000 || event.code === 4404 || event.code === 1001) {
        permanentClose = true;
        onLink("closed");
        return;
      }
      onLink("reconnecting");
      retryTimer = window.setTimeout(() => {
        retryTimer = null;
        backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
        connect();
      }, backoff);
    };

    next.onerror = () => { /* onclose handles reconnect */ };
  };

  const syncStream = (immediate = false) => {
    if (disposed) return;
    if (isActiveView()) {
      clearPauseTimer();
      if (!ws || ws.readyState === WebSocket.CLOSED) {
        if (!permanentClose) {
          backoff = 1000;
          connect();
        }
        return;
      }
      if (ws.readyState !== WebSocket.OPEN) return;
      if (paused) {
        sendResume();
      } else if (Date.now() - lastHeardAt >= RETURN_PROBE_SILENCE_MS) {
        sendPing(RESUME_WATCHDOG_MS);
      }
      return;
    }
    clearWatchdog();
    if (paused || ws?.readyState !== WebSocket.OPEN) return;
    if (immediate) {
      sendPause();
      return;
    }
    if (pauseTimer === null) {
      pauseTimer = window.setTimeout(() => {
        pauseTimer = null;
        if (!disposed && !isActiveView()) sendPause();
      }, PAUSE_DELAY_MS);
    }
  };

  const onVisibilityOrShow = () => syncStream(false);
  const onOnline = () => {
    if (disposed || !isActiveView()) return;
    if (!ws || ws.readyState === WebSocket.CLOSED) {
      if (!permanentClose) {
        backoff = 1000;
        connect();
      }
    } else if (ws.readyState === WebSocket.OPEN) {
      if (paused) sendResume();
      else sendPing(RESUME_WATCHDOG_MS);
    }
  };

  document.addEventListener("visibilitychange", onVisibilityOrShow);
  window.addEventListener("pageshow", onVisibilityOrShow);
  window.addEventListener("online", onOnline);

  const idleTimer = window.setInterval(() => {
    if (disposed || !isActiveView() || paused || ws?.readyState !== WebSocket.OPEN) return;
    if (Date.now() - lastHeardAt >= IDLE_PING_INTERVAL_MS) sendPing(PING_WATCHDOG_MS);
  }, IDLE_PING_INTERVAL_MS);

  connect();

  return {
    sendBinary(bytes: Uint8Array) {
      if (disposed || !bytes.length) return;
      if (!ws || ws.readyState === WebSocket.CLOSED) {
        if (!permanentClose && retryTimer !== null) {
          backoff = 1000;
          connect();
        }
        return;
      }
      if (ws.readyState !== WebSocket.OPEN) return;
      if (paused) {
        sendResume();
      } else if (Date.now() - lastHeardAt >= RETURN_PROBE_SILENCE_MS && watchdogTimer === null) {
        sendPing(RESUME_WATCHDOG_MS);
      }
      try { ws.send(bytes); } catch { dropAndReconnect(); }
    },
    sendResize(cols: number, rows: number) {
      if (disposed || ws?.readyState !== WebSocket.OPEN || cols < 20 || rows < 5) return;
      if (cols === lastSent.cols && rows === lastSent.rows) return;
      lastSent = { cols, rows };
      try { ws.send(JSON.stringify({ t: "resize", cols, rows })); } catch { /* onclose handles reconnect */ }
    },
    markServerSize(cols: number, rows: number) {
      lastSent = { cols, rows };
    },
    syncStream,
    reconnect() {
      backoff = 1000;
      connect();
    },
    dispose() {
      disposed = true;
      window.clearInterval(idleTimer);
      document.removeEventListener("visibilitychange", onVisibilityOrShow);
      window.removeEventListener("pageshow", onVisibilityOrShow);
      window.removeEventListener("online", onOnline);
      clearRetryTimer();
      clearPauseTimer();
      clearWatchdog();
      paused = false;
      const current = ws;
      ws = null;
      detachSocket(current, 1000, "detached");
    },
  };
}
