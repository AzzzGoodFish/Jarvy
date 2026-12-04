import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { SecretAccess } from "../../shared/secret.js";
import { isToolMedia, type ToolDefinition } from "../../shared/tools.js";
import type { WorkspaceTool } from "../tools/workspace-types.js";

const DEFAULT_PROTOCOL_VERSION = "2025-11-25";
const MAX_BODY_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_INLINE_BYTES = 8 * 1024;
const SPILL_PREVIEW_BYTES = 7_000;
const TOKEN_HEX_RE = /^[0-9a-f]{64}$/;

export interface McpToolObserver {
  onStart?(event: { toolCallId: string; name: string; args: unknown }): void;
  onEnd?(event: { toolCallId: string; name: string; output: string; failed: boolean }): void;
}

export interface McpBridgeRegistration {
  readonly botId: string;
  /** Platform gateway tools (e.g. `chat`). */
  readonly tools: readonly ToolDefinition[];
  /** Engine-neutral workspace tools (`bash`, `bash_job`, `read`, `write`, `edit`). */
  readonly workspaceTools: readonly WorkspaceTool[];
  /** Optional secret access for masking gateway args and all tool outputs/errors. */
  readonly secrets?: SecretAccess;
  /** Optional observer for live tool execution events. */
  readonly observer?: McpToolObserver;
  /** Optional fallback spillover writer saving oversized masked outputs to Bot workspace `temp/` (returns Bot-readable path). */
  readonly spillOutput?: (toolName: string, content: string, signal?: AbortSignal) => Promise<string | null>;
  /** Max UTF-8 bytes returned inline before spilling to `spillOutput` (defaults to 8 KB when `spillOutput` is set). */
  readonly maxInlineBytes?: number;
}

export interface McpBridgeLease {
  readonly token: string;
  /** Capability URL (`http://127.0.0.1:<port>/mcp/<token>`) for CLIs configured by URL alone (e.g. `agy`). */
  readonly url: string;
  /** Standard endpoint (`http://127.0.0.1:<port>/mcp`) for CLIs passing `Authorization: Bearer <token>`. */
  readonly bearerUrl: string;
  /** Enables `tools/call` for an active turn and binds its abort signal. */
  beginTurn(signal?: AbortSignal): void;
  /** Disables `tools/call` after a turn and aborts any lingering tool executions from that turn. */
  endTurn(): void;
  /** Permanently revokes the token and aborts any in-flight tool executions. */
  revoke(): void;
}

interface LeaseEntry {
  readonly tokenBuf: Buffer;
  readonly botId: string;
  readonly platformTools: ReadonlyMap<string, ToolDefinition>;
  readonly workspaceTools: ReadonlyMap<string, WorkspaceTool>;
  readonly catalog: readonly McpListedTool[];
  readonly secrets?: SecretAccess;
  readonly observer?: McpToolObserver;
  readonly spillOutput?: (toolName: string, content: string, signal?: AbortSignal) => Promise<string | null>;
  readonly maxInlineBytes: number;
  turnActive: boolean;
  turnAbort: AbortController | null;
  detachExternalAbort?: () => void;
}

interface McpListedTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

interface McpContentBlock {
  type: "text" | "image";
  text?: string;
  data?: string;
  mimeType?: string;
}

/** Shared loopback-only Streamable HTTP MCP bridge exposing a Bot's `chat` gateway and workspace tools
 * to external CLI agent backends (`agy`, etc.) with per-session 256-bit tokens and per-turn execution gates. */
export class JarvyMcpBridge {
  private server: Server | null = null;
  private starting: Promise<number> | null = null;
  private boundPort: number | null = null;
  private closed = false;
  private readonly leases = new Map<string, LeaseEntry>();

  constructor(private readonly serverVersion = "0.1.0") {}

  get port(): number | null { return this.boundPort; }

  /** Lazily starts the loopback HTTP listener (`127.0.0.1:0`) and returns its bound port. */
  async ensureStarted(): Promise<number> {
    if (this.closed) throw new Error("MCP bridge is closed");
    if (this.boundPort !== null) return this.boundPort;
    if (!this.starting) {
      this.starting = new Promise<number>((resolve, reject) => {
        const srv = createServer((req, res) => { void this.handleHttp(req, res); });
        srv.once("error", error => {
          this.starting = null;
          reject(error);
        });
        srv.listen(0, "127.0.0.1", () => {
          const addr = srv.address() as AddressInfo;
          this.server = srv;
          this.boundPort = addr.port;
          resolve(addr.port);
        });
      });
    }
    return this.starting;
  }

  /** Registers an isolated MCP endpoint lease for one Bot session. */
  async register(registration: McpBridgeRegistration): Promise<McpBridgeLease> {
    const port = await this.ensureStarted();
    const token = randomBytes(32).toString("hex");
    const tokenHash = hashToken(token);

    const platformTools = new Map<string, ToolDefinition>();
    const workspaceMap = new Map<string, WorkspaceTool>();
    const catalog: McpListedTool[] = [];

    for (const tool of registration.tools) {
      platformTools.set(tool.name, tool);
      catalog.push({ name: tool.name, description: tool.description, inputSchema: normalizeSchema(tool.parameters) });
    }
    for (const tool of registration.workspaceTools) {
      workspaceMap.set(tool.name, tool);
      catalog.push({ name: tool.name, description: tool.description, inputSchema: normalizeSchema(tool.parameters) });
    }

    const entry: LeaseEntry = {
      tokenBuf: Buffer.from(token, "utf8"),
      botId: registration.botId,
      platformTools,
      workspaceTools: workspaceMap,
      catalog,
      secrets: registration.secrets,
      observer: registration.observer,
      spillOutput: registration.spillOutput,
      maxInlineBytes: Math.max(1024, registration.maxInlineBytes ?? DEFAULT_MAX_INLINE_BYTES),
      turnActive: false,
      turnAbort: null,
    };
    this.leases.set(tokenHash, entry);

    const endTurn = () => {
      entry.turnActive = false;
      entry.detachExternalAbort?.();
      entry.detachExternalAbort = undefined;
      if (entry.turnAbort) {
        entry.turnAbort.abort();
        entry.turnAbort = null;
      }
    };

    const beginTurn = (signal?: AbortSignal) => {
      endTurn();
      const controller = new AbortController();
      if (signal) {
        if (signal.aborted) {
          controller.abort();
        } else {
          const onAbort = () => controller.abort();
          signal.addEventListener("abort", onAbort, { once: true });
          entry.detachExternalAbort = () => signal.removeEventListener("abort", onAbort);
        }
      }
      entry.turnAbort = controller;
      entry.turnActive = true;
    };

    const revoke = () => {
      endTurn();
      this.leases.delete(tokenHash);
    };

    return {
      token,
      url: `http://127.0.0.1:${port}/mcp/${token}`,
      bearerUrl: `http://127.0.0.1:${port}/mcp`,
      beginTurn,
      endTurn,
      revoke,
    };
  }

  /** Revokes all active leases and shuts down the loopback HTTP server. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const entry of this.leases.values()) {
      entry.turnActive = false;
      entry.detachExternalAbort?.();
      entry.turnAbort?.abort();
      entry.turnAbort = null;
    }
    this.leases.clear();
    const srv = this.server;
    this.server = null;
    this.boundPort = null;
    this.starting = null;
    if (!srv) return;
    srv.closeAllConnections?.();
    await new Promise<void>(resolve => srv.close(() => resolve()));
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.isLoopbackHost(req.headers.host)) {
      res.writeHead(403, { "Content-Type": "text/plain" }).end("Forbidden host");
      return;
    }
    const lease = this.authenticate(req);
    if (!lease) {
      res.writeHead(401, { "Content-Type": "text/plain" }).end("Unauthorized");
      return;
    }
    if (req.method === "GET") {
      // Streamable HTTP spec: 405 tells the client this server does not offer an unsolicited SSE stream.
      res.writeHead(405, { Allow: "POST, DELETE" }).end();
      return;
    }
    if (req.method === "DELETE") {
      res.writeHead(204).end();
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405, { Allow: "POST, DELETE" }).end();
      return;
    }

    let rawBody: string;
    try {
      rawBody = await readBody(req, MAX_BODY_BYTES);
    } catch (error) {
      const tooLarge = error instanceof BodyTooLargeError;
      res.writeHead(tooLarge ? 413 : 400, { "Content-Type": "text/plain" }).end(tooLarge ? "Payload too large" : "Bad request");
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      sendJsonRpc(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      return;
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      sendJsonRpc(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } });
      return;
    }

    const msg = parsed as JsonRpcRequest;
    // JSON-RPC notification (no `id` field): acknowledge with 202 Accepted and no body.
    if (msg.id === undefined) {
      res.writeHead(202).end();
      return;
    }

    const reqAbort = new AbortController();
    res.on("close", () => { if (!res.writableEnded) reqAbort.abort(); });

    try {
      const response = await this.dispatch(lease, msg, reqAbort.signal);
      if (!res.writableEnded) sendJsonRpc(res, 200, response);
    } catch (error) {
      if (!res.writableEnded) {
        const message = maskText(error instanceof Error ? error.message : String(error), lease.secrets);
        sendJsonRpc(res, 200, { jsonrpc: "2.0", id: msg.id ?? null, error: { code: -32603, message } });
      }
    }
  }

  private async dispatch(lease: LeaseEntry, msg: JsonRpcRequest, reqSignal: AbortSignal): Promise<Record<string, unknown>> {
    const id = msg.id ?? null;
    switch (msg.method) {
      case "initialize": {
        const requested = typeof msg.params?.protocolVersion === "string" ? msg.params.protocolVersion : DEFAULT_PROTOCOL_VERSION;
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: requested,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: "jarvy", version: this.serverVersion },
          },
        };
      }
      case "ping":
        return { jsonrpc: "2.0", id, result: {} };
      case "tools/list":
        return { jsonrpc: "2.0", id, result: { tools: lease.catalog } };
      case "tools/call":
        return this.handleToolCall(lease, id, msg.params ?? {}, reqSignal);
      default:
        return { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${String(msg.method ?? "")}` } };
    }
  }

  private async handleToolCall(
    lease: LeaseEntry,
    id: string | number | null,
    params: Record<string, unknown>,
    reqSignal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const name = typeof params.name === "string" ? params.name : "";
    const rawArgs = params.arguments ?? {};
    const platform = lease.platformTools.get(name);
    const workspace = lease.workspaceTools.get(name);
    if (!platform && !workspace) {
      return { jsonrpc: "2.0", id, error: { code: -32602, message: `Unknown tool: ${name}` } };
    }
    if (!lease.turnActive || !lease.turnAbort) {
      return { jsonrpc: "2.0", id, error: { code: -32001, message: "No active turn for this session" } };
    }

    const toolCallId = `mcp-${id ?? "0"}-${randomUUID().slice(0, 6)}`;
    const combined = combineSignals(lease.turnAbort.signal, reqSignal);
    lease.observer?.onStart?.({ toolCallId, name, args: rawArgs });
    try {
      if (platform) {
        const maskedArgs = lease.secrets ? lease.secrets.masker().maskDeep(rawArgs) : rawArgs;
        const output = await platform.execute(maskedArgs, { toolCallId, signal: combined.signal });
        const content = await applySpillLimit(lease, name, formatPlatformOutput(output, lease.secrets), combined.signal);
        const summary = textSummary(content);
        lease.observer?.onEnd?.({ toolCallId, name, output: summary, failed: false });
        return { jsonrpc: "2.0", id, result: { content } };
      }
      const prepared = workspace!.prepareArguments ? workspace!.prepareArguments(rawArgs) : rawArgs;
      const result = await workspace!.execute(prepared, { toolCallId, signal: combined.signal });
      const text = maskText(result.text, lease.secrets);
      const rawContent: McpContentBlock[] = [
        { type: "text", text },
        ...(result.images ?? []).map(img => ({ type: "image" as const, data: img.data, mimeType: img.mimeType })),
      ];
      const content = await applySpillLimit(lease, name, rawContent, combined.signal);
      lease.observer?.onEnd?.({ toolCallId, name, output: textSummary(content), failed: Boolean(result.isError) });
      return {
        jsonrpc: "2.0",
        id,
        result: { content, ...(result.isError ? { isError: true } : {}) },
      };
    } catch (error) {
      const message = maskText(error instanceof Error ? error.message : String(error), lease.secrets);
      lease.observer?.onEnd?.({ toolCallId, name, output: message, failed: true });
      return {
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: message }], isError: true },
      };
    } finally {
      combined.dispose();
    }
  }

  private isLoopbackHost(hostHeader: string | undefined): boolean {
    if (!hostHeader || this.boundPort === null) return false;
    const lower = hostHeader.toLowerCase();
    return lower === `127.0.0.1:${this.boundPort}`
      || lower === `localhost:${this.boundPort}`
      || lower === `[::1]:${this.boundPort}`;
  }

  private authenticate(req: IncomingMessage): LeaseEntry | null {
    const pathname = (req.url ?? "/").split("?")[0]!;
    let token: string | null = null;
    if (pathname === "/mcp") {
      const auth = req.headers.authorization;
      if (typeof auth === "string" && auth.startsWith("Bearer ")) token = auth.slice(7).trim();
    } else if (pathname.startsWith("/mcp/")) {
      const rest = pathname.slice(5);
      if (!rest.includes("/")) token = rest;
    }
    if (!token || !TOKEN_HEX_RE.test(token)) return null;
    const entry = this.leases.get(hashToken(token));
    if (!entry) return null;
    const candidate = Buffer.from(token, "utf8");
    if (candidate.length !== entry.tokenBuf.length || !timingSafeEqual(candidate, entry.tokenBuf)) return null;
    return entry;
  }
}

class BodyTooLargeError extends Error {}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function normalizeSchema(schema: unknown): Record<string, unknown> {
  try {
    const plain = JSON.parse(JSON.stringify(schema)) as Record<string, unknown>;
    if (plain && typeof plain === "object" && !Array.isArray(plain) && plain.type === "object") return plain;
  } catch { /* fall through */ }
  return { type: "object", properties: {} };
}

function maskText(text: string, secrets?: SecretAccess): string {
  const masker = secrets?.masker();
  return !masker || masker.empty ? text : masker.mask(text);
}

function formatPlatformOutput(output: unknown, secrets?: SecretAccess): McpContentBlock[] {
  if (isToolMedia(output)) {
    return [
      { type: "text", text: maskText(output.text, secrets) },
      ...output.images.map(img => ({ type: "image" as const, data: img.data, mimeType: img.mimeType })),
    ];
  }
  const raw = typeof output === "string" ? output : JSON.stringify(output);
  return [{ type: "text", text: maskText(raw, secrets) }];
}

function textSummary(content: readonly McpContentBlock[]): string {
  return content.map(block => block.type === "text" ? (block.text ?? "") : "[image]").filter(Boolean).join("\n");
}

function sliceUtf8Prefix(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
  const cut = buf.subarray(0, end).toString("utf8");
  const lastNewline = cut.lastIndexOf("\n");
  return lastNewline > cut.length * 0.6 ? cut.slice(0, lastNewline) : cut;
}

async function applySpillLimit(lease: LeaseEntry, toolName: string, content: McpContentBlock[], signal: AbortSignal): Promise<McpContentBlock[]> {
  if (!lease.spillOutput || toolName === "read") return content;
  const out: McpContentBlock[] = [];
  for (const block of content) {
    if (block.type !== "text" || !block.text) { out.push(block); continue; }
    const totalBytes = Buffer.byteLength(block.text, "utf8");
    if (totalBytes <= lease.maxInlineBytes) { out.push(block); continue; }
    const path = await lease.spillOutput(toolName, block.text, signal).catch(() => null);
    if (!path) { out.push(block); continue; }
    const preview = sliceUtf8Prefix(block.text, Math.min(SPILL_PREVIEW_BYTES, lease.maxInlineBytes - 512));
    const shownBytes = Buffer.byteLength(preview, "utf8");
    out.push({
      type: "text",
      text: `${preview}\n\n[Output truncated: showing first ${shownBytes} of ${totalBytes} bytes. Full output saved to ${path} — use read(path="${path}", offset=1, limit=200) to inspect.]`,
    });
  }
  return out;
}

function combineSignals(a: AbortSignal, b: AbortSignal): { signal: AbortSignal; dispose: () => void } {
  const controller = new AbortController();
  if (a.aborted || b.aborted) {
    controller.abort();
    return { signal: controller.signal, dispose: () => {} };
  }
  const onAbort = () => controller.abort();
  a.addEventListener("abort", onAbort, { once: true });
  b.addEventListener("abort", onAbort, { once: true });
  return {
    signal: controller.signal,
    dispose: () => {
      a.removeEventListener("abort", onAbort);
      b.removeEventListener("abort", onAbort);
    },
  };
}

function readBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let failed = false;
    req.on("data", (chunk: Buffer) => {
      if (failed) return;
      total += chunk.length;
      if (total > maxBytes) {
        failed = true;
        reject(new BodyTooLargeError("Payload too large"));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => { if (!failed) resolve(Buffer.concat(chunks).toString("utf8")); });
    req.on("error", err => { if (!failed) { failed = true; reject(err); } });
  });
}

function sendJsonRpc(res: ServerResponse, status: number, payload: Record<string, unknown>): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(body, "utf8"),
  });
  res.end(body);
}
