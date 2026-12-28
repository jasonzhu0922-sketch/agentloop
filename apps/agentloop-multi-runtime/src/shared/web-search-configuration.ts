import { parseWebSearchConfiguration, effectiveSearchAuth, DEFAULT_SEARCH_REQUEST, DEFAULT_SEARCH_RESPONSE,
  type WebSearchConfiguration, type WebSearchResponse } from "@zhujun/agentloop";

/** Materialize HTTP defaults once. Authentication never selects body or response semantics. */
export function canonicalWebSearchConnection(value: unknown): WebSearchConfiguration {
  const c = parseWebSearchConfiguration(value);
  if (!c.searchEndpoint) return c;
  return { ...c, searchAuth: effectiveSearchAuth(c),
    searchRequest: c.searchRequest?.method === "GET" ? c.searchRequest
      : { ...DEFAULT_SEARCH_REQUEST, ...c.searchRequest },
    searchResponse: c.searchResponse ?? DEFAULT_SEARCH_RESPONSE };
}

/** Explicit, one-time conversion only; the runtime parser rejects searchProvider. */
export function migrateLegacyWebSearch(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid_legacy_search_configuration");
  const { searchProvider, enabled, ...raw } = value as Record<string, any>;
  if (searchProvider === undefined) return { enabled, ...raw };
  if (!["bocha", "bocha-bws", "custom", "baidu", "bing"].includes(searchProvider)) throw new Error("invalid_legacy_search_provider");
  if (!raw.searchEndpoint) return { enabled, ...raw, searchEngine: searchProvider === "bing" ? "bing" : "baidu", searchAuth: { kind: "none" } };
  const query = { binding: "query" }, count = { binding: "numResults" };
  const body = searchProvider === "bocha-bws" ? { query } : searchProvider === "bocha"
    ? { query, count, freshness: "noLimit", summary: true } : searchProvider === "custom"
    ? { query, count } : { query, count, numResults: count, num_results: count, max_results: count };
  const response: WebSearchResponse = searchProvider === "bocha-bws"
    ? { itemsPointer: "/result/searchResults", titlePointer: "/title", urlPointer: "/url", snippetPointer: "/snippet", success: { pointer: "/code", equals: "200" }, errorMessagePointer: "/message" }
    : searchProvider === "bocha"
      ? { itemsPointer: "/data/webPages/value", titlePointer: "/name", urlPointer: "/url", snippetPointer: "/snippet" }
      : DEFAULT_SEARCH_RESPONSE;
  return { enabled, ...raw, searchAuth: raw.searchAuth ?? { kind: searchProvider === "bocha-bws" ? "bws-hmac-sha256" : "bearer" },
    searchRequest: raw.searchRequest?.method === "GET" ? raw.searchRequest : { body, ...raw.searchRequest },
    searchResponse: raw.searchResponse ?? response };
}
