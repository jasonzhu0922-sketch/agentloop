import { readBoundedJson } from "../../../shared/http-json.ts";
import type { RuntimeRunEvent, RuntimeRunStatus } from "../../../shared/contracts.ts";
import type { RouterTaskApi } from "../contracts.ts";
export async function readJson(request: import("node:http").IncomingMessage, maxBytes = 36 * 1024 * 1024): Promise<unknown> {
  return readBoundedJson(request, maxBytes);
}

export function sessionResponse(session: import("../../identity/service.ts").IdentitySession) {
  return { token: session.token, expiresAt: session.expiresAt, user: { id: session.principal.userId, email: session.principal.email }, tenant: { id: session.principal.tenantId } };
}

export function identityFromHeaders(tenantHeader: string | string[] | undefined, userHeader: string | string[] | undefined): { readonly tenantId: string; readonly ownerUserId: string } {
  return {
    tenantId: stringValue(headerString(tenantHeader), "x-tenant-id"),
    ownerUserId: stringValue(headerString(userHeader), "x-user-id"),
  };
}

export function stringValue(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) throw new TypeError(`${field} must be a non-empty string`);
  return value;
}

export function stringArray(value: unknown, field: string): readonly string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || item.length === 0)) {
    throw new TypeError(`${field} must be an array of non-empty strings`);
  }
  return value;
}

export function optionalString(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  return stringValue(value, "mediaType");
}

export function base64(value: unknown, field: string): Buffer {
  if (typeof value !== "string" || value.length === 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value) || value.length % 4 !== 0) {
    throw new TypeError(`${field} must be base64`);
  }
  return Buffer.from(value, "base64");
}

export function nonNegativeInteger(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new TypeError(`${field} must be a non-negative integer`);
  return value;
}

export function positiveInteger(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) throw new TypeError(`${field} must be a positive integer`);
  return value;
}

export function pageInteger(value: string | null, field: string, fallback: number, minimum: number, maximum: number): number {
  if (value === null) return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new TypeError(`${field} must be an integer between ${minimum} and ${maximum}`);
  }
  return parsed;
}

export function runtimeStatus(value: unknown): "ready" | "draining" | "offline" {
  if (value === "ready" || value === "draining" || value === "offline") return value;
  throw new TypeError("status must be ready, draining, or offline");
}

export function record(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new TypeError(`${label} must be an object`);
  return value as Record<string, unknown>;
}

export function headerString(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

export function json(response: import("node:http").ServerResponse, status: number, body: unknown): void {
  response.statusCode = status;
  response.setHeader("content-type", "application/json; charset=utf-8");
  response.end(body === undefined ? "" : JSON.stringify(body));
}

export function setCors(response: import("node:http").ServerResponse, origin: string | undefined, allowedOrigin: string | undefined): void {
  if (origin !== undefined && webOriginMatches(origin, allowedOrigin)) {
    response.setHeader("access-control-allow-origin", origin);
    response.setHeader("access-control-allow-headers", "content-type, authorization");
    response.setHeader("access-control-allow-methods", "GET, POST, PATCH, DELETE, OPTIONS");
  }
}

/** Permit only the explicitly configured development origins, never a reflected wildcard. */
export function webOriginMatches(origin: string, configuredOrigins: string | undefined): boolean {
  return configuredOrigins?.split(",").map((item) => item.trim()).includes(origin) ?? false;
}

/** A plain assignment endpoint has exactly one path segment after `assignments`. */
export function assignmentIdFromPath(pathname: string): string | undefined {
  const match = pathname.match(/^\/v1\/assignments\/([^/]+)$/);
  return match === null ? undefined : decodeURIComponent(match[1]);
}

/**
 * Project Router events through a closure rather than extracting the method.
 * Persistent router methods use `this` to reach their durable stores.
 */
export function bindRouterEvents(router: Pick<RouterTaskApi, "events">): (assignmentId: string, afterSeq: number) => Promise<{ readonly assignment: { readonly tenantId: string; readonly ownerUserId: string }; readonly events: readonly RuntimeRunEvent[] } | undefined> {
  if (router.events === undefined) throw new TypeError("events_not_configured");
  return (assignmentId, afterSeq) => router.events!(assignmentId, afterSeq);
}

export function streamEvents(
  request: import("node:http").IncomingMessage,
  response: import("node:http").ServerResponse,
  events: (assignmentId: string, afterSeq: number) => Promise<{ readonly assignment: { readonly tenantId: string; readonly ownerUserId: string }; readonly events: readonly RuntimeRunEvent[] } | undefined>,
  assignmentId: string,
  initialEvents: readonly RuntimeRunEvent[],
  afterSeq = 0,
  readRun?: (assignmentId: string) => Promise<RuntimeRunStatus | undefined>,
): void {
  response.statusCode = 200;
  response.setHeader("content-type", "text/event-stream; charset=utf-8");
  response.setHeader("cache-control", "no-cache, no-transform");
  response.setHeader("connection", "keep-alive");
  response.flushHeaders();
  let cursor = afterSeq;
  let closed = false;
  let polling = false;
  let lastStatusCheck = 0;
  let timer: ReturnType<typeof setInterval> | undefined;
  const stop = () => {
    if (closed) return;
    closed = true;
    if (timer !== undefined) clearInterval(timer);
  };
  const writable = () => !closed && !response.destroyed && !response.writableEnded;
  const write = (chunk: string): boolean => {
    if (!writable()) {
      stop();
      return false;
    }
    response.write(chunk);
    return true;
  };
  const end = () => {
    stop();
    if (!response.destroyed && !response.writableEnded) response.end();
  };
  const emit = (events: readonly RuntimeRunEvent[]) => {
    for (const event of events) {
      if (event.seq <= cursor) continue;
      cursor = Math.max(cursor, event.seq);
      if (!write(`id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)) return;
    }
  };
  // `close` is asynchronous relative to `end()` and a socket error can occur
  // without a clean close. Both must stop this response's poller immediately.
  response.on("close", stop);
  response.on("error", stop);
  emit(initialEvents);
  if (closed) return;
  timer = setInterval(() => {
    if (closed || polling) return;
    polling = true;
    void events(assignmentId, cursor)
      .then(async (projection) => {
        if (!writable()) return;
        if (projection === undefined) {
          if (write("event: stream.error\ndata: {\"error\":\"assignment_not_found\"}\n\n")) end();
          return;
        }
        emit(projection.events);
        if (projection.events.length === 0 && readRun !== undefined && Date.now() - lastStatusCheck >= 5_000) {
          lastStatusCheck = Date.now();
          const run = await readRun(assignmentId);
          if (!writable()) return;
          if (run !== undefined && ["completed", "failed", "cancelled"].includes(run.status)) {
            // Snapshot is explicitly not a fabricated durable event or sequence.
            if (write(`event: run.snapshot\ndata: ${JSON.stringify({ run })}\n\n`)) end();
            return;
          }
        }
        write(": keepalive\n\n");
      })
      .catch((error) => {
        write(`event: stream.error\ndata: ${JSON.stringify({ error: error instanceof Error ? error.message : String(error) })}\n\n`);
      }).finally(() => { polling = false; });
  }, 1_000);
  // An HTTP GET request is complete as soon as its headers have been read;
  // `request.close` therefore does not describe the lifetime of this SSE
  // response.  Closing the poller there leaves the browser with only the
  // initial events (often just `run.started`).  The response owns the stream,
  // so release it only when that connection actually closes.
}
