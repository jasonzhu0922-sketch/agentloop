// Trusted build sources and optional Host services. Deployment and grants remain independent.
interface WorkspaceAgent {
  build(destination: string): Promise<{ inventoryPath: string; inventorySha256: string }>;
  services?: () => Promise<typeof import("./design/services.ts")>;
}

export const workspaceAgents: ReadonlyMap<string, WorkspaceAgent> = new Map([
  ["report-agent", {
    build: async path => (await import("../../../../agents/report-agent/package.ts")).packageReportAgent(path),
  }],
  ["design-agent", {
    build: async path => (await import("../../../../agents/design-agent/package.ts")).packageDesignAgent(path),
    services: () => import("./design/services.ts"),
  }],
]);
