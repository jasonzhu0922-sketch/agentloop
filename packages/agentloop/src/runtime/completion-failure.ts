import { AppError } from "../shared/errors.ts";
import type { RoundResultCard } from "../planning/contracts.ts";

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
    ? (zh ? "未能确定可用的执行方法，现有输入和已确认的方法也不足以单独开展工作。" : "No usable method was confirmed and the available inputs did not support independent work.")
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
