// Built-in Desktop selection. Account settings cannot supply executable paths.
export const registrations = [{
  agentId: "design-agent",
  desktop: {
    iconKey: "zhuque", releaseId: "builtin-v1",
    adapter: "design-agent/runtime/image-mcp.ts",
    // Public connection defaults only. Each account saves its own token and grants.
    mcpPresets: [{
      key: "seektoken-image", displayName: "SeekToken AI 生图",
      url: "https://www.126token.com/v1/mcp", protocolVersion: "2025-06-18",
      timeoutMs: 420000, authKind: "bearer", toolAllowlist: ["generate_image", "get_image"],
      operationCapabilities: [{ toolName: "generate_image", capabilities: [{
        id: "design.generate_image", category: "design", label: "AI 生图", description: "根据视觉简报生成一张图片。",
      }] }],
    }],
    packageModule: async (destination: string) =>
      (await import("../../../agents/design-agent/package.ts")).packageDesignAgent(destination),
  },
}];
