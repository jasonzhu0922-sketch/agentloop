import { AppError } from "../shared/errors.ts";
import type { RuntimeEvent, RuntimeEventSink } from "./contracts.ts";

export function checkDecisionCancellation(signal?: AbortSignal) {
  if (signal?.aborted) throw new AppError("CANCELLED", "Decision request was cancelled", 409);
}

/** Start is charged atomically by the existing event repository. Transport
 * retries stay inside dispatch. An aborted response never reaches binding. */
export async function requestDecision<T>(signal: AbortSignal | undefined, emit: RuntimeEventSink | undefined,
  start: RuntimeEvent, dispatch: () => Promise<T>, checkAccess?: () => Promise<void>): Promise<T> {
  checkDecisionCancellation(signal);
  await checkAccess?.();
  checkDecisionCancellation(signal);
  await emit?.(start);
  checkDecisionCancellation(signal);
  const response = await dispatch();
  checkDecisionCancellation(signal);
  await checkAccess?.();
  checkDecisionCancellation(signal);
  return response;
}
