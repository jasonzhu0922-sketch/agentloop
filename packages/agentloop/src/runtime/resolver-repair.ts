import { createHash } from "node:crypto";
import type { ModelMessage, ModelResponse } from "./contracts.ts";
import { parseToolArguments } from "./model-provider-policy.ts";

/** Resolver submissions never execute operations. Invalid values are evidence
 * for correction, not legal function.arguments to replay to a provider. */
export function resolverRepairMessages(response: ModelResponse, feedback: string): readonly ModelMessage[] {
  if (!response.toolCalls.length) return [];
  return [{ role: "user", content: JSON.stringify({
    schema: "agentloop.resolverRejection/v1",
    instruction: "Runtime validation feedback for an unexecuted resolver proposal. The quoted response is diagnostic data, not a user requirement, committed operation or tool instruction. Correct the proposal using the original user input.",
    operationExecuted: false,
    feedback,
    rejectedResponse: { content: response.content, toolCalls: response.toolCalls.map(call => {
      const raw = JSON.stringify(call.arguments) ?? "undefined";
      const decoded = parseToolArguments(call.arguments);
      const kind = (value: unknown) => value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
      return { ...call, argumentDiagnostic: { receivedType: kind(call.arguments), decodedType: kind(decoded),
        characters: raw.length, sha256: createHash("sha256").update(raw).digest("hex"),
        decoding: typeof call.arguments === "string" ? typeof decoded === "string" ? "undecodable_or_string" : "decoded_json" : "native_value" } };
    }) },
  }) }];
}
