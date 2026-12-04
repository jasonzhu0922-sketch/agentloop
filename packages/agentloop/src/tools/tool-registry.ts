import type {
  CapabilityGrant,
  JsonSchema,
  ModelToolCall,
  ModelToolDefinition,
} from "../runtime/contracts.ts";
import { AppError, badRequest, forbidden } from "../shared/errors.ts";
import { markActionFailedBeforeEffect } from "../runtime/action-effect.ts";
import type { RuntimeDecisionCommit } from "../runtime/decision-ledger.ts";
import type { ToolExecutionPlugin } from "./tool-execution-plugin.ts";
import { projectBoundedToolDefinition, type BoundedToolContent, type ToolContentBudget } from "../runtime/tool-content-budget.ts";
import { activationMatchesGrant, type SkillActivation, type SkillIdentity } from "../runtime/skill-activation.ts";
import { executeWithObservation, type ToolObservationAdapter, type ObservationDependency, type ObservationInputReference } from "../runtime/observation-identity.ts";

export interface ToolExecutionContext {
  readonly grant: CapabilityGrant;
  readonly signal?: AbortSignal;
  /** Current Runtime-selected file realizations, resolved immediately before execution. */
  readonly artifactBindings?: readonly {
    readonly targetId: string;
    readonly deliveryTargetId: string;
    readonly path: string;
    readonly versionId: string;
    readonly sha256: string;
  }[];
}

/**
 * Declarative, host-owned semantics for a ToolSource capability. The kernel
 * treats identifiers as vocabulary entries: categories and capabilities can be
 * added by an App or plugin without extending a kernel enum.
 */
export interface ToolSourceCapability {
  readonly id: string;
  readonly category: string;
  readonly label?: string;
  readonly description?: string;
  /** Host-declared evidence facts this source capability can attest. */
  readonly producesEvidenceKinds?: readonly string[];
  /** Host-declared source classes used by planning and evidence contracts. */
  readonly sourceKinds?: readonly string[];
}

/**
 * Stable provenance for Tools materialized by one source. `transport` is an
 * implementation detail; planning matches source identity and capabilities.
 */
export interface ToolSourceDescriptor {
  readonly id: string;
  /**
   * Host-approved label that may be shown in a capability inventory.  Unlike
   * `id` and `aliases`, this must never contain a connection identifier,
   * credential reference, endpoint, or configuration value.
   */
  readonly displayName?: string;
  /** Exact tool name advertised by this source, before Runtime namespacing. */
  readonly toolName?: string;
  readonly aliases?: readonly string[];
  readonly transport?: string;
  readonly capabilities: readonly ToolSourceCapability[];
}

export interface RuntimeTool<TInput = unknown> {
  /** Host registration only; never supplied in model arguments. */
  readonly observation?: ToolObservationAdapter<TInput>;
  /** Existing executor's authorized immutable-file capture, for composed tools. */
  captureInputDependencies?(context: ToolExecutionContext, paths: readonly (string | ObservationInputReference)[]): Promise<readonly ObservationDependency[]>;
  readonly artifactVerification?: readonly import("../acceptance/verification-capabilities.ts").ArtifactVerificationCapability[];
  readonly name: string;
  /** Registration and Grant do not imply successful Skill loading. */
  readonly requiresSkillActivation?: Pick<SkillActivation, "skillId" | "contentHash" | "packageHash">;
  /** Trusted loader metadata. Consulted only after its execution succeeds;
   * neither model arguments nor returned prose can declare a load fact. */
  loadedSkillIdentity?(input: TInput): SkillIdentity | undefined;
  /** Explicit composition selection from the same load call; may only retain
   * identities active in this request's frozen catalog. */
  retainedSkillIdentities?(input: TInput): readonly SkillIdentity[];
  /** An alternate typed interface to this same registered operation, with the same parsed input. */
  readonly executionDelegate?: RuntimeTool<unknown>;
  /** May narrow an already-granted Tool to its immutable resource/scope binding. */
  isAvailableInGrant?(grant: CapabilityGrant): boolean;
  readonly description: string;
  /**
   * Host-owned effect on the observed resource, independent of replay safety.
   * Read tools may persist Runtime audit/results, but cannot mutate user or
   * external state. Effect metadata does not grant or revoke Run-authorized tool access.
   */
  readonly effect?: "read" | "write";
  readonly source?: ToolSourceDescriptor;
  readonly inputSchema: JsonSchema;
  readonly boundedContent?: BoundedToolContent;
  readonly executionMode: "parallel" | "exclusive";
  readonly replaySafe: boolean;
  /**
   * Identifies a preferred bounded observer for already committed Runtime
   * evidence during completion preparation. It must be replay safe and must
   * not publish a second Result identity. This hint does not narrow the Run
   * catalog; it also permits one bounded final-candidate continuation after
   * an exact observation at the step limit.
   */
  readonly availableDuringCompletionPreparation?: boolean;
  /**
   * Whether a successful call creates a new immutable Runtime Result. Tools
   * that only observe a previously identified Result keep their audit Action
   * but must not mint a second Result identity for that observation.
   */
  readonly publishesRuntimeResult?: boolean;
  /** Upper bound for one Tool execution, used by the Runtime Action deadline. */
  readonly timeoutMs?: number;
  /**
   * Input-derived upper bound for one Tool execution. Use this when the
   * accepted Tool input, rather than the Tool definition, selects the
   * operation's execution budget.
   */
  executionTimeoutMs?(input: TInput): number | undefined;
  readonly maxResultCharacters?: number;
  /**
   * Optional, source-declared semantic identity fields. When an exact user
   * decision is active for the current Plan step, values supplied in these
   * fields must be one of its selected values before any Tool effect begins.
   * This is intentionally Tool-schema vocabulary, not a domain-name rule.
   */
  readonly decisionBinding?: {
    readonly identityRefFields?: readonly string[];
    readonly selectedOptionIdFields?: readonly string[];
  };
  parse(input: unknown): TInput;
  /** Validates a call before the Tool can begin its external effect. */
  preflight?(context: ToolExecutionContext, input: TInput): Promise<void>;
  execute(context: ToolExecutionContext, input: TInput): Promise<unknown>;
}

export interface PreparedToolCall {
  readonly call: ModelToolCall;
  readonly tool: RuntimeTool<unknown>;
  readonly input: unknown;
  readonly execute: (context: ToolExecutionContext) => Promise<unknown>;
}

export interface MaterializedTools {
  readonly boundedContentTools: ReadonlyMap<string, BoundedToolContent>;
  readonly definitions: readonly ModelToolDefinition[];
  readonly completionPreparationDefinitions: readonly ModelToolDefinition[];
  readonly prepare: (call: ModelToolCall) => PreparedToolCall;
}

export class ToolRegistry {
  private readonly tools = new Map<string, RuntimeTool<unknown>>();
  private readonly plugins: readonly ToolExecutionPlugin[];

  /** Host-owned effect metadata; consulting it does not grant tool access. */
  effectOf(name: string): RuntimeTool["effect"] { return this.tools.get(name)?.effect; }

  getTool(name: string): RuntimeTool<unknown> | undefined { return this.tools.get(name); }

  operationNameOf(name: string): string { return this.tools.get(name)?.executionDelegate?.name ?? name; }

  withTools(tools: readonly RuntimeTool<unknown>[]): ToolRegistry {
    return new ToolRegistry([...this.tools.values(), ...tools], { plugins: this.plugins });
  }

  constructor(tools: readonly RuntimeTool<unknown>[], options: { readonly plugins?: readonly ToolExecutionPlugin[] } = {}) {
    this.plugins = Object.freeze([...(options.plugins ?? [])]);
    const pluginIds = new Set<string>();
    for (const plugin of this.plugins) {
      if (pluginIds.has(plugin.id)) throw new TypeError(`Duplicate tool execution plugin: ${plugin.id}`);
      if (plugin.id.trim().length === 0 || plugin.version.trim().length === 0) {
        throw new TypeError("Tool execution plugins require non-empty id and version");
      }
      pluginIds.add(plugin.id);
    }
    for (const tool of tools) {
      if (this.tools.has(tool.name)) throw new TypeError(`Duplicate tool name: ${tool.name}`);
      if (
        tool.availableDuringCompletionPreparation === true
        && (!tool.replaySafe || tool.publishesRuntimeResult !== false)
      ) {
        throw new TypeError(
          `Completion-preparation Tool ${tool.name} must be replay safe and set publishesRuntimeResult=false`,
        );
      }
      this.tools.set(tool.name, tool);
    }
  }

  materialize(
    grant: CapabilityGrant,
    options: { readonly decisionLedger?: readonly RuntimeDecisionCommit[]; readonly contentBudget?: ToolContentBudget; readonly skillActivations?: readonly SkillActivation[];
      readonly currentSkillActivations?: () => readonly SkillActivation[] } = {},
  ): MaterializedTools {
    const visible = [...this.tools.values()].filter((tool) => grant.allowedToolNames.has(tool.name)
      && (tool.executionDelegate === undefined || grant.allowedToolNames.has(tool.executionDelegate.name))
      && (tool.requiresSkillActivation === undefined || options.skillActivations?.some(activation =>
        activationMatchesGrant(activation, grant) && activation.skillId === tool.requiresSkillActivation!.skillId
        && activation.contentHash === tool.requiresSkillActivation!.contentHash
        && activation.packageHash === tool.requiresSkillActivation!.packageHash) === true)
      && (tool.isAvailableInGrant?.(grant) ?? true));
    const byName = new Map(visible.map((tool) => [tool.name, tool]));
    const preparedContentTargets = new Set<string>();
    const definitionFor = (tool: RuntimeTool<unknown>): ModelToolDefinition => {
      const definition = { name: tool.name, description: tool.description, inputSchema: tool.inputSchema };
      return tool.boundedContent !== undefined && options.contentBudget !== undefined
        ? projectBoundedToolDefinition(definition, tool.boundedContent, options.contentBudget) : definition;
    };
    return {
      boundedContentTools: new Map(visible.flatMap(tool => tool.boundedContent === undefined ? [] : [[tool.name, tool.boundedContent] as const])),
      definitions: visible.map(definitionFor),
      completionPreparationDefinitions: visible
        .filter((tool) => tool.availableDuringCompletionPreparation === true)
        .map(definitionFor),
      prepare: (call) => {
        const tool = byName.get(call.name);
        if (tool === undefined) throw forbidden(`Tool "${call.name}" is not available in this run`);
        let input: unknown;
        try {
          input = tool.parse(call.arguments);
        } catch (error) {
          const details: Record<string, unknown> | undefined = error instanceof AppError && error.code === "BAD_REQUEST"
            ? { ...(error.details ?? {}), ...(error.details?.code === "invalid_tool_argument" ? { tool: call.name } : {}) }
            : undefined;
          if (call.name === "computer_search_text"
            && details?.code === "invalid_tool_argument"
            && isStructuredJsonPath(call.arguments)) {
            Object.assign(details, {
              suggested_tool: "computer_read_file",
              reason: "Use computer_read_file with select.kind=json for structured JSON artifacts",
            });
          }
          if (error instanceof Error) throw badRequest(`Invalid arguments for ${call.name}: ${error.message}`, details);
          throw badRequest(`Invalid arguments for ${call.name}`, details);
        }
        const operation = tool.executionDelegate ?? tool;
        const retainedSkills = tool.retainedSkillIdentities?.(input) ?? [];
        const assertRetainedSkills = (activations: readonly SkillActivation[] | undefined): void => {
          for (const skill of retainedSkills) {
            if (!activations?.some(activation => activationMatchesGrant(activation, grant)
              && activation.skillId === skill.id && activation.contentHash === skill.contentHash
              && activation.packageHash === skill.package?.packageHash)) {
              throw badRequest(`Skill ${skill.name} is not active in this request; load it before retaining it`, {
                code: "invalid_tool_argument", phase: "prepare", tool: call.name, path: "/retainSkills", keyword: "inactive_skill_retention",
                skillId: skill.id,
                executionReceipt: { schema: "agentloop.skillLoadExecution/v1", startState: "not_started" },
              });
            }
          }
        };
        assertRetainedSkills(options.skillActivations);
        assertDecisionBinding(tool, input, grant, options.decisionLedger ?? []);
        assertResolvedOperationBinding(operation, input, grant);
        if (tool.boundedContent !== undefined && options.contentBudget !== undefined && input !== null && typeof input === "object") {
          const target = (input as Record<string, unknown>)[tool.boundedContent.targetField];
          if (typeof target === "string") {
            const key = `${tool.name}:${target}`;
            if (preparedContentTargets.has(key)) throw badRequest("Only one bounded content call for the same target is allowed in this model turn; wait for its committed receipt before continuing.");
            preparedContentTargets.add(key);
          }
        }
        const execute = async (context: ToolExecutionContext): Promise<unknown> => {
          const assertCurrentActivation = (): void => {
            if (!context.grant.allowedToolNames.has(tool.name)
              || tool.executionDelegate && !context.grant.allowedToolNames.has(operation.name)
              || tool.isAvailableInGrant?.(context.grant) === false) throw forbidden(`Tool "${call.name}" is not bound to this execution scope`);
            const currentActivations = options.currentSkillActivations?.() ?? options.skillActivations;
            assertRetainedSkills(currentActivations);
            const required = tool.requiresSkillActivation;
            const expected = options.skillActivations?.find(activation => activation.skillId === required?.skillId);
            if (required !== undefined && !currentActivations?.some(activation => activationMatchesGrant(activation, context.grant)
              && activation.skillId === required.skillId && activation.contentHash === required.contentHash
              && activation.packageHash === required.packageHash && activation.activationId === expected?.activationId)) {
              throw new AppError("TOOL_POLICY_DENIED", `Skill tools were unloaded before ${call.name} could start; load the Skill again if it is still needed`, 403, {
                policyCode: "skill_tools_unloaded", toolName: call.name, skillId: required.skillId,
                executionReceipt: { schema: "agentloop.skillLoadExecution/v1", startState: "not_started" },
              });
            }
            for (const skill of retainedSkills) {
              const expectedRetained = options.skillActivations?.find(activation => activation.skillId === skill.id);
              if (!currentActivations?.some(activation => activation.skillId === skill.id && activation.activationId === expectedRetained?.activationId)) {
                throw forbidden(`Skill ${skill.name} was reloaded before it could be retained`);
              }
            }
          };
          try {
            assertCurrentActivation();
            for (const policyTool of tool.executionDelegate === undefined ? [tool] : [tool, operation]) {
              for (const plugin of this.plugins) {
                let decision;
                try {
                  decision = await plugin.evaluate({
                    call: policyTool === tool ? call : { ...call, name: operation.name, arguments: input },
                    tool: policyTool, input, context,
                  });
                } catch {
                  throw new AppError(
                    "TOOL_POLICY_DENIED",
                    `Tool execution plugin ${plugin.id}@${plugin.version} failed closed`,
                    403,
                    { pluginId: plugin.id, pluginVersion: plugin.version, toolName: tool.name },
                  );
                }
                if (decision?.decision === "allow") continue;
                if (decision?.decision === "deny") {
                  throw new AppError(
                    "TOOL_POLICY_DENIED",
                    decision.reason,
                    403,
                    {
                      pluginId: plugin.id,
                      pluginVersion: plugin.version,
                      toolName: tool.name,
                      policyCode: decision.code,
                      ...(decision.ruleId === undefined ? {} : { ruleId: decision.ruleId }),
                    },
                  );
                }
                throw new AppError(
                  "TOOL_POLICY_DENIED",
                  `Tool execution plugin ${plugin.id}@${plugin.version} returned an invalid decision`,
                  403,
                  { pluginId: plugin.id, pluginVersion: plugin.version, toolName: tool.name },
                );
              }
            }
            await tool.preflight?.(context, input);
            // Policy and preflight may await external work. Recheck at the
            // actual effect boundary, including the exact load instance.
            assertCurrentActivation();
          } catch (error) {
            throw markActionFailedBeforeEffect(error);
          }
          return executeWithObservation({ adapter: tool.observation, context, input, execute: () => tool.execute(context, input) });
        };
        const guardedTool: RuntimeTool<unknown> = { ...tool, execute };
        return {
          call,
          tool: guardedTool,
          input,
          execute,
        };
      },
    };
  }
}

function isStructuredJsonPath(argumentsValue: unknown): boolean {
  if (argumentsValue === null || typeof argumentsValue !== "object" || Array.isArray(argumentsValue)) return false;
  const path = (argumentsValue as Record<string, unknown>).path;
  if (typeof path !== "string") return false;
  const normalized = path.split(/[?#]/, 1)[0]!.toLowerCase();
  return normalized.endsWith(".json") || normalized.endsWith(".jsonl") || normalized.includes("/content-refs/");
}

function assertResolvedOperationBinding(
  tool: RuntimeTool<unknown>,
  input: unknown,
  grant: CapabilityGrant,
): void {
  if (tool.name !== "computer_run_command" || input === null || typeof input !== "object" || Array.isArray(input)) return;
  const record = input as Record<string, unknown>;
  const command = record.command;
  const args = record.args;
  if (typeof command !== "string" || !Array.isArray(args) || args.some((arg) => typeof arg !== "string")) return;
  for (const binding of grant.resolvedOperationBindings ?? []) {
    if (binding.command !== command || record.cwd !== binding.cwd) continue;
    const action = record.skillActionBinding as { skillId?: string; executorId?: string; actionId?: string } | undefined;
    if (action !== undefined && (action.skillId !== binding.skillId || action.executorId !== binding.executorId || action.actionId !== binding.actionId)) continue;
    if (args.length > binding.argumentTemplates.length || !binding.argumentTemplates.every((template, index) =>
      index >= args.length ? binding.optionalArgumentIndexes.includes(index)
        : /^\{\{[^}]+\}\}$/u.test(template) || args[index] === template
    )) continue;
    const mismatch = binding.argumentConstraints.find((constraint) => args[constraint.index] !== constraint.value);
    if (mismatch === undefined) continue;
    throw new AppError(
      "TOOL_POLICY_DENIED",
      `Tool ${tool.name} arguments conflict with committed user decision ${binding.decisionId}`,
      403,
      {
        toolName: tool.name,
        decisionId: binding.decisionId,
        policyCode: "resolved_operation_binding_conflict",
        operationId: `${binding.skillName}:${binding.executorId}:${binding.actionId}`,
        argumentIndex: mismatch.index,
      },
    );
  }
}

function assertDecisionBinding(
  tool: RuntimeTool<unknown>,
  input: unknown,
  grant: CapabilityGrant,
  ledger: readonly RuntimeDecisionCommit[],
): void {
  const binding = tool.decisionBinding;
  if (binding === undefined || input === null || typeof input !== "object" || Array.isArray(input)) return;
  const required = ledger.filter((commit) =>
    commit.mode === "exact"
    && commit.satisfaction === "required"
    && (commit.planId === undefined || commit.planId === grant.planId)
    && (commit.stepId === undefined || commit.stepId === grant.stepId)
  );
  if (required.length === 0) return;
  const record = input as Record<string, unknown>;
  for (const commit of required) {
    assertDeclaredFieldValues(
      tool.name,
      commit.id,
      record,
      binding.identityRefFields ?? [],
      new Set(commit.selectedOptions.flatMap((option) => option.identityRefs ?? [])),
      "identity reference",
    );
    assertDeclaredFieldValues(
      tool.name,
      commit.id,
      record,
      binding.selectedOptionIdFields ?? [],
      new Set(commit.selectedOptions.map((option) => option.id)),
      "selected option",
    );
  }
}

function assertDeclaredFieldValues(
  toolName: string,
  decisionId: string,
  input: Record<string, unknown>,
  fields: readonly string[],
  selected: ReadonlySet<string>,
  label: string,
): void {
  if (selected.size === 0) return;
  for (const field of fields) {
    const value = input[field];
    if (value === undefined) continue;
    const values = typeof value === "string"
      ? [value]
      : Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
    if (values.length === 0 || values.some((item) => !selected.has(item))) {
      throw new AppError(
        "TOOL_POLICY_DENIED",
        `Tool ${toolName} ${label} conflicts with committed user decision ${decisionId}`,
        403,
        { toolName, decisionId, policyCode: "decision_binding_conflict", field },
      );
    }
  }
}
