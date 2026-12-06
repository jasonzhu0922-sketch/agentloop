import type { AdminRouterHttpContext } from "../contracts.ts";
import { json, readJson } from "../shared/http-support.ts";

export async function handleAdminRoutes({ request, response, url, principal, options }: AdminRouterHttpContext): Promise<void> {
  if (!options.platformAdmin) return json(response, 503, { error: "platform_admin_unavailable" });
  const result = await options.platformAdmin(principal, request.method, url.pathname + url.search, request.method === "POST" ? await readJson(request) : undefined, request.headers.authorization);
  return json(response, 200, result);
}
