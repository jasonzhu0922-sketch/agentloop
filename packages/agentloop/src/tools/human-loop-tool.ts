import { badRequest } from "../shared/errors.ts";
import { humanLoopRequirementFromUnknown, type HumanLoopRequirement } from "../runtime/human-loop.ts";
import type { RuntimeTool } from "./tool-registry.ts";

export const HUMAN_LOOP_TOOL_NAME = "request_human_loop";

export function createHumanLoopTool(): RuntimeTool<HumanLoopRequirement> {
  return {
    name: HUMAN_LOOP_TOOL_NAME,
    scopeRole: "input",
    effect: "write",
    description: "Pause the Run for required user input, selection, confirmation or approval. Use this structured control instead of a prose question.",
    executionMode: "exclusive",
    replaySafe: true,
    inputSchema: {
      type: "object", additionalProperties: false,
      required: ["kind", "title", "prompt", "rationale", "evidenceRefs", "responseSchema", "resume"],
      properties: {
        kind: { type: "string", enum: ["selection", "input", "confirmation", "approval"] },
        title: { type: "string" }, prompt: { type: "string" }, rationale: { type: "string" },
        evidenceRefs: { type: "array", items: { type: "string" } },
        responseSchema: {
          description: "HIL response protocol, not JSON Schema; choose select, form or confirm.",
          oneOf: [
            {
              type: "object", additionalProperties: false,
              required: ["type", "minSelections", "maxSelections", "options"],
              properties: {
                type: { type: "string", enum: ["select"] },
                minSelections: { type: "integer", minimum: 0 },
                maxSelections: { type: "integer", minimum: 0 },
                options: {
                  type: "array", minItems: 1,
                  items: {
                    type: "object", additionalProperties: false,
                    required: ["id", "label"],
                    properties: {
                      id: { type: "string", minLength: 1 },
                      label: { type: "string", minLength: 1 },
                      description: { type: "string" },
                      evidenceRefs: { type: "array", items: { type: "string" } },
                      identityRefs: { type: "array", items: { type: "string" } },
                    },
                  },
                },
              },
            },
            {
              type: "object", additionalProperties: false,
              required: ["type", "fields"],
              properties: {
                type: { type: "string", enum: ["form"] },
                fields: {
                  type: "array", minItems: 1,
                  items: {
                    type: "object", additionalProperties: false,
                    required: ["id", "label", "valueType", "required"],
                    properties: {
                      id: { type: "string", minLength: 1 },
                      label: { type: "string", minLength: 1 },
                      valueType: { type: "string", enum: ["text", "textarea", "date", "number", "file_ref", "source_files"], description: "source_files accepts actual user uploads; file_ref accepts an existing reference or path and does not upload a file." },
                      fileCount: { type: "integer", minimum: 1, maximum: 20,
                        description: "Declare the exact number of required input files once when the user specifies a fixed count. Use only with required=true. Runtime derives both validation bounds; omit for an unspecified count." },
                      required: { type: "boolean" },
                      description: { type: "string" },
                      maxLength: { type: "integer", minimum: 1 },
                    },
                  },
                },
              },
            },
            {
              type: "object", additionalProperties: false,
              required: ["type", "acceptLabel", "rejectLabel"],
              properties: {
                type: { type: "string", enum: ["confirm"] },
                acceptLabel: { type: "string", minLength: 1 },
                rejectLabel: { type: "string", minLength: 1 },
                requireReasonOnReject: { type: "boolean" },
              },
            },
          ],
        },
        resume: {
          type: "object", additionalProperties: false,
          required: ["mode"],
          properties: {
            mode: { type: "string", enum: ["continue_step", "replan_step", "recovery_review"], description: "Normally continue_step; use the continuation mode required by the active workflow." },
            targetStepId: { type: "string", minLength: 1 },
          },
        },
      },
    },
    parse(input): HumanLoopRequirement {
      return parseHumanLoopToolInput(input);
    },
    async execute(_context, input) { return { schema: "agentloop.humanLoopRequirement/v1", humanLoopRequirement: input }; },
  };
}

/** Both model controls use the same upload/count protocol. Persist only the
 * derived response schema; existing producers may continue supplying bounds. */
export function parseHumanLoopToolInput(input: unknown): HumanLoopRequirement {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw badRequest("Human-in-the-Loop request is invalid");
  const value = input as Record<string, unknown>;
  const response = value.responseSchema as { type?: string; fields?: Record<string, unknown>[] } | undefined;
  const responseSchema = response?.type === "form" && Array.isArray(response.fields) ? { ...response,
    fields: response.fields.map(entry => {
      if (!entry || typeof entry !== "object") throw badRequest("Human-in-the-Loop field is invalid");
      const { fileCount, ...field } = entry;
      if (fileCount === undefined) return field;
      if (field.valueType !== "source_files" || !Number.isSafeInteger(fileCount) || Number(fileCount) < 1
        || Number(fileCount) > 20 || field.required !== true || field.minFiles !== undefined || field.maxFiles !== undefined) {
        throw badRequest("Exact fileCount requires a required source_files field and a count from 1 to 20 without duplicate bounds");
      }
      return { ...field, minFiles: fileCount, maxFiles: fileCount };
    }) } : response;
  const requirement = humanLoopRequirementFromUnknown({ ...value, responseSchema });
  if (!requirement) throw badRequest("Human-in-the-Loop request is invalid");
  return requirement;
}
