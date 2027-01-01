export interface AdminRuntimeNode {
  instances?: import("../../ports/control-plane-contracts.ts").RuntimeHeartbeat["instances"];
  runSettings?: import("../../../shared/run-settings-contracts.ts").ActiveRunSettings;
  id: string;
  endpoint: string;
  status: "ready" | "draining" | "offline";
  heartbeatStatus: "ready" | "draining" | "offline";
  lastHeartbeatAt: number | null;
  activeRunCount: number | null;
  queuedRunCount: number | null;
  maxConcurrentRuns: number;
}
export interface PlatformOperationsPort {
  runtimeNodes: readonly AdminRuntimeNode[];
  observedAt: number;
}
