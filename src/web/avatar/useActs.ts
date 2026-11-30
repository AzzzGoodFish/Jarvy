import { useEffect, useRef } from "react";
import type { Persona } from "./acts";
import type { NpcDriver } from "./npc/view";

const reduced = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
const LONG_TURN_MS = 20_000;

/** The real-cat acts that answer what happens (A86):
 * - User sends a message → `listen` (perked ears, slight hop)
 * - Waking up from `sleep` → `stretch` (energized cat stretch!)
 * - Starting work from rest → `pounce` (cat butt-wiggle crouch & leap into work)
 * - Turn completes → long turn plays `stretch` / `purr`; normal turn plays `joy` / `dance` / `purr` */
export function useActs(persona: Persona, npc: NpcDriver, chatId: string | null, lastMine: string | undefined) {
  const heard = useRef<{ chat: string | null; id?: string } | null>(null);
  useEffect(() => {
    const before = heard.current;
    heard.current = { chat: chatId, id: lastMine };
    if (!before || before.chat !== chatId || !lastMine || lastMine === before.id) return;
    if (!reduced()) persona.play("listen", performance.now());
  }, [lastMine, chatId]);

  const prevMotion = useRef(npc.motion);
  const busy = useRef(false);
  useEffect(() => {
    const before = prevMotion.current;
    prevMotion.current = npc.motion;
    if (reduced()) return;
    if (npc.motion === "idle" || npc.motion === "sleep") {
      busy.current = false;
      // Waking from sleep into idle: cozy energized stretch!
      if (before === "sleep" && npc.motion === "idle") persona.play("stretch", performance.now(), true);
      return;
    }
    // Starting a turn after rest: playful real-cat pounce wind-up!
    if (!busy.current) {
      busy.current = true;
      persona.play("pounce", performance.now(), true);
    }
  }, [npc.motion]);

  const finished = useRef<number | null>(null);
  useEffect(() => {
    const done = npc.view.done;
    if (!done || finished.current === npc.view.startedAt) return;
    finished.current = npc.view.startedAt;
    if (done.outcome !== "completed" || reduced()) return;
    const pool = done.ms > LONG_TURN_MS
      ? (["stretch", "purr"] as const)
      : (["joy", "dance", "purr"] as const);
    persona.play(pool[Math.floor(Math.random() * pool.length)]!, performance.now());
  }, [npc.view.done, npc.view.startedAt]);
}
