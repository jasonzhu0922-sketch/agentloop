import type { RuntimeRunUsage } from "../../../shared/contracts.ts";

export interface AdminRunQuery {
  limit: number; offset: number;
  query?: string; status?: string; runtimeId?: string; modelKey?: string;
}
export interface AdminRunRecord {
  assignmentId: string; remoteRunId?: string; tenantId: string; userId: string;
  conversationId: string; agentId: string; runtimeId: string; runtimeDisplayName?: string;
  requestedModelKey?: string; modelKey?: string;
  input: string; output?: string; status: string;
  errorCode?: string; errorMessage?: string;
  createdAt: number; updatedAt: number; finishedAt?: number; observedAt?: number;
  usage?: RuntimeRunUsage;
}
export interface AdminRunTrackingPort {
  list(query: AdminRunQuery): Promise<{ runs: readonly AdminRunRecord[]; hasMore: boolean; nextOffset?: number }>;
  detail(assignmentId: string): Promise<{ run: AdminRunRecord; runtimeReachable: boolean }>;
}

export interface AdminRunReadRepository {
  adminRuns(query: AdminRunQuery, assignmentId?: string): Promise<{ runs: AdminRunRecord[]; hasMore: boolean; nextOffset?: number }>;
}
