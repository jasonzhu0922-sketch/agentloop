import { canonicalJson } from "../platform/contracts.ts";
import type { RuntimeDispatchEnvelope } from "./contracts.ts";
/** Exact service-side run capability, checked against durable Host receipts before any operation. */
export function controlBinding(envelope: Pick<RuntimeDispatchEnvelope, "assignmentId" | "dispatchKey" | "subject" | "conversationId" | "schema" | "binding">): string {
  return Buffer.from(canonicalJson({ schema: envelope.schema, assignmentId: envelope.assignmentId, dispatchKey: envelope.dispatchKey, subject: envelope.subject,
    conversationId: envelope.conversationId, ...(envelope.schema === "agentloop.runtimeDispatch/v2" ? { binding: envelope.binding } : {}) })).toString("base64url");
}
