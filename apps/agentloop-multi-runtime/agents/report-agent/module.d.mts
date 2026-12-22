import type { ModelAdapter, ModelInvocation } from "@zhujun/agentloop";

export function reportPlanningInvocation(invocation: ModelInvocation): ModelInvocation;
export function wrapReportModel(model: ModelAdapter): ModelAdapter;

declare const reportAgentModule: import("../../src/platform/agent-module.ts").AgentModule;

export default reportAgentModule;
