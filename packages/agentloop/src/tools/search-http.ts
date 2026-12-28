import { createHash, createHmac, randomUUID } from "node:crypto";
import { badRequest } from "../shared/errors.ts";

type Scalar = string | number | boolean | null;
export type WebSearchTemplate = Scalar | { readonly binding: "query" | "numResults" }
  | readonly WebSearchTemplate[] | { readonly [key: string]: WebSearchTemplate };
export type WebSearchAuth = { readonly kind: "none" | "bearer" | "bws-hmac-sha256" }
  | { readonly kind: "api_key_header" | "query_parameter"; readonly name: string };
export interface WebSearchRequest {
  readonly method?: "GET" | "POST";
  readonly headers?: Readonly<Record<string, string>>;
  readonly query?: Readonly<Record<string, Scalar | { readonly binding: "query" | "numResults" }>>;
  readonly body?: Readonly<Record<string, WebSearchTemplate>>;
  readonly timeoutMs?: number;
}
export interface WebSearchResponse {
  readonly itemsPointer: string;
  readonly titlePointer?: string;
  readonly urlPointer: string;
  readonly snippetPointer?: string;
  readonly success?: { readonly pointer: string; readonly equals: Scalar };
  readonly errorMessagePointer?: string;
}
/** One connection definition, shared by HTTP execution and application configuration. */
export interface WebSearchConfiguration {
  /** Used only when no HTTP endpoint is configured. */
  readonly searchEngine?: "baidu" | "bing";
  readonly searchEndpoint?: string;
  readonly searchApiKey?: string;
  readonly searchSecretKey?: string;
  readonly searchAuth?: WebSearchAuth;
  readonly searchRequest?: WebSearchRequest;
  readonly searchResponse?: WebSearchResponse;
}
export const DEFAULT_SEARCH_REQUEST: WebSearchRequest = { method: "POST", body: { query: { binding: "query" }, count: { binding: "numResults" } } };
export const DEFAULT_SEARCH_RESPONSE: WebSearchResponse = { itemsPointer: "/results", titlePointer: "/title", urlPointer: "/url", snippetPointer: "/snippet" };
const fields = ["searchEngine", "searchEndpoint", "searchApiKey", "searchSecretKey", "searchAuth", "searchRequest", "searchResponse"];
const protectedHeaders = new Set(["authorization", "cookie", "proxy-authorization", "host", "content-length", "connection",
  "transfer-encoding", "content-md5", "x-date", "signaturenonce", "version", "signaturemethod", "signatureversion"]);
const record = (v: unknown): v is Record<string, any> => v !== null && typeof v === "object" && !Array.isArray(v);
function check(ok: unknown, path: string): asserts ok { if (!ok) throw badRequest(`Invalid search configuration: ${path}`); }
function only(v: Record<string, any>, names: readonly string[], path: string) { check(Object.keys(v).every(k => names.includes(k)), path); }
function scalar(v: unknown): v is Scalar { return v === null || typeof v === "string" || typeof v === "boolean" || typeof v === "number" && Number.isFinite(v); }
function pointer(v: unknown, path: string) { check(typeof v === "string" && v.length <= 2000 && (v === "" || v.startsWith("/")) && !/~(?:[^01]|$)/.test(v), path); }
function template(v: unknown, path: string, depth = 0): void {
  check(depth <= 12, path);
  if (scalar(v)) return;
  if (Array.isArray(v)) { check(v.length <= 100, path); v.forEach((x, i) => template(x, `${path}/${i}`, depth + 1)); return; }
  check(record(v), path);
  check(Object.keys(v).length <= 100, path);
  if (Object.hasOwn(v, "binding")) { only(v, ["binding"], path); check(["query", "numResults"].includes(v.binding), path + "/binding"); return; }
  for (const [k, x] of Object.entries(v)) template(x, path + "/" + k, depth + 1);
}
function bindsQuery(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(bindsQuery);
  return record(value) && (value.binding === "query" || Object.values(value).some(bindsQuery));
}
export function effectiveSearchAuth(config: WebSearchConfiguration): WebSearchAuth {
  return config.searchAuth ?? { kind: config.searchApiKey ? "bearer" : "none" };
}
export function parseWebSearchConfiguration(value: unknown): WebSearchConfiguration {
  check(record(value), "root"); only(value, fields, "root");
  check(JSON.stringify(value).length <= 64000, "size");
  const c = structuredClone(value) as WebSearchConfiguration;
  if (c.searchEngine !== undefined) check(["baidu", "bing"].includes(c.searchEngine), "searchEngine");
  if (typeof c.searchEndpoint === "string") {
    const endpoint = c.searchEndpoint.trim();
    if (endpoint) (c as { searchEndpoint: string }).searchEndpoint = endpoint;
    else delete (c as { searchEndpoint?: string }).searchEndpoint;
  }
  if (c.searchEndpoint !== undefined) {
    let u: URL; try { u = new URL(c.searchEndpoint); } catch { throw badRequest("Invalid search configuration: searchEndpoint"); }
    check(c.searchEndpoint.length <= 4096 && ["https:", "http:"].includes(u.protocol) && !u.username && !u.password && !u.search && !u.hash, "searchEndpoint");
    (c as { searchEndpoint: string }).searchEndpoint = u.href;
  }
  for (const key of ["searchApiKey", "searchSecretKey"] as const) {
    const v = c[key]; if (v !== undefined) check(typeof v === "string" && v.length <= 4096 && !/[\r\n]/.test(v), key);
  }
  if (c.searchAuth !== undefined) {
    check(record(c.searchAuth), "searchAuth");
    const a = c.searchAuth; only(a, ["kind", ...(["api_key_header", "query_parameter"].includes(a.kind) ? ["name"] : [])], "searchAuth");
    check(["none", "bearer", "api_key_header", "query_parameter", "bws-hmac-sha256"].includes(a.kind), "searchAuth/kind");
    if (a.kind === "api_key_header" || a.kind === "query_parameter") check(typeof a.name === "string" && /^[a-zA-Z0-9_-]{1,100}$/.test(a.name) && !protectedHeaders.has(a.name.toLowerCase()), "searchAuth/name");
  }
  const auth = effectiveSearchAuth(c);
  if (c.searchEngine !== undefined) check(!c.searchEndpoint, "searchEngine/http_endpoint_conflict");
  if (auth.kind === "bws-hmac-sha256" && c.searchEndpoint) check(new URL(c.searchEndpoint).protocol === "https:", "searchEndpoint/https_required");
  if (c.searchSecretKey) check(auth.kind === "bws-hmac-sha256", "searchSecretKey/auth");
  if (c.searchRequest !== undefined) {
    const r = c.searchRequest; check(record(r), "searchRequest"); only(r, ["method", "headers", "query", "body", "timeoutMs"], "searchRequest");
    if (r.method !== undefined) check(["GET", "POST"].includes(r.method), "searchRequest/method");
    if (r.timeoutMs !== undefined) check(Number.isSafeInteger(r.timeoutMs) && r.timeoutMs >= 1000 && r.timeoutMs <= 120000, "searchRequest/timeoutMs");
    if (r.headers !== undefined) {
      check(record(r.headers) && Object.keys(r.headers).length <= 32, "searchRequest/headers");
      const names = new Set<string>();
      for (const [k, v] of Object.entries(r.headers)) {
        const name = k.toLowerCase();
        check(/^[a-zA-Z0-9!#$%&'*+.^_`|~-]+$/.test(k) && !protectedHeaders.has(name) && !names.has(name)
          && typeof v === "string" && v.length <= 4096 && !/[\r\n\u0000]/.test(v), "searchRequest/headers/" + k);
        names.add(name);
        if (auth.kind === "api_key_header") check(name !== auth.name.toLowerCase(), "searchRequest/headers/auth_conflict");
        if (name === "content-type") check(v === "application/json", "searchRequest/headers/content-type");
      }
    }
    if (r.query !== undefined) {
      check(record(r.query) && Object.keys(r.query).length <= 100, "searchRequest/query");
      for (const [k, v] of Object.entries(r.query)) {
        check(k.length > 0 && k.length <= 200, "searchRequest/query/name"); template(v, "searchRequest/query/" + k);
        check(scalar(v) || record(v) && Object.hasOwn(v, "binding"), "searchRequest/query/" + k);
        if (auth.kind === "query_parameter") check(k !== auth.name, "searchRequest/query/auth_conflict");
      }
    }
    if (r.body !== undefined) { check(record(r.body), "searchRequest/body"); template(r.body, "searchRequest/body"); }
    if (r.method === "GET") check(r.body === undefined, "searchRequest/body/get");
    if (r.method === "GET" || r.body !== undefined) check(bindsQuery(r.query) || bindsQuery(r.body), "searchRequest/query_binding_required");
    if (auth.kind === "bws-hmac-sha256") check((r.method ?? "POST") === "POST" && !Object.keys(r.query ?? {}).length, "searchRequest/bws_requires_post_without_query");
  }
  if (c.searchResponse !== undefined) {
    const r = c.searchResponse; check(record(r), "searchResponse"); only(r, ["itemsPointer", "titlePointer", "urlPointer", "snippetPointer", "success", "errorMessagePointer"], "searchResponse");
    pointer(r.itemsPointer, "searchResponse/itemsPointer"); pointer(r.urlPointer, "searchResponse/urlPointer");
    for (const k of ["titlePointer", "snippetPointer", "errorMessagePointer"] as const) if (r[k] !== undefined) pointer(r[k], "searchResponse/" + k);
    if (r.success !== undefined) { check(record(r.success), "searchResponse/success"); only(r.success, ["pointer", "equals"], "searchResponse/success"); pointer(r.success.pointer, "searchResponse/success/pointer"); check(Object.hasOwn(r.success, "equals") && scalar(r.success.equals), "searchResponse/success/equals"); }
  }
  return c;
}
/** Pick only connection fields from broader WebToolsOptions, without a second schema. */
export function webSearchConfigurationFromOptions(options: WebSearchConfiguration): WebSearchConfiguration {
  return parseWebSearchConfiguration(Object.fromEntries(fields.filter(k => (options as any)[k] !== undefined).map(k => [k, (options as any)[k]])));
}
export function assertSearchCredentials(c: WebSearchConfiguration): void {
  const auth = effectiveSearchAuth(c);
  if (!c.searchEndpoint) { check(auth.kind === "none" && !c.searchRequest && !c.searchResponse && !c.searchApiKey && !c.searchSecretKey, "searchEndpoint/required"); return; }
  if (auth.kind !== "none") check(!!c.searchApiKey?.trim(), "searchApiKey/required");
  if (auth.kind === "bws-hmac-sha256") check(!!c.searchSecretKey?.trim(), "searchSecretKey/required");
}
function resolveTemplate(value: WebSearchTemplate, query: string, count: number): unknown {
  if (scalar(value)) return value;
  if (Array.isArray(value)) return value.map(x => resolveTemplate(x, query, count));
  if (Object.hasOwn(value, "binding")) return (value as { binding: string }).binding === "query" ? query : count;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolveTemplate(v, query, count)]));
}
export function prepareHttpSearch(query: string, count: number, c: WebSearchConfiguration) {
  const endpoint = c.searchEndpoint!;
  const url = new URL(endpoint), r = c.searchRequest, auth = effectiveSearchAuth(c);
  // Public API callers without a key may use an unauthenticated endpoint.
  if (c.searchAuth) assertSearchCredentials(c);
  const fallback = { query, count };
  const method = r?.method ?? "POST";
  const body = method === "POST" ? JSON.stringify(r?.body === undefined ? fallback : resolveTemplate(r.body, query, count)) : undefined;
  for (const [key, value] of Object.entries(r?.query ?? {})) url.searchParams.set(key, String(resolveTemplate(value, query, count)));
  const headers = new Headers(r?.headers);
  headers.set("Content-Type", "application/json");
  const secrets = [c.searchApiKey, c.searchSecretKey].filter((v): v is string => !!v);
  if (auth.kind === "bearer" && c.searchApiKey) headers.set("Authorization", `Bearer ${c.searchApiKey}`);
  if (auth.kind === "api_key_header") headers.set(auth.name, c.searchApiKey!);
  if (auth.kind === "query_parameter") url.searchParams.set(auth.name, c.searchApiKey!);
  if (auth.kind === "bws-hmac-sha256") {
    const md5 = createHash("md5").update(body!, "utf8").digest("base64"), date = new Date().toUTCString(), nonce = randomUUID();
    const signature = createHmac("sha256", c.searchSecretKey!).update([md5, "application/json", date, nonce, url.pathname].join("\n"), "utf8").digest("base64");
    for (const [k, v] of Object.entries({ charset: "utf-8", "Content-MD5": md5, "X-Date": date, SignatureNonce: nonce,
      Version: "V1.0", SignatureMethod: "HMAC-SHA256", SignatureVersion: "V1.0", Authorization: `BWS ${c.searchApiKey}:${signature}` })) headers.set(k, v);
    secrets.push(signature);
  }
  if (headers.has("Authorization")) secrets.push(headers.get("Authorization")!);
  // Static header values can also contain credentials; never reflect them in errors.
  secrets.push(...Object.values(r?.headers ?? {}));
  return { url: url.href, method, headers, body, secrets };
}
function at(value: unknown, path: string): unknown {
  if (path === "") return value;
  for (const raw of path.slice(1).split("/")) {
    const key = raw.replace(/~1/g, "/").replace(/~0/g, "~");
    if (!record(value) && !Array.isArray(value) || !Object.hasOwn(value as object, key)) return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}
export function redactSearchError(value: string, secrets: readonly string[]): string {
  let out = value;
  for (const secret of [...secrets].filter(Boolean).sort((a,b) => b.length - a.length)) {
    for (const encoded of new Set([secret, encodeURIComponent(secret), JSON.stringify(secret).slice(1,-1)])) out = out.split(encoded).join("[REDACTED]");
  }
  return out.replace(/\b(?:Bearer|BWS)\s+[^\s,;]+/gi, "Authorization [REDACTED]").replace(/https?:\/\/[^\s]+/gi, "[URL]").replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0,500);
}
export function normalizeHttpSearchPayload(payload: unknown, count: number, c: WebSearchConfiguration = {}, strict = true, secrets: readonly string[] = []): Array<{ title: string; url: string; snippet: string }> {
  const mapping = c.searchResponse;
  const fail = (message: string): never => { throw badRequest(redactSearchError(message, secrets)); };
  if (strict && mapping?.success && at(payload, mapping.success.pointer) !== mapping.success.equals) {
    const message = mapping.errorMessagePointer ? at(payload, mapping.errorMessagePointer) : undefined;
    fail("Search endpoint business status failed" + (typeof message === "string" ? ": " + message : ""));
  }
  if (strict && !mapping?.success && record(payload)) {
    if (payload.error || payload.error_code || Object.hasOwn(payload, "code") && ![200, "200"].includes(payload.code))
      fail("Search endpoint business status failed" + (typeof payload.message === "string" ? ": " + payload.message : ""));
  }
  let source: unknown;
  if (mapping) source = at(payload, mapping.itemsPointer);
  else if (record(payload)) {
    source = payload.results;
    if (source === undefined) source = record(payload.web) ? payload.web.results : payload.web;
    if (source === undefined) source = payload.organic_results;
    if (source === undefined && record(payload.data)) { source = payload.data.web ?? payload.data.webPages; if (record(source)) source = source.value; }
  }
  if (!Array.isArray(source)) { if (strict) fail("Search response is missing the configured results array"); return []; }
  const results: Array<{ title: string; url: string; snippet: string }> = [];
  for (const item of source.slice(0, count)) {
    if (!record(item)) { if (strict) fail("Search result item must be an object"); continue; }
    const title = mapping ? (mapping.titlePointer === undefined ? "" : at(item, mapping.titlePointer)) : item.title ?? item.name ?? "";
    const url = mapping ? at(item, mapping.urlPointer) : item.url ?? item.link;
    const snippet = mapping ? (mapping.snippetPointer === undefined ? "" : at(item, mapping.snippetPointer)) : item.snippet ?? item.content ?? item.summary ?? "";
    if (strict && (typeof url !== "string" || !/^https?:\/\//i.test(url) || typeof title !== "string" || typeof snippet !== "string")) fail("Search result fields do not match the configured mapping");
    results.push({ title: typeof title === "string" ? title.slice(0,120) : "", url: typeof url === "string" ? url : "", snippet: typeof snippet === "string" ? snippet.slice(0,300) : "" });
  }
  return results;
}
