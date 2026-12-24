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
