export type DesktopUpdatePhase = "idle" | "checking" | "downloading" | "verifying" | "installing" | "error";

export interface DesktopUpdateProgress {
  phase: DesktopUpdatePhase;
  targetVersion: string | null;
  bytesReceived: number;
  totalBytes: number | null;
  bytesPerSec: number | null;
  startedAt: number | null;
  error: string | null;
}

/** Desktop client update state exposed to Settings → About via the preload bridge (A113). */
export interface DesktopUpdateStatus {
  currentVersion: string;
  latestVersion: string | null;
  updateAvailable: boolean;
  releaseUrl: string | null;
  canDirectInstall: boolean;
  progress?: DesktopUpdateProgress;
}

/** On-demand mobile pairing QR payload returned by Desktop when the owner clicks "Connect Mobile". */
export interface MobilePairingInfo {
  server: string;
  fingerprint: string | null;
  hasGateKey: boolean;
  qrSvg: string;
}

/** Status snapshot emitted by Jarvy Mobile's SHA-256 APK updater. */
export interface MobileUpdateStatus {
  currentVersion: string;
  latestVersion: string | null;
  updateAvailable: boolean;
  releaseUrl: string | null;
  canDirectInstall: boolean;
  phase: "idle" | "checking" | "downloading" | "verifying" | "installing" | "error";
  progressPct: number;
  error: string | null;
}

/** Minimal JS bridge exposed by Jarvy Mobile (Android WebView) as `window.jarvyMobile`. */
export interface JarvyMobile {
  getVersion(): string;
  getServerOrigin(): string;
  setTheme(mode: "light" | "dark", backgroundHex: string): void;
  switchServer(): void;
  openExternal(url: string): void;
  isPushEnabled?(): boolean;
  setPushEnabled?(enabled: boolean): void;
  getUpdateStatus?(): string;
  checkUpdate?(): void;
  installUpdate?(): void;
}

/** What the desktop client (A96) gives the page it shows, as `window.jarvyDesktop`, and nothing more: the page gets no
 * Node and no access to the computer, only these calls, and only when it is the Jarvy the client trusts. */
export interface JarvyDesktop {
  /** The client's version. */
  version: string;
  /** The real remote Jarvy server origin (e.g. `https://jarvy.example.com`) when served through the local Desktop UI bridge (A117). */
  serverOrigin?: string;
  /** The last saved light or dark theme from the desktop client's config, used as fallback if localStorage is fresh. */
  theme?: "light" | "dark";
  /** The window has no system title bar (0.1.2 on): the page draws the strip at the top. */
  frameless?: boolean;
  /** A system notification; choosing it brings the window forward and opens `chatId`. */
  notify(notice: { title: string; body: string; chatId: string }): void;
  /** The count on the taskbar icon (0 clears it), as the browser tab shows it. */
  setBadge(count: number): void;
  /** The page's light or dark theme, for the window's frame, and the colours of the strip the page draws at the top
   * (0.1.2 on), for the window's buttons drawn over it. Clients before 0.1.1 lack it. */
  setTheme?(mode: "light" | "dark", frame?: { background: string; symbol: string; height?: number }): void;
  /** The client asks the page to open a chat (a notification was chosen). */
  onOpenChat(listener: (chatId: string) => void): void;
  /** The computer running this desktop client (A106): its paired device id (when registered) and OS platform; never exposes the token. */
  client?(): { deviceId?: string; platform: string };
  /** Cached desktop update status, live check, and one-click install/restart triggered from Settings → About (A113). */
  updateStatus?(): Promise<DesktopUpdateStatus>;
  checkUpdate?(): Promise<DesktopUpdateStatus>;
  installUpdate?(): Promise<{ started: boolean; error?: string }>;
  /** Subscribes to live desktop update download/install progress events; returns an unsubscribe callback. */
  onUpdateProgress?(listener: (status: DesktopUpdateStatus) => void): () => void;
  /** Generates a one-scan QR SVG in the main process for pairing Jarvy Mobile (never exposes raw gate key to page JS). */
  mobilePairing?(): Promise<MobilePairingInfo | null>;
}
