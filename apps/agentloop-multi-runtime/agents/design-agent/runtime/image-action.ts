import { createHash, randomUUID } from "node:crypto";
import { AppError, type RuntimePersistence } from "@zhujun/agentloop";
import type { RuntimeDispatchEnvelope } from "../../../src/shared/contracts.ts";

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export const maxBytes = 12 * 1024 * 1024;
const messages = {
  conflict: "原生图动作的参数、模型或密钥发生变化",
  duplicate: "相同简报已绑定其他生图动作，请核对原任务",
  unauthorized: "生图权限或密钥无效，请检查用户和密钥的 image 授权",
  expired: "原任务已过期或已删除",
  uncertain: "原任务状态不明，请核对用量",
  failed: "网关报告原任务失败",
  invalid: "原任务回执与请求不匹配",
  corrupt: "原图完整性校验失败",
  interrupted: "无法确认原任务结果，请按原任务号查询",
  identity: "无法核验生图动作身份",
};
export function fail(code: keyof typeof messages, id = "", status?: number, requestId?: string): never {
  const ref = [status && "HTTP " + status, id, requestId].filter(Boolean).join(" / ");
  throw new AppError("TOOL_EXECUTION_ERROR", "design_job_" + code + "：" + messages[code] +
    (ref ? "（" + ref + "）" : "") + "。未重新生成，请勿自动重发。", 502);
}

interface Input {
  state: RuntimePersistence;
  runtimeId: string;
  envelope: RuntimeDispatchEnvelope;
  runId: string;
  actor: string;
  actionId?: string;
  prompt: string;
  identity?: string;
}
interface Binding {
  id: string;
  owner: string;
  connection: string;
  requestId?: string;
  conflict?: boolean;
}
// Only the host can resolve a job. The prompt and key are never stored in the observation.
export async function bindImageAction(input: Input) {
  const { state, runtimeId, runId, envelope, actor, actionId, identity, prompt } = input;
  const asyncMode = identity !== undefined;
  if (!actionId || !runId || !actor || !envelope.subject?.userId || !envelope.subject.tenantId || !envelope.conversationId) {
    if (asyncMode) fail("identity");
    return;
  }
  const scope = "platform.image-jobs/v1/" + digest([runtimeId, runId]);
  const owner = digest([actor, envelope.subject.tenantId, envelope.subject.userId, envelope.conversationId, envelope.assignmentId]);
  const category = digest(actionId);
  const id = digest(prompt.trim());
  const candidate: Binding = { id: randomUUID(), owner, connection: identity ?? "" };
  return state.transaction(async () => {
    const existing = (await state.records.find("runtime_observations", { scope, category }))[0];
    if (existing && existing.id !== id) fail("conflict");
    if (asyncMode && !existing) {
      await state.records.insert("runtime_observations", { scope, id, category, created_at: Date.now(),
        payload_json: JSON.stringify(candidate) }, "ignore");
    }
    const row = existing ?? (await state.records.find("runtime_observations", { scope, id }))[0];
    if (!row && !asyncMode) return;
    if (!row) fail("identity");
    const saved: Binding = JSON.parse(row.payload_json);
    if (saved.owner !== owner || !/^[0-9a-f-]{36}$/.test(saved.id)) fail("identity");
    if (row.category !== category) fail("duplicate", saved.id);
    if (!asyncMode || saved.connection !== candidate.connection) fail("conflict", saved.id);
    if (saved.conflict) fail("conflict", saved.id);
    // Retain the gateway identity across process restarts. A rejected UUID must
    // never be looked up as if it belonged to the rejected parameters.
    async function remember(change: Pick<Binding, "requestId" | "conflict">) {
      await state.transaction(async () => {
        const changed = await state.records.update("runtime_observations", { scope, id, category }, current => {
          const value: Binding = JSON.parse(current.payload_json);
          if (value.id !== saved.id || value.owner !== owner || value.conflict ||
            (change.requestId && value.requestId && value.requestId !== change.requestId)) fail("conflict", saved.id);
          return { payload_json: JSON.stringify({ ...value, ...change }) };
        });
        if (!changed) fail("identity");
      });
    }
    return { id: saved.id, first: candidate.id === saved.id, requestId: saved.requestId, remember };
  });
}
