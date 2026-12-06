/** Synthetic extension example. No Router/Kernel business branch is required. */
export default {
  manifest: { schema: "agentloop.agentManifest/v1", agentId: "third-example", displayName: "第三模块示例", description: "通用平台接入示例", capabilities: [] },
  prepare() {
    return {
      runOptions: { systemPrompt: "这是合成示例模块。只回答用户当前问题；没有业务数据连接，不声称访问过企业系统。" },
      selectSkills: async () => [],
    };
  },
};
