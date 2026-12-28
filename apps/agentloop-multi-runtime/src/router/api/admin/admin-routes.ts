import type { AdminRouterHttpContext } from "../contracts.ts";
import { json, readJson } from "../shared/http-support.ts";

export async function handleAdminRoutes({ request, response, url, principal, options }: AdminRouterHttpContext): Promise<void> {
  if (!options.platformAdmin) return json(response, 503, { error: "platform_admin_unavailable" });
  const result = await options.platformAdmin(principal, request.method, url.pathname + url.search, request.method === "POST" ? await readJson(request, url.pathname === "/v1/platform/admin/skill-drafts" ? 128 * 1024 * 1024 : 36 * 1024 * 1024) : undefined, request.headers.authorization);
  return json(response, 200, result);
}
