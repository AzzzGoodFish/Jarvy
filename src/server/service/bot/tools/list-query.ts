import { randomUUID } from "node:crypto";
import { Type } from "typebox";
import type { Workspace } from "../contracts.js";

/** Reusable Web-API-style filtering, pagination, and file-export schema fields shared across list tools. */
export const ListQueryFields = {
  query: Type.Optional(Type.String({ minLength: 1, maxLength: 100, description: "Optional case-insensitive keyword filter" })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100, description: "Max items to return per page (1-100)" })),
  offset: Type.Optional(Type.Integer({ minimum: 0, description: "0-based item offset for pagination" })),
  to_file: Type.Optional(Type.Boolean({ description: "Write full filtered result as JSON to temp/ and return only its path and metadata" })),
};

export interface PageResult<T> {
  items: T[];
  total: number;
  hasMore: boolean;
  nextOffset?: number;
}

/** Slices a list by offset/limit and an optional serialized UTF-8 byte budget (stopping on item boundaries, always
 * returning at least one item when the slice is non-empty). */
export function paginateList<T>(
  all: readonly T[],
  options: { offset?: number; limit?: number; defaultLimit: number; maxBytes?: number },
): PageResult<T> {
  const total = all.length;
  const start = Math.max(0, Math.floor(options.offset ?? 0));
  const limit = Math.max(1, Math.min(100, Math.floor(options.limit ?? options.defaultLimit)));
  if (start >= total) return { items: [], total, hasMore: false };

  const sliceEnd = Math.min(total, start + limit);
  const maxBytes = options.maxBytes;
  const items: T[] = [];
  let usedBytes = 2; // JSON array brackets

  for (let i = start; i < sliceEnd; i++) {
    const item = all[i]!;
    if (maxBytes !== undefined) {
      const itemBytes = Buffer.byteLength(JSON.stringify(item), "utf8") + (items.length > 0 ? 1 : 0);
      if (items.length > 0 && usedBytes + itemBytes > maxBytes) break;
      usedBytes += itemBytes;
    }
    items.push(item);
  }

  const next = start + items.length;
  const hasMore = next < total;
  return { items, total, hasMore, ...(hasMore ? { nextOffset: next } : {}) };
}

/** Writes a JSON payload to the Bot's `temp/` directory and returns a compact reference for `read` or `bash`. */
export async function exportJsonToTempFile(
  workspace: Workspace,
  prefix: string,
  payload: unknown,
  count: number,
  signal?: AbortSignal,
): Promise<{ path: string; count: number; bytes: number }> {
  const content = `${JSON.stringify(payload, null, 2)}\n`;
  const name = `${prefix}-${randomUUID().slice(0, 8)}.json`;
  const path = await workspace.writeTempFile(name, content, signal);
  return { path, count, bytes: Buffer.byteLength(content, "utf8") };
}
