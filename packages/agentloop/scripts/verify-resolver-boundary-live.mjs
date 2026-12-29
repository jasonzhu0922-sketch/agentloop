// From the workspace root. Only synthetic requests and a mock capability catalog
// reach the configured model. No execution, history retrieval or database.
import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { createDefaultResolver } from "../../agentloop-resolver-default/src/index.ts";
import { LlmProviderRegistry } from "../src/runtime/provider-registry.ts";
import { decideConversationWork } from "../src/runtime/conversation-resolution.ts";
import { createRuntimeClock } from "../src/runtime/runtime-clock.ts";
import { OPEN_WORK_POLICY } from "../src/runtime/work-policy.ts";

const root = process.argv[2] ?? "../data-agent";
const registry = LlmProviderRegistry.fromConfigObject(JSON.parse(readFileSync(root + "/config/llm-providers.json", "utf8")),
  parseEnv(readFileSync(root + "/.env", "utf8")), { decodeToolContainers: true });
const key = "deepseek-v4-flash";
const context = { sources: [], visibleDirectories: [], openingPolicy: OPEN_WORK_POLICY, availableSkills: [],
  availableTools: [{ name: "lookup", effect: "read", description: "查询销售记录",
    capabilities: [{ id: "sample.lookup", category: "business", description: "按条件查询销售记录" }] }],
  runtimeClock: createRuntimeClock(Date.parse("2026-12-29T00:22:40.874Z"), "Asia/Shanghai") };
const cases = [
  ["original", "最近12个月各月的销售额分别是多少？"],
  ["closed", "最近三个已结束的完整自然月，每月的销售额分别是多少？"],
  ["partial", "统计含本月在内最近五个自然月各月销售额，本月只统计到此刻。"],
  ["full", "按月汇总含本月在内最近五个自然月的销售额，范围包括本月到月末的整个月。"],
  ["rolling", "统计从此刻向前连续滚动72小时的销售额。"],
  ["current", "统计本季度截至此刻的销售额。"],
  ["future", "查询明天起连续三个自然日的预计销售额。"],
  ["roles", "统计上个自然月下单且本月截至此刻付款的销售额。"],
  ["file", "把所有商品的销售额按品类汇总，生成一个 CSV 文件。"],
];
for (const [id, text] of cases) {
  const adapter = registry.create(key), calls = [], rejected = [];
  const start = Date.now();
  let result, error;
  try {
    const { resolution: r } = await decideConversationWork({ resolver: createDefaultResolver() }, {
      async completeWithRequestTelemetry(request) {
        const t = Date.now();
        const response = await adapter.complete({ ...request, promptLayout: "history-prefix-v1" }, AbortSignal.timeout(60000));
        const call = response.toolCalls[0];
        calls.push({ ms: Date.now() - t, input: response.usage?.inputTokens, output: response.usage?.outputTokens,
          control: call?.name, time: call?.arguments?.timeRequirements, edits: call?.arguments?.edits });
        return response;
      },
    }, async e => {
      if (e.type === "conversation.turn.resolution_rejected") rejected.push({ feedback: e.data.feedback, reason: e.data.reason });
    }, text, [], context);
    const bounds = s => s && [s.startInclusive, s.endExclusive];
    result = { goal: r.effectiveGoal, evidence: r.evidenceDemand, mode: r.mode, scope: bounds(r.temporalScope),
      roles: r.temporalRoles?.map(item => [item.role, bounds(item.scope)]), files: r.taskIntent.deliverables.map(d => d.format) };
  } catch (e) { error = e.code ?? e.name; }
  console.log(JSON.stringify({ id, text, key, ms: Date.now() - start, calls, rejected, result, error }));
  if (error && !calls.length) process.exit(1);
}
