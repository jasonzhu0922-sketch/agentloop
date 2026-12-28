#!/usr/bin/env node
// Read-only search probe. Credentials come only from the calling environment.
import { createHash, createHmac, randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";

export function buildBwsHeaders(body, url, accessKey, secretKey, date = new Date().toUTCString(), nonce = randomUUID()) {
  const md5 = createHash("md5").update(body, "utf8").digest("base64");
  const canonical = [md5, "application/json", date, nonce, new URL(url).pathname].join("\n");
  const signature = createHmac("sha256", secretKey).update(canonical, "utf8").digest("base64");
  return {
    "Content-Type": "application/json", charset: "utf-8", "Content-MD5": md5,
    "X-Date": date, SignatureNonce: nonce, Version: "V1.0",
    SignatureMethod: "HMAC-SHA256", SignatureVersion: "V1.0",
    Authorization: `BWS ${accessKey}:${signature}`,
  };
}

export async function probeBochaBws(env = process.env, query = "中国宝武") {
  const accessKey = env.BOCHA_API_KEY?.trim(), secretKey = env.BOCHA_SECRET_KEY?.trim();
  if (!accessKey || !secretKey || /[\r\n]/.test(accessKey + secretKey)) throw new Error("BOCHA_API_KEY and BOCHA_SECRET_KEY are required and must be single-line values");
  const base = (env.BOCHA_BASE_URL || "https://bws.baocloud.cn").replace(/\/+$/, "");
  const endpoint = (env.BOCHA_ENDPOINT || "/uss/apisearch").replace(/^\/+/, "");
  const url = new URL(`${base}/${endpoint}`);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) throw new Error("Use an HTTPS endpoint without URL credentials, query parameters or fragments");
  if (typeof query !== "string" || !query.trim() || query.length > 512) throw new Error("Query must contain 1 to 512 characters");
  // This is the minimal request verified against the gateway. count is limited locally.
  const body = JSON.stringify({ query: query.trim() });
  const headers = buildBwsHeaders(body, url, accessKey, secretKey);
  const signature = headers.Authorization.slice(headers.Authorization.indexOf(":") + 1);
  const secrets = [headers.Authorization, accessKey, secretKey, signature];
  const redact = text => secrets.reduce((value, secret) => value.split(secret).join("[REDACTED]"), String(text));
  const start = Date.now();
  const response = await fetch(url, { method: "POST", headers, body, redirect: "error", signal: AbortSignal.timeout(30000) });
  // Bound response allocation, including responses with no Content-Length.
  const chunks = []; let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.byteLength;
    if (size > 2000000) throw new Error("Search response exceeds the 2 MB probe limit");
    chunks.push(chunk);
  }
  let payload;
  try { payload = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw new Error(`Search returned HTTP ${response.status} with a non-JSON response`); }
  if (!response.ok || String(payload?.code) !== "200") {
    const code = redact(payload?.code ?? payload?.error_code ?? "unknown").slice(0,80);
    // Do not forward backend messages: gateways can reflect headers or request details.
    throw new Error(`Search failed: HTTP ${response.status}, business code ${code}`);
  }
  const items = payload.result?.searchResults;
  if (!Array.isArray(items)) throw new Error("Successful response is missing result.searchResults");
  const summary = {
    endpoint: url.href, httpStatus: response.status, businessCode: payload.code,
    elapsedMs: Date.now() - start, responseBytes: size, upstreamResultCount: items.length,
    results: items.slice(0,3).map(item => ({ title: String(item.title ?? ""), url: String(item.url ?? ""), snippetCharacters: String(item.snippet ?? "").length })),
  };
  return JSON.parse(redact(JSON.stringify(summary)));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { console.log(JSON.stringify(await probeBochaBws(process.env, process.argv.slice(2).join(" ") || "中国宝武"), null, 2)); }
  catch (error) {
    // Avoid exposing transport error details or credentials through CLI diagnostics.
    const message = error instanceof Error && /^(BOCHA_|Use an HTTPS|Query must|Search )/.test(error.message) ? error.message : "Search transport failed";
    console.error(message); process.exitCode = 1;
  }
}
