import { app, BrowserWindow, dialog, ipcMain, Menu, nativeTheme, Notification, screen, session, shell } from "electron";
import { X509Certificate } from "node:crypto";
import { hostname } from "node:os";
import { join } from "node:path";
import { call, Connector, fetchRoot, type Status } from "../../src/connect/connector.js";
import { renderQrSvg } from "../../src/contract/qr.js";
import { badge } from "./badge.js";
import { BRIDGE_HEADER, DEFAULT_BRIDGE_PORT, DesktopBridge } from "./bridge.js";
import { load, save, saveSync, seal, unseal, type Config, type WindowState } from "./config.js";
import { chinese, say } from "./text.js";
import { icon, JarvyTray } from "./tray.js";
import { pin } from "./trust.js";
import { DesktopUpdater } from "./updater.js";

/** The Jarvy desktop client (A96/A117): serves bundled `dist/web/` through a hardened localhost bridge so the remote
 * Jarvy server can run with `--no-web` and `--api-gate` (zero public web exposure), while keeping tray notifications,
 * pinned TLS, and remote compute/host device connectivity in the main process. */
const STATIC = join(__dirname, "static"), BUNDLED_WEB = join(__dirname, "web"), ICON = icon(join(STATIC, "icon.png"));
let config: Config | null = null, win: BrowserWindow | null = null, setup: BrowserWindow | null = null, tray: JarvyTray | null = null;
let bridge: DesktopBridge | null = null;
let connector: Connector | null = null, updater: DesktopUpdater | null = null, status: Status | { state: "signin" } = { state: "signin" }, paused = false, quitting = false, watching: NodeJS.Timeout | null = null;
declare const JARVY_VERSION: string;
const CAN_FRAME = process.platform !== "darwin", TITLEBAR = 51;
const DEFAULT_WIDTH = 1280, DEFAULT_HEIGHT = 840, MIN_WIDTH = 380, MIN_HEIGHT = 520;
let frameless = false, heard = false, trackingWindow = false;
let windowStateTimer: NodeJS.Timeout | null = null;
const pageOrigin = () => bridge ? bridge.origin : (config ? new URL(config.server).origin : null);
const remoteOrigin = () => config ? new URL(config.server).origin : null;
const currentGateKey = () => config?.gateKey ? unseal(config.gateKey) : null;

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on("second-instance", () => show());
  app.whenReady().then(start).catch(error => { dialog.showErrorBox("Jarvy", String(error)); app.quit(); });
}
app.on("window-all-closed", () => { /* The tray keeps it running; quitting is the tray's. */ });
app.on("before-quit", () => { persistWindowState(true); quitting = true; updater?.stop(); connector?.stop(); bridge?.close(); bridge = null; });

async function start(): Promise<void> {
  if (process.platform === "win32") app.setAppUserModelId("com.goodfish.jarvy");
  if (process.platform !== "darwin") Menu.setApplicationMenu(null);
  tray = new JarvyTray(ICON, {
    open: show, pause: setPaused, rejoin: () => void register(true),
    checkUpdate: () => void updater?.check(true), installUpdate: () => void updater?.installAvailable(),
    change: () => void change(), quit: () => app.quit(),
  });
  updater = new DesktopUpdater(
    JARVY_VERSION,
    ICON,
    () => {
      const token = config?.token ? unseal(config.token) : null;
      return config && token ? { server: config.server, trust: { ca: config.ca, gateKey: currentGateKey() }, token } : null;
    },
    info => tray?.setUpdateVersion(info?.version ?? null),
    () => { quitting = true; connector?.stop(); bridge?.close(); },
    status => { if (win && !win.isDestroyed()) win.webContents.send("jarvy:update-progress", status); },
  );
  updater.start();
  ipc();
  config = await load();
  if (config?.theme) nativeTheme.themeSource = config.theme;
  if (config) { await save(config); await openMain(); } else openSetup();
}

function ipc(): void {
  ipcMain.on("jarvy:origin", event => { event.returnValue = pageOrigin(); });
  ipcMain.on("jarvy:server-origin", event => { event.returnValue = remoteOrigin(); });
  ipcMain.on("jarvy:initial-theme", event => { event.returnValue = config?.theme ?? null; });
  ipcMain.on("jarvy:version", event => { event.returnValue = JARVY_VERSION; });
  ipcMain.on("jarvy:frameless", event => { event.returnValue = event.sender === win?.webContents && frameless; });
  ipcMain.on("jarvy:client", event => {
    event.returnValue = { ...(config?.deviceId ? { deviceId: config.deviceId } : {}), platform: process.platform };
  });
  ipcMain.on("setup:chinese", event => { event.returnValue = chinese(); });
  const fromPage = (event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent) => !!pageOrigin() && event.senderFrame?.url.startsWith(`${pageOrigin()}/`) === true;
  ipcMain.handle("jarvy:update-status", event => {
    if (!fromPage(event) || !updater) return { currentVersion: JARVY_VERSION, latestVersion: null, updateAvailable: false, releaseUrl: null, canDirectInstall: false };
    return updater.status();
  });
  ipcMain.handle("jarvy:update-check", async event => {
    if (!fromPage(event) || !updater) return { currentVersion: JARVY_VERSION, latestVersion: null, updateAvailable: false, releaseUrl: null, canDirectInstall: false };
    return updater.checkQuiet();
  });
  ipcMain.handle("jarvy:update-install", async event => {
    if (!fromPage(event) || !updater) return { started: false, error: "Updater unavailable" };
    return updater.installFromPage();
  });
  ipcMain.handle("jarvy:mobile-pairing", event => {
    if (!fromPage(event) || !config) return null;
    const server = new URL(config.server).origin;
    let fingerprint: string | null = null;
    if (config.ca) {
      try { fingerprint = new X509Certificate(config.ca).fingerprint256.replace(/:/g, "").toLowerCase(); } catch { fingerprint = null; }
    }
    const gateKey = currentGateKey();
    const params = new URLSearchParams({ s: server });
    if (fingerprint) params.set("f", fingerprint);
    if (gateKey) params.set("g", gateKey);
    const qrSvg = renderQrSvg(`jarvy://pair?${params.toString()}`);
    return { server, fingerprint, hasGateKey: !!gateKey, qrSvg };
  });
  ipcMain.on("jarvy:notify", (event, notice: { title: string; body: string; chatId: string }) => {
    if (!fromPage(event) || !Notification.isSupported()) return;
    const note = new Notification({ title: notice.title, body: notice.body, icon: ICON, silent: false });
    note.on("click", () => { show(); win?.webContents.send("jarvy:open-chat", notice.chatId); });
    note.show();
  });
  ipcMain.on("jarvy:theme", (event, mode: "light" | "dark", frame?: { background: string | null; symbol: string | null; height?: number | null }) => {
    if (!fromPage(event)) return;
    nativeTheme.themeSource = mode;
    const colours = frame?.background && frame.symbol ? { background: frame.background, symbol: frame.symbol, ...(frame.height ? { height: frame.height } : {}) } : undefined;
    if (colours) heard = true;
    if (frameless && colours) win?.setTitleBarOverlay({ color: colours.background, symbolColor: colours.symbol, height: colours.height ?? TITLEBAR });
    if (config && (config.theme !== mode || (colours && (config.frame?.background !== colours.background || config.frame?.height !== colours.height)))) { config = { ...config, theme: mode, frame: colours ?? config.frame }; void save(config); }
    if (colours && CAN_FRAME && !frameless && config) { config = { ...config, pageFrame: true }; void save(config); setImmediate(remake); }
  });
  ipcMain.on("jarvy:badge", (event, count: number) => {
    if (!fromPage(event)) return;
    if (process.platform === "win32") win?.setOverlayIcon(badge(count), count > 0 ? String(count) : "");
    else app.setBadgeCount(count);
  });
  // First run: probe server address (with optional Stealth API Gate key), verify root cert fingerprint, then launch.
  ipcMain.handle("setup:probe", async (_event, address: string, rawGateKey = "") => {
    let server: string;
    try { server = new URL(/^https?:\/\//i.test(address) ? address : `https://${address}`).origin; } catch { return { error: chinese() ? "地址无效" : "Not a valid address" }; }
    const gateKey = rawGateKey.trim() || null;
    try {
      const root = await fetchRoot(server, gateKey);
      const me = await call(server, { ca: root?.pem ?? null, gateKey }, "GET", "/api/me");
      if (me.status !== 200 && me.status !== 401) throw new Error(`HTTP ${me.status}`);
      probed = { server, ca: root?.pem ?? null, gateKey };
      return { server, fingerprint: root?.fingerprint ?? null };
    } catch (error) { return { error: (chinese() ? "无法连接：" : "Couldn't connect: ") + (error instanceof Error ? error.message : String(error)) }; }
  });
  ipcMain.handle("setup:accept", async (_event, server: string) => {
    if (!probed || probed.server !== server) return { error: chinese() ? "请重新输入地址" : "Enter the address again" };
    config = { server, ca: probed.ca, ...(probed.gateKey ? { gateKey: seal(probed.gateKey) } : {}) };
    await save(config);
    setup?.destroy(); setup = null;
    await openMain();
    return {};
  });
}
let probed: { server: string; ca: string | null; gateKey: string | null } | null = null;

function openSetup(): void {
  setup = new BrowserWindow({ width: 520, height: 640, resizable: false, show: false, icon: ICON, title: "Jarvy", autoHideMenuBar: true,
    webPreferences: { preload: join(__dirname, "setup-preload.js"), contextIsolation: true, sandbox: true, nodeIntegration: false } });
  setup.once("ready-to-show", () => setup?.show());
  setup.on("closed", () => { setup = null; if (!config) app.quit(); });
  void setup.loadFile(join(STATIC, "setup.html"));
}

async function openMain(): Promise<void> {
  const server = config!.server;
  const gateKey = currentGateKey();
  bridge?.close();
  bridge = new DesktopBridge({ webDir: BUNDLED_WEB, server, ca: config!.ca, gateKey, port: config!.bridgePort ?? DEFAULT_BRIDGE_PORT });
  const localOrigin = await bridge.start();
  const activeBridge = bridge;
  if (!config!.bridgePort && activeBridge.port > 0) {
    config = { ...config!, bridgePort: activeBridge.port };
    void save(config);
  }

  // Inject the per-launch bridge secret exclusively from Electron's network layer (never exposed to page JS).
  session.defaultSession.webRequest.onBeforeSendHeaders(
    { urls: [`${activeBridge.origin}/*`, `${activeBridge.wsOrigin}/*`] },
    (details, callback) => {
      details.requestHeaders[BRIDGE_HEADER] = activeBridge.secret;
      callback({ requestHeaders: details.requestHeaders });
    },
  );
  pin(session.defaultSession, server, config!.ca);
  session.defaultSession.setPermissionRequestHandler((contents, permission, grant) =>
    grant(contents.getURL().startsWith(`${localOrigin}/`) && ["clipboard-sanitized-write", "notifications", "fullscreen"].includes(permission)));
  makeWindow(`${localOrigin}/`);
  const token = unseal(config!.token);
  if (token) connect(token); else watch();
}

function resolveWindowState(saved?: WindowState): WindowState {
  const workArea = screen.getPrimaryDisplay().workArea;
  const rawWidth = Number.isFinite(saved?.width) ? Math.round(saved!.width) : DEFAULT_WIDTH;
  const rawHeight = Number.isFinite(saved?.height) ? Math.round(saved!.height) : DEFAULT_HEIGHT;
  const width = Math.max(MIN_WIDTH, rawWidth);
  const height = Math.max(MIN_HEIGHT, rawHeight);
  const maximized = saved?.maximized === true;
  if (Number.isFinite(saved?.x) && Number.isFinite(saved?.y)) {
    const x = Math.round(saved!.x!), y = Math.round(saved!.y!);
    const minVisX = Math.min(100, width), minVisY = Math.min(60, height);
    const visible = screen.getAllDisplays().some(display => {
      const area = display.workArea;
      const overlapX = Math.min(x + width, area.x + area.width) - Math.max(x, area.x);
      const overlapY = Math.min(y + Math.min(height, 120), area.y + area.height) - Math.max(y, area.y);
      return overlapX >= minVisX && overlapY >= minVisY;
    });
    if (visible) return { x, y, width, height, maximized };
  }
  return {
    width: Math.min(width, Math.max(MIN_WIDTH, workArea.width)),
    height: Math.min(height, Math.max(MIN_HEIGHT, workArea.height)),
    maximized,
  };
}

function captureWindowState(target: BrowserWindow | null): WindowState | null {
  if (!target || target.isDestroyed() || target.isMinimized()) return null;
  const normal = target.getNormalBounds();
  return {
    x: Math.round(normal.x),
    y: Math.round(normal.y),
    width: Math.max(MIN_WIDTH, Math.round(normal.width)),
    height: Math.max(MIN_HEIGHT, Math.round(normal.height)),
    maximized: target.isMaximized(),
  };
}

function sameWindowState(a?: WindowState, b?: WindowState): boolean {
  return a?.x === b?.x && a?.y === b?.y && a?.width === b?.width && a?.height === b?.height && !!a?.maximized === !!b?.maximized;
}

function persistWindowState(immediate = false): void {
  if (!config) return;
  const captured = trackingWindow ? captureWindowState(win) : null;
  const changed = !!captured && !sameWindowState(config.window, captured);
  if (changed) config = { ...config, window: captured };
  if (immediate) {
    const hadPending = windowStateTimer !== null;
    if (windowStateTimer) { clearTimeout(windowStateTimer); windowStateTimer = null; }
    if (changed || hadPending) {
      try { saveSync(config); } catch { /* best-effort flush on exit */ }
    }
    return;
  }
  if (!changed) return;
  if (windowStateTimer) clearTimeout(windowStateTimer);
  windowStateTimer = setTimeout(() => {
    windowStateTimer = null;
    if (config) void save(config);
  }, 300);
}

function remake(): void {
  if (!win) return;
  const state = captureWindowState(win) ?? config?.window, shown = win.isVisible(), url = win.webContents.getURL() || `${pageOrigin()}/`;
  trackingWindow = false;
  win.destroy(); win = null;
  makeWindow(url, state, shown);
}

function makeWindow(url: string, overrideState?: WindowState, shown = true): void {
  frameless = CAN_FRAME && config?.pageFrame === true; heard = false; trackingWindow = false;
  const initial = resolveWindowState(overrideState ?? config?.window);
  win = new BrowserWindow({
    width: initial.width, height: initial.height,
    ...(initial.x !== undefined && initial.y !== undefined ? { x: initial.x, y: initial.y } : {}),
    minWidth: MIN_WIDTH, minHeight: MIN_HEIGHT, show: false, icon: ICON, title: "Jarvy", autoHideMenuBar: true,
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#111113" : "#ffffff",
    ...(frameless ? { titleBarStyle: "hidden" as const, titleBarOverlay: { color: config!.frame?.background ?? (nativeTheme.shouldUseDarkColors ? "#282c34" : "#fcfdfe"),
      symbolColor: config!.frame?.symbol ?? (nativeTheme.shouldUseDarkColors ? "#b9c3d1" : "#5b6472"), height: config!.frame?.height ?? TITLEBAR } } : {}),
    webPreferences: { preload: join(__dirname, "preload.js"), contextIsolation: true, sandbox: true, nodeIntegration: false, spellcheck: false } });
  const mine = win;
  mine.once("ready-to-show", () => {
    if (win !== mine) return;
    if (shown) {
      if (initial.maximized) mine.maximize();
      mine.show();
    }
    trackingWindow = true;
  });
  const onGeometry = () => { if (win === mine && trackingWindow) persistWindowState(false); };
  mine.on("resize", onGeometry);
  mine.on("move", onGeometry);
  mine.on("maximize", onGeometry);
  mine.on("unmaximize", onGeometry);
  win.webContents.on("did-finish-load", () => {
    heard = false;
    if (frameless) setTimeout(() => { if (win === mine && frameless && !heard && config) { config = { ...config, pageFrame: false }; void save(config); remake(); } }, 8000);
  });
  const outside = (target: string) => !pageOrigin() || !target.startsWith(`${pageOrigin()}/`);
  win.webContents.on("will-navigate", (event, target) => { if (outside(target)) { event.preventDefault(); external(target); } });
  win.webContents.setWindowOpenHandler(({ url: target }) => { if (outside(target)) { external(target); return { action: "deny" }; } return { action: "allow" }; });
  win.webContents.on("before-input-event", (event, input) => {
    if (input.type !== "keyDown") return;
    const key = input.key.toLowerCase(), command = process.platform === "darwin" ? input.meta : input.control;
    if (key !== "f5" && !(command && key === "r")) return;
    event.preventDefault();
    if (input.shift) win?.webContents.reloadIgnoringCache(); else win?.webContents.reload();
  });
  win.on("close", event => {
    if (quitting) return;
    if (win === mine && trackingWindow) persistWindowState(false);
    event.preventDefault(); win?.hide();
    if (!config?.closeHint && Notification.isSupported()) {
      new Notification({ title: say("stillRunning"), body: say("stillRunningBody"), icon: ICON }).show();
      config = { ...config!, closeHint: true }; void save(config);
    }
  });
  void win.loadURL(url);
}
function external(url: string): void { if (/^https?:\/\//i.test(url)) void shell.openExternal(url); }
function show(): void {
  const target = win ?? setup;
  if (!target) return;
  if (target.isMinimized()) target.restore();
  target.show(); target.focus();
}

function watch(): void {
  if (watching) return;
  report({ state: "signin" });
  watching = setInterval(() => void register(false), 3000);
}
async function register(again: boolean): Promise<void> {
  if (!config || !bridge || (!again && config.token && unseal(config.token))) return;
  const ses = session.defaultSession, base = bridge.origin, bridgeAuth = { [BRIDGE_HEADER]: bridge.secret };
  try {
    const me = await ses.fetch(`${base}/api/me`, { credentials: "include", headers: bridgeAuth });
    if (me.status !== 200) { if (again) { show(); watch(); } return; }
    if (watching) { clearInterval(watching); watching = null; }
    const created = await ses.fetch(`${base}/api/environments/devices`, { method: "POST", credentials: "include",
      headers: { "Content-Type": "application/json", Origin: base, ...bridgeAuth }, body: JSON.stringify({ name: hostname() }) });
    if (created.status !== 201) throw new Error(`HTTP ${created.status}: ${(await created.text()).slice(0, 200)}`);
    const { device, token } = await created.json() as { device?: { id?: string }; token: string };
    config = { ...config, token: seal(token), ...(device?.id ? { deviceId: device.id } : {}) };
    await save(config);
    if (Notification.isSupported()) new Notification({ title: say("registered"), body: say("registeredBody"), icon: ICON }).show();
    connect(token);
  } catch (error) {
    if (Notification.isSupported()) new Notification({ title: say("registerFailed", { reason: error instanceof Error ? error.message : String(error) }), icon: ICON }).show();
  }
}

function connect(token: string): void {
  connector?.stop();
  connector = new Connector({
    server: config!.server, token, trust: { ca: config!.ca, gateKey: currentGateKey() }, cache: join(app.getPath("userData"), "daemon"),
    client: `desktop-${JARVY_VERSION}`, capabilities: [], log: text => console.error(text),
    onStatus: next => {
      report(next);
      if (next.state === "online" && next.id && config && config.deviceId !== next.id) {
        config = { ...config, deviceId: next.id }; void save(config);
      }
      if (next.state === "unpaired") { config = { ...config!, token: undefined, deviceId: undefined }; void save(config); connector = null; }
    },
  });
  if (paused) connector.setPaused(true);
  connector.start();
}
function setPaused(next: boolean): void { paused = next; connector?.setPaused(next); report(status); }
function report(next: Status | { state: "signin" }): void { status = next; tray?.show(status, paused); }

async function change(): Promise<void> {
  const answer = await dialog.showMessageBox({ type: "question", title: say("changeTitle"), message: say("changeTitle"), detail: say("changeBody"),
    buttons: [say("changeConfirm"), say("cancel")], defaultId: 1, cancelId: 1 });
  if (answer.response !== 0) return;
  connector?.stop(); connector = null;
  bridge?.close(); bridge = null;
  session.defaultSession.webRequest.onBeforeSendHeaders(null);
  if (watching) { clearInterval(watching); watching = null; }
  config = null; await save({ server: "", ca: null }).catch(() => {});
  await session.defaultSession.clearStorageData();
  quitting = true; win?.destroy(); win = null; quitting = false;
  report({ state: "signin" });
  openSetup();
}
