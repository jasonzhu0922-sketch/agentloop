/** Preserve a local execution boundary for public error diagnostics. */
const beforeExecution = new WeakSet<object>();

export function markActionFailedBeforeEffect(error: unknown): unknown {
  if (error !== null && (typeof error === "object" || typeof error === "function")) beforeExecution.add(error);
  return error;
}

export function actionFailedBeforeExecution(error: unknown): boolean {
  if (error === null || (typeof error !== "object" && typeof error !== "function")) return false;
  if (beforeExecution.has(error)) return true;
  const details = (error as { details?: { executionReceipt?: { startState?: unknown } } }).details;
  return details?.executionReceipt?.startState === "not_started";
}
