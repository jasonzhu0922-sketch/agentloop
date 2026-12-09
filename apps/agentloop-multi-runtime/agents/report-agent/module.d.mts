import type { ModelAdapter, ModelInvocation } from "@zhujun/agentloop";

export function reportPlanningInvocation(invocation: ModelInvocation): ModelInvocation;
export function wrapReportModel(model: ModelAdapter): ModelAdapter;

declare const reportAgentModule: { prepare(context: any): Promise<any> };

export default reportAgentModule;
