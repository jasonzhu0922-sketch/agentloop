import { PlatformError } from "../../../platform/contracts.ts";
import type { AdminRunQuery, AdminRunTrackingPort, AdminRunReadRepository } from "../ports/runs.ts";
import type { RouterService } from "../../service/router-service.ts";

/** Reads the Router projection; only an explicit detail read contacts one Host. */
export class RunTrackingService implements AdminRunTrackingPort {
  private readonly store: AdminRunReadRepository;
  private readonly router: Pick<RouterService, "assignment">;
  constructor(store: AdminRunReadRepository, router: Pick<RouterService, "assignment">) { this.store = store; this.router = router; }
  list(query: AdminRunQuery) { return this.store.adminRuns(query); }
  async detail(assignmentId: string) {
    const before = (await this.store.adminRuns({ limit: 1, offset: 0 }, assignmentId)).runs[0];
    if (!before) throw new PlatformError("run_not_found", 404);
    // A transport failure does not replace the last observed terminal state.
    const observation = before.remoteRunId ? await this.router.assignment(assignmentId) : undefined;
    const run = (await this.store.adminRuns({ limit: 1, offset: 0 }, assignmentId)).runs[0];
    if (!run) throw new PlatformError("run_not_found", 404);
    return { run, runtimeReachable: !!observation?.run && observation.run.remoteRunId === before.remoteRunId };
  }
}

export function parseAdminRunQuery(url: URL): AdminRunQuery {
  const integer = (key: string, fallback: number, max: number) => {
    const raw = url.searchParams.get(key);
    const value = raw === null ? fallback : Number(raw);
    if ((raw !== null && !/^\d+$/.test(raw)) || !Number.isSafeInteger(value) || value < (key === "limit" ? 1 : 0) || value > max) throw new PlatformError("invalid_run_query", 400);
    return value;
  };
  const text = (key: string) => {
    const value = url.searchParams.get(key)?.trim();
    if (value && value.length > 254) throw new PlatformError("invalid_run_query", 400);
    return value || undefined;
  };
  const status = text("status");
  if (status && !["reserved", "accepted", "completed", "failed", "cancelled", "unknown", "expired"].includes(status)) throw new PlatformError("invalid_run_query", 400);
  return { limit: integer("limit", 25, 100), offset: integer("offset", 0, 1_000_000), query: text("q"), status, runtimeId: text("runtimeId"), modelKey: text("modelKey") };
}
