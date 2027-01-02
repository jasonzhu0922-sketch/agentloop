import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { AppError, type RuntimePersistence } from "@zhujun/agentloop";
import { imageApiBase, type ImageConnection } from "../../shared/model-catalog-contracts.ts";
import type { RuntimeDispatchEnvelope } from "../../shared/contracts.ts";

import { bindImageAction, fail, maxBytes } from "../../../../../agents/design-agent/runtime/image-action.ts";

export function imageOwner(envelope: RuntimeDispatchEnvelope) {
  if (!envelope.subject?.userId || !envelope.subject.tenantId || !envelope.conversationId) return [];
  return [envelope.subject.tenantId, envelope.subject.userId, envelope.conversationId, envelope.assignmentId];
}

// Only deployments explicitly bound to the HTTP model catalog use this transport.
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
interface Input {
  state: RuntimePersistence;
  runtimeId: string;
  envelope: RuntimeDispatchEnvelope;
  runId: string;
  actor: string;
  actionId?: string;
  connection: ImageConnection;
  prompt: string;
  signal: AbortSignal;
  authorize: () => Promise<ImageConnection>;
}

const fingerprint = (c: ImageConnection) => digest([c.protocol, imageApiBase(c), c.model, c.apiKey]);

export async function imageJob(input: Input) {
  const { signal, connection, prompt } = input;
  const binding = await bindImageAction({ ...input, ownership:imageOwner(input.envelope), identity: connection.protocol === "seektoken-jobs" ? fingerprint(connection) : undefined });
  if (!binding) return;
  const { id, first, remember } = binding;
  const path = "/jobs/" + id;
  const base = imageApiBase(connection);
  let requestId = binding.requestId, warning: string | undefined;
  const stop = (code: Parameters<typeof fail>[0], status?: number): never => fail(code, id, status, requestId);
  const check = async () => {
    const current = await input.authorize().catch(() => stop("unauthorized"));
    if (fingerprint(current) !== fingerprint(connection)) stop("conflict");
  };
  const wait = () => delay(3000, undefined, { signal });
  // POST is attempted only by the writer of the durable UUID. All recovery is read-only.
  async function send(suffix: string, headers: Record<string, string> = {}, body?: string) {
    signal.throwIfAborted();
    await check();
    const response = await fetch(base + suffix, {
      method: body ? "POST" : "GET", redirect: "error",
      headers: { authorization: "Bearer " + connection.apiKey, ...headers }, body,
      signal: AbortSignal.any([signal, AbortSignal.timeout(suffix.endsWith("/content") ? 90000 : 30000)]),
    }).catch(() => undefined);
    if (!response || response.ok) return response;
    await response.body?.cancel().catch(() => {});
    const status = response.status;
    if (status === 401 || status === 403) stop("unauthorized", status);
    if (status === 409) {
      if (body) await remember({ conflict: true });
      stop("conflict", status);
    }
    if (status === 410) stop("expired", status);
    if (status === 404) stop("uncertain", status);
    if (status === 408 || status === 429 || status >= 500) return;
    stop("failed", status);
  }
  async function readReceipt(response?: Response) {
    if (!response?.body) return;
    const chunks: Uint8Array[] = [];
    let length = 0;
    try {
      for await (const chunk of response.body) {
        if ((length += chunk.length) > 65536) stop("invalid");
        chunks.push(chunk);
      }
    } catch (error) {
      if (error instanceof AppError) throw error;
      return;
    }
    let job: unknown;
    try { job = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { return; }
    return validateReceipt(job);
  }
  async function validateReceipt(value: unknown) {
    if (!value || typeof value !== "object") return stop("invalid");
    const job = value as Record<string, unknown>;
    if (job?.id !== id || job.service !== "image") stop("invalid");
    if (typeof job.request_id === "string" && /^req_[a-f0-9]{16}$/.test(job.request_id)) {
      if (requestId && job.request_id !== requestId) stop("invalid");
      if (!requestId) await remember({ requestId: job.request_id });
      requestId = job.request_id;
    }
    if (job.warning === "stream_incomplete_check_usage") warning = job.warning;
    return job;
  }
  async function submit() {
    return readReceipt(await send("/services/image",
      { "Content-Type": "application/json", "Idempotency-Key": id }, JSON.stringify({ model: connection.model, prompt })));
  }
  async function download(size: number, hash: string) {
    const bytes = Buffer.alloc(size);
    const etag = '"' + hash + '"';
    let offset = 0;
    for (let attempt = 0; attempt < 5 && offset < size; attempt++) {
      if (attempt) await wait();
      const response = await send(path + "/content", offset ? { Range: "bytes=" + offset + "-", "If-Range": etag } : {});
      if (!response?.body) continue;
      if (response.status === 200) offset = 0;
      else if (response.status !== 206 || !offset || response.headers.get("content-range") !==
        "bytes " + offset + "-" + (size - 1) + "/" + size || response.headers.get("etag") !== etag) stop("corrupt");
      if (response.headers.get("content-type")?.split(";")[0] !== "image/png") stop("corrupt");
      try {
        for await (const chunk of response.body) {
          if (offset + chunk.length > size) stop("corrupt");
          bytes.set(chunk, offset);
          offset += chunk.length;
        }
      } catch (error) {
        if (error instanceof AppError) throw error;
        signal.throwIfAborted();
      }
    }
    if (offset !== size || createHash("sha256").update(bytes).digest("hex") !== hash) stop("corrupt");
    await check();
    return new Response(bytes, { headers: { "content-type": "image/png" } });
  }
  try {
    let receipt = first ? await submit() : undefined;
    for (;;) {
      if (!receipt) receipt = await readReceipt(await send(path));
      switch (receipt?.status) {
        case "completed": case "partial": {
          const { size, sha256, content_url, mime_type } = receipt;
          if (content_url !== "/v1" + path + "/content" || mime_type !== "image/png" ||
            typeof size !== "number" || !Number.isSafeInteger(size) || size < 1 || size > maxBytes || typeof sha256 !== "string" || !/^[a-f0-9]{64}$/.test(sha256)) return stop("invalid");
          const response = await download(size, sha256);
          return { response, model: connection.model, job: { id, status: receipt.status,
            ...(requestId && { request_id: requestId }), ...(warning && { warning }) } };
        }
        case "expired": case "deleted": return stop("expired");
        case "failed": return stop("failed");
        case "uncertain": return stop("uncertain");
        case undefined: if (receipt) return stop("invalid"); break;
        case "running": break;
        default: return stop("invalid");
      }
      await wait();
      receipt = undefined;
    }
  } catch (error) {
    if (error instanceof AppError) throw error;
    return stop("interrupted");
  }
}
