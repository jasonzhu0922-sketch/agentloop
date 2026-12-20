import { IdentityError, authBaseUrl } from "@zhujun/agentloop-identity";

/** Server-only client: service credential never enters browser config or Runtime environments. */
export class AccountUserClient {
  private readonly baseUrl: string;
  private readonly serviceToken: string;
  constructor(baseUrl: string, serviceToken: string) {
    this.baseUrl = authBaseUrl(baseUrl, { allowInternalHttp: true });
    if (serviceToken.length < 32 || serviceToken.length > 512) throw new Error("account_admin_service_token_invalid");
    this.serviceToken = serviceToken;
  }
  async request(method: string | undefined, path: string, body: unknown, authorization?: string): Promise<unknown> {
    const url = new URL(path, "http://platform.local");
    if (!(url.pathname === "/v1/platform/admin/users" || url.pathname.startsWith("/v1/platform/admin/users/")) || !["GET", "POST"].includes(method ?? "")) throw new IdentityError(400, "invalid_account_admin_route");
    return this.send(url.pathname.replace("/v1/platform/admin/users", "/v1/admin/users") + url.search, method!, body, authorization);
  }
  async assertEnabled(subject: { tenantId: string; userId: string }): Promise<void> {
    await this.send("/v1/internal/subjects/authorize", "POST", { tenantId: subject.tenantId, userId: subject.userId });
  }
  async attributes(subject: { tenantId: string; userId: string }): Promise<{ userNumber?: string; email?: string }> {
    const value = await this.send("/v1/internal/subjects/attributes", "POST", subject);
    if (!value || typeof value !== "object" || ("userNumber" in value && typeof value.userNumber !== "string")) throw new IdentityError(502, "account_admin_response_invalid");
    return value as { userNumber?: string; email?: string };
  }
  private async send(path: string, method: string, body?: unknown, authorization?: string) {
    let response: Response;
    try {
      response = await fetch(this.baseUrl + path, { method, redirect: "error", signal: AbortSignal.timeout(10_000),
        headers: { "x-agentloop-account-service-token": this.serviceToken, ...(authorization ? { authorization } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    } catch { throw new IdentityError(503, "account_administration_unavailable"); }
    let value: unknown;
    if (response.status !== 204) {
      const reader = response.body?.getReader(); const chunks: Uint8Array[] = []; let size = 0;
      if (!reader) throw new IdentityError(502, "account_admin_response_invalid");
      try {
        for (;;) { const part = await reader.read(); if (part.done) break; size += part.value.byteLength; if (size > 262_144) throw new Error("size"); chunks.push(part.value); }
        value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch { throw new IdentityError(502, "account_admin_response_invalid"); }
      finally { await reader.cancel().catch(() => {}); }
    }
    if (!response.ok) {
      const code = value && typeof value === "object" && "error" in value ? String(value.error) : "";
      const allowed = ["platform_admin_required", "authentication_required", "session_invalid", "account_disabled_or_unknown", "protected_administrator", "user_not_found", "email_registered", "invalid_email", "invalid_password", "invalid_display_name", "invalid_user_number", "invalid_enabled", "invalid_user_query", "invalid_admin_fields", "user_update_required", "route_not_found"];
      throw new IdentityError(allowed.includes(code) ? response.status : 503, allowed.includes(code) ? code : "account_administration_unavailable");
    }
    return value;
  }
}
