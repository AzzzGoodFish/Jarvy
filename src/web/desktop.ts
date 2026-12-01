import { useEffect, useRef, useState } from "react";
import type { Chat, ChatMessage, Member } from "../contract/chat";
import type { JarvyDesktop, JarvyMobile, MobileUpdateStatus } from "../contract/desktop";
import { t } from "./i18n";

/** The desktop client's calls (A96), when the page runs inside it; undefined in a browser. */
export const desktop = (): JarvyDesktop | undefined => (window as unknown as { jarvyDesktop?: JarvyDesktop }).jarvyDesktop;

/** The Android mobile shell's bridge (`window.jarvyMobile`), when running inside Jarvy Mobile; undefined elsewhere. */
export const mobile = (): JarvyMobile | undefined => (window as unknown as { jarvyMobile?: JarvyMobile }).jarvyMobile;

/** Real remote Jarvy server origin (handles Desktop & Mobile local UI bridges where `window.location.origin` is 127.0.0.1). */
export const serverOrigin = (): string => desktop()?.serverOrigin || mobile()?.getServerOrigin?.() || window.location.origin;

/** Registers ordered `[isOpen, close]` pairs invoked by Android's edge-swipe system Back gesture. */
export function useMobileBack(closers: readonly [unknown, () => void][]): void {
  const ref = useRef(closers);
  ref.current = closers;
  useEffect(() => {
    const win = window as unknown as { __jarvyBack?: () => boolean };
    const invoke = () => {
      for (const [open, close] of ref.current) { if (open) { close(); return true; } }
      return false;
    };
    win.__jarvyBack = invoke;
    return () => { if (win.__jarvyBack === invoke) delete win.__jarvyBack; };
  }, []);
}

/** Subscribes to notification tap deep links from either Jarvy Desktop or Jarvy Mobile (`window.__jarvyOpenChat`). */
export function onOpenChatFromShell(handler: (chatId: string) => void): () => void {
  desktop()?.onOpenChat(handler);
  const win = window as unknown as { __jarvyOpenChat?: (chatId: string) => void };
  const invoke = (chatId: string) => { if (chatId) handler(chatId); };
  win.__jarvyOpenChat = invoke;
  return () => { if (win.__jarvyOpenChat === invoke) delete win.__jarvyOpenChat; };
}

function parseMobileUpdate(raw?: string): MobileUpdateStatus | null {
  if (!raw) return null;
  try { return JSON.parse(raw) as MobileUpdateStatus; } catch { return null; }
}

/** Subscribes to Jarvy Mobile's in-app SHA-256 APK updater status. */
export function useMobileUpdate(): MobileUpdateStatus | null {
  const [status, setStatus] = useState<MobileUpdateStatus | null>(() => parseMobileUpdate(mobile()?.getUpdateStatus?.()));
  useEffect(() => {
    if (!mobile()?.getUpdateStatus) return;
    const win = window as unknown as { __jarvyMobileUpdate?: (json: string) => void };
    const onUpdate = (json: string) => { const next = parseMobileUpdate(json); if (next) setStatus(next); };
    win.__jarvyMobileUpdate = onUpdate;
    setStatus(parseMobileUpdate(mobile()?.getUpdateStatus?.()));
    return () => { if (win.__jarvyMobileUpdate === onUpdate) delete win.__jarvyMobileUpdate; };
  }, []);
  return status;
}

/** A new message for you, as a system notification from the desktop client: a DM, or an @ of you, from someone else,
 * while the window isn't in front. The browser shows these through the tab's count only. */
export function notifyDesktop(message: ChatMessage, chat: Chat, me: string, members: readonly Member[]): void {
  const client = desktop();
  if (!client || message.senderId === me || document.hasFocus()) return;
  if (chat.type !== "dm" && !message.mentions.includes(me)) return;
  const sender = members.find(member => member.id === message.senderId)?.name ?? t("desktop.someone");
  // A thread's title is the start of its first message: only its first words fit a notification's title.
  const title = chat.title.length > 32 ? `${chat.title.slice(0, 32)}…` : chat.title;
  const where = chat.type === "dm" ? sender : `${sender} · ${title}`;
  const body = message.content.replace(/\[\[q\d+\]\]/g, "").replace(/\s+/g, " ").trim().slice(0, 200) || t("desktop.attachment");
  client.notify({ title: where, body, chatId: message.chatId });
}

/** Inside the desktop client the window has no system title bar (A96): the interface's own top row is the title bar
 * (styles/desktop.css), with the window's buttons at its right end. In a browser, nothing. */
export function startFrame(): void {
  if (!desktop()?.frameless) return;
  document.documentElement.dataset.desktop = "";
  // Whichever header reaches the window's top right sits beside its buttons: it is marked, to keep clear of them and
  // show the line between. Which one that is changes with the view (a chat, a side panel, followed threads…).
  let queued = false;
  const mark = () => {
    queued = false;
    const edge = window.innerWidth - 2;
    for (const header of document.querySelectorAll<HTMLElement>(HEADERS)) {
      const box = header.getBoundingClientRect(), under = box.width > 0 && box.top < 4 && box.right >= edge;
      if (under !== header.hasAttribute("data-under-controls")) header.toggleAttribute("data-under-controls", under);
    }
  };
  const soon = () => { if (!queued) { queued = true; requestAnimationFrame(mark); } };
  new MutationObserver(soon).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["class", "hidden", "data-pane", "data-view", "data-open"] });
  window.addEventListener("resize", soon);
  soon();
}
const HEADERS = ".ui-column-header";

/** Tells the desktop or mobile shell the page's theme and background colour for native window / status bar chrome. */
export function syncFrame(mode: "light" | "dark"): void {
  const client = desktop();
  const phone = mobile();
  if (!client?.setTheme && !phone?.setTheme) return;
  const style = getComputedStyle(document.documentElement);
  const bg = hex(style.getPropertyValue("--ui-bg-base"));
  if (client?.setTheme) {
    // The buttons stop just above the row's bottom line, so the line runs on under them.
    const height = (parseFloat(style.getPropertyValue("--jv-titlebar")) || 52) - 1;
    client.setTheme(mode, { background: bg, symbol: hex(style.getPropertyValue("--ui-text-secondary")), height });
  }
  if (phone?.setTheme) {
    phone.setTheme(mode, bg);
  }
}
/** A CSS colour (the tokens are oklch) as #rrggbb, which the window's buttons take. */
function hex(color: string): string {
  const canvas = document.createElement("canvas"); canvas.width = canvas.height = 1;
  const context = canvas.getContext("2d");
  if (!context) return "#808080";
  context.fillStyle = color.trim() || "#808080"; context.fillRect(0, 0, 1, 1);
  const [r = 128, g = 128, b = 128] = context.getImageData(0, 0, 1, 1).data;
  return `#${[r, g, b].map(value => value.toString(16).padStart(2, "0")).join("")}`;
}
