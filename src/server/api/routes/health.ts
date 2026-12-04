import { Hono } from "hono";
import type { HealthLogLevel } from "../../../contract/health.js";
import type { HealthService } from "../../service/health.js";
import type { ApiEnv } from "../context.js";

const VALID_LEVELS = new Set<HealthLogLevel>(["info", "warn", "error"]);

/** Authenticated routes for Settings → System Health (`/api/health/*`, A118). */
export function healthRoutes(health: HealthService) {
  const routes = new Hono<ApiEnv>();

  routes.get("/overview", async c => c.json(await health.overview()));

  routes.get("/logs", c => {
    const rawLevel = c.req.query("level")?.trim();
    const level = rawLevel && VALID_LEVELS.has(rawLevel as HealthLogLevel) ? (rawLevel as HealthLogLevel) : undefined;
    const module = c.req.query("module")?.trim() || undefined;
    const q = c.req.query("q")?.trim() || undefined;
    const rawLimit = Number(c.req.query("limit"));
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(200, Math.floor(rawLimit)) : 80;
    const rawBefore = c.req.query("before");
    const beforeNum = rawBefore !== undefined && rawBefore !== "" ? Number(rawBefore) : undefined;
    const before = beforeNum !== undefined && Number.isFinite(beforeNum) ? Math.floor(beforeNum) : undefined;
    return c.json(health.logs({ level, module, q, limit, before }));
  });

  routes.post("/scan-storage", async c => c.json(await health.scanStorage()));

  routes.get("/diagnostics", async c => c.json(await health.diagnosticSnapshot()));

  return routes;
}
