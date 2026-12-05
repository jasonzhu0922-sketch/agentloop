import { createServer, type Server } from "node:http";
import { IdentityError } from "../identity/service.ts";
import { ConversationDispatchInProgressError, ConversationRuntimeBindingError, RuntimeCapacityError } from "../ports/control-plane-contracts.ts";
import type { RouterTaskApi, RouterHttpOptions } from "./contracts.ts";
import { json, setCors, record, readJson, sessionResponse } from "./shared/http-support.ts";
import { handleUserRoutes } from "./user/user-routes.ts";
import { handleAdminRoutes } from "./admin/admin-routes.ts";
import { handleHostRoutes } from "./internal/host-routes.ts";

/** One HTTP transport; explicit audience entrypoints own their routes and authorization. */
export function createRouterHttpServer(router: RouterTaskApi, options: RouterHttpOptions = {}): Server {
  return createServer(async (request, response) => {
    try {
      setCors(response, request.headers.origin, options.webOrigin);
      if (request.method === "OPTIONS") return json(response, 204, undefined);
      const url = new URL(request.url ?? "/", "http://agentloop-router.local");
      if (request.method === "GET" && url.pathname === "/healthz") return json(response, 200, { status: "ok" });
      if (request.method === "POST" && (url.pathname === "/v1/auth/register" || url.pathname === "/v1/auth/login")) {
        if (options.identity === undefined) return json(response, 503, { error: "identity_not_configured" });
        const body = record(await readJson(request), "request body");
        const session = url.pathname.endsWith("register")
          ? await options.identity.register(body.email, body.password)
          : await options.identity.login(body.email, body.password);
        return json(response, url.pathname.endsWith("register") ? 201 : 200, sessionResponse(session));
      }
      const context = { request, response, url, router, options };
      if (url.pathname.startsWith("/v1/internal/")) return await handleHostRoutes(context);
      if (options.identity === undefined) return json(response, 503, { error: "identity_not_configured" });
      const principal = await options.identity.authenticate(request.headers.authorization);
      // Legacy submission helpers still consume headers; only authenticated identity writes them.
      request.headers["x-tenant-id"] = principal.tenantId;
      request.headers["x-user-id"] = principal.userId;
      const authenticated = { ...context, principal };
      if (url.pathname === "/v1/platform/admin" || url.pathname.startsWith("/v1/platform/admin/")) return await handleAdminRoutes(authenticated);
      return await handleUserRoutes(authenticated);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const status = error instanceof IdentityError ? error.status
        : (error as { statusCode?: number }).statusCode ?? (message.includes("capacity") || message.includes("device_unavailable") ? 409 : 400);
      const publicCode = error instanceof IdentityError
        || error instanceof RuntimeCapacityError
        || error instanceof ConversationRuntimeBindingError
        || error instanceof ConversationDispatchInProgressError;
      return json(response, status, {
        error: message,
        ...(publicCode ? { code: error.code } : {}),
      });
    }
  });
}
