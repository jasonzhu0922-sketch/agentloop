import type { ModelInvocation } from "./contracts.ts";

// Request-local host check, deliberately outside the serializable invocation.
// Runtime clock and prompt layout wrap the invocation with object spread.
// The final array is new for each assembly and shared only within that request.
const guards = new WeakMap<ModelInvocation["tools"], () => boolean>();
export class ModelRequestInvalidated extends Error {}
export function guardModelRequest(request: ModelInvocation, current: () => boolean) { guards.set(request.tools, current); }
export function assertModelRequestCurrent(request: ModelInvocation) {
  const current = guards.get(request.tools);
  if (current && !current()) throw new ModelRequestInvalidated("Request facts changed before provider dispatch");
}

// Keep live authority out of serializable messages and SDK parameters.
const retries = new WeakMap<ModelInvocation["tools"], () => Promise<void>>();
export function guardProviderRetries(request: ModelInvocation, authorize: () => Promise<void>) {
  retries.set(request.tools, authorize);
}
export async function authorizeProviderRetry(request: ModelInvocation) {
  await retries.get(request.tools)?.();
}
