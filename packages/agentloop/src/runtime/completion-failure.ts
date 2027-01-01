import { AppError } from "../shared/errors.ts";
import type { RoundResultCard } from "../planning/contracts.ts";

/** No model, transcript, candidate body or historical diagnosis participates
 * in terminal attribution. Only the Run owner can supply cross-leaf facts. */
export interface FailureFacts {
  readonly pendingFiles?: readonly string[];
  readonly obtained?: number;
  readonly observations?: number;
  readonly unknown?: number;
  readonly published: readonly string[];
  readonly remaining: readonly string[];
  readonly accepted: readonly string[];
}

export function failureSummary(error: AppError, input: string, facts: FailureFacts): string {
  const zh = /[\u3400-\u9fff]/u.test(input);
  const reason = error.details?.reason;
  const description = reason === "execution_failure_circuit_open"
    ? (zh ? "当前工作的修正额度已用尽。" : "The current work reached its failure limit.")
    : reason === "unchanged_observation_after_synthesis_request"
    ? (zh ? "重复取得相同结果，未能推进当前工作。" : "Repeated results did not advance this work.")
    : reason === "runtime_context_echo"
    ? (zh ? "回复包含内部上下文，未交付。" : "The answer contained internal context and was withheld.")
    : error.code === "RUN_LIMIT_EXCEEDED" || reason === "execution_budget_boundary"
    ? (zh ? "执行预算已用尽。" : "The execution budget was exhausted.")
    : reason === "candidate_protocol_error"
    ? (zh ? "回复仍包含未执行的协议内容，无法交付。" : "The answer still contained unexecuted protocol text.")
    : error.details?.decisionBasisUnchanged
    ? (zh ? "候选仍有未解决的缺口，核验依据未改变。" : "The candidate had unresolved gaps with unchanged evidence.")
    : reason === "artifact_repair_no_progress" || reason === "delivery_selection_no_progress" || reason === "repeated_artifact_acceptance"
    ? (zh ? "文件修正或选择未能推进，当前工作已停止。" : "File repair or selection stopped without further progress.")
    : reason === "repeated_method_denial"
    ? (zh ? "所选方法反复未获准入，当前工作已停止。" : "The selected method was repeatedly denied.")
    : error.code === "MODEL_ERROR"
    ? (zh ? "模型请求失败，当前工作中止。" : "A model request failed and stopped the current work.")
    : error.code === "STEP_NOT_COMPLETED"
    ? (zh ? "当前工作未完成。" : "The current work is incomplete.")
    : (zh ? "本次请求未能完成。" : "The request could not be completed.");
  const boundary = [error.code, typeof reason === "string" && /^[a-z_]{1,80}$/.test(reason) ? reason : undefined].filter(Boolean).join(" / ");
  const list = (items: readonly string[]) => items.slice(0, 8).map(s => s.replace(/\s+/g, " ").slice(0, 180))
    .join(zh ? "、" : ", ") + (items.length > 8 ? "…" : "");
  return [
    description + " (" + boundary + ")",
    facts.obtained !== undefined && (zh ? `已保留 ${facts.obtained} 条成功操作记录。` : `${facts.obtained} successful operation records retained.`),
    facts.observations && (zh ? `其中有 ${facts.observations} 项已核实来源的观察。` : `${facts.observations} distinct verified observations.`),
    facts.published.length && (zh ? "已发布的步骤结果：" : "Published step results: ") + list(facts.published),
    facts.pendingFiles?.length && (zh ? "停止时已有可选文件，仍待核验和登记：" : "File available at stop, pending verification and registration: ") + list(facts.pendingFiles),
    facts.accepted.length && (zh ? "已验收：" : "Accepted: ") + list(facts.accepted),
    (zh ? "未完成的交付：" : "Undelivered: ") + list(facts.remaining.length ? facts.remaining : [zh ? "最终结果" : "final result"]),
    facts.unknown && (zh ? `${facts.unknown} 项操作的实际结果未知。` : `${facts.unknown} operation outcomes remain unknown.`),
  ].filter(Boolean).join("\n");
}

/** A reporting opportunity, not a terminal decision. The Run owner decides
 * whether to repair/revise first or to materialize this report before failing. */
export class CompletionFailure extends AppError {
  private readonly createReport: () => Promise<string>;
  private reportPromise?: Promise<string>;

  constructor(error: AppError, createReport: () => Promise<string>) {
    super(error.code, error.message, error.status, error.details);
    this.createReport = createReport;
  }

  report(): Promise<string> {
    return this.reportPromise ??= this.createReport();
  }
}

export async function partialOutputForFailure(error: AppError): Promise<string | undefined> {
  if (error instanceof CompletionFailure) return error.report();
  return typeof error.details?.partialOutput === "string" ? error.details.partialOutput : undefined;
}

/** Called only before admission, after recovery and any authored report. */
export function planningFailureOutput(error: AppError, input: string, prior?: RoundResultCard): string | undefined {
  const { stage, reason, initialPlanningTechnicalFailure, planningCorrectionExhausted } = error.details ?? {};
  if (!initialPlanningTechnicalFailure && !planningCorrectionExhausted
    && error.code !== "PLAN_NOT_ADMITTED" && error.code !== "PLANNING_ERROR") return;
  const zh = /[\u3400-\u9fff]/u.test(input);
  const cause = stage === "method_selection"
    ? (zh ? "未能确认本次执行方法。" : "The execution method was not confirmed.")
    : reason === "no_feasible_method"
    ? (zh ? "当前可用的方法无法满足任务的必要条件。" : "The available methods cannot meet a required condition.")
    : reason === "history_source_binding_unresolved" || reason === "history_discovery_incomplete" || reason === "history_discovery_budget_exhausted"
    ? (zh ? "未能核实本次需要使用的历史资料，无法据此继续处理。" : "I could not verify the prior material needed for this task.")
    : error.details?.planningCorrectionReason === "turn_budget_exhausted"
    ? (zh ? "已用完本轮规划次数，仍未确定可执行的步骤。" : "The planning budget was exhausted before a step could be confirmed.")
    : error.details?.repairFeedback !== undefined
    ? (zh ? "未能核实本次任务的要求和输入范围。" : "I could not verify the task requirements and input scope.")
    : (zh ? "未能在当前权限和任务要求下确定可执行的步骤。" : "I could not establish a step that meets the task requirements and current permissions.");
  const status = prior
    ? (zh ? `第 ${prior.roundNumber} 轮已完成，后续工作未执行，任务尚未全部交付。`
      : `Round ${prior.roundNumber} finished. No subsequent work ran and delivery is incomplete.`)
    : (zh ? "本次任务未执行，未交付结果。" : "No work was executed or delivered for this request.");
  return [cause, status].join(zh ? "" : " ");
}
