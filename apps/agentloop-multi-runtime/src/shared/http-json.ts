import type { IncomingMessage } from "node:http";
/** Bounded JSON ingress. Drain excess bytes without retaining attacker-controlled bodies. */
export async function readBoundedJson(request: IncomingMessage, maximumBytes: number): Promise<unknown> {
  const chunks: Buffer[] = []; let bytes = 0;
  for await (const chunk of request) { bytes += chunk.length; if (bytes <= maximumBytes) chunks.push(Buffer.from(chunk)); }
  if (bytes > maximumBytes) throw Object.assign(new Error("request_body_too_large"), { statusCode: 413 });
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { throw Object.assign(new Error("request_json_invalid"), { statusCode: 400 }); }
}
