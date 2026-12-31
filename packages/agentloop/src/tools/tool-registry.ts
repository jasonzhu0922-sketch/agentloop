import type {
  CapabilityGrant,
  ModelToolCall,
  ModelToolDefinition,
} from "../runtime/contracts.ts";
import { AppError, badRequest, forbidden } from "../shared/errors.ts";
import { markActionFailedBeforeEffect, actionFailedBeforeExecution } from "../runtime/action-effect.ts";
import type { RuntimeDecisionCommit } from "../runtime/decision-ledger.ts";
import { inputStillGranted, type WorkspaceInput, type WorkspaceOutput } from "../runtime/workspace-inputs.ts";
import { boundedInvocationDiagnostic, invocationDenied, notStartedReceipt, preEffectReceipt, type ToolInvocationDiagnostic } from "./tool-invocation-diagnostic.ts";
import type { ToolExecutionPlugin, ToolExecutionPluginInput } from "./tool-execution-plugin.ts";
import type { BoundedToolContent, ToolContentBudget } from "../runtime/tool-content-budget.ts";
import { activationMatchesGrant, type SkillActivation, type SkillIdentity } from "../runtime/skill-activation.ts";
import { executeWithObservation, type ToolObservationAdapter, type ObservationDependency, type ObservationInputReference } from "../runtime/observation-identity.ts";

const delegatedInvocations = new WeakMap<ToolExecutionContext, { identity: NonNullable<RuntimeTool["skillActionIdentity"]>; validate: () => Promise<void> }>();
/** Read-only provenance. Model input and serialized context fields cannot mint a delegation. */
export function delegatedSkillAction(context: ToolExecutionContext): RuntimeTool["skillActionIdentity"] {
  return delegatedInvocations.get(context)?.identity;
}

/** Called by the original executor immediately before process/Host dispatch. */
export async function revalidateDelegatedSkillAction(context: ToolExecutionContext): Promise<void> {
  await delegatedInvocations.get(context)?.validate();
}

export interface ToolExecutionContext {
  readonly readOriginalText?: (offset: number, limit: number, id: string) => Promise<{ path: string; sha256: string; content: string }>;
  /** Current kernel-owned snapshot at dispatch; never decoded from tool arguments. */
  readonly temporalContext?: import("../runtime/runtime-clock.ts").EffectiveTemporalContext;
  /** Host guard at the trusted adapter's captured input boundary. No effect or replay permission. */
  readonly beforeObservation?: (request: import('../runtime/observation-identity.ts').ObservationRequest) => void;
  /** Existing Runtime Action identity, supplied only by the host tracker. */
  readonly execution?: import('../runtime/tool-output-protocol.ts').ToolReceipt['execution'];
  /** Runtime-owned shared batch input capacity; never a model argument/grant. */
  readonly readAdmission?: {
    take(requestedCharacters: number): number;
    fits?(serializedReceipt: string): boolean;
    commit?(serializedReceipt: string): boolean;
  };
  readonly grant: CapabilityGrant;
  readonly signal?: AbortSignal;
  /** Runtime-only guard for automatic registration. Manual selection snapshots the chosen files normally. */
  readonly expectedArtifactVersions?: readonly import("../runtime/artifact-registration.ts").RegistrationVersion[];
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
 * Declarative, host-owned semantics for an operation capability. The kernel
 * treats identifiers as vocabulary entries: categories and capabilities can be
 * added by an App or plugin without extending a kernel enum.
 */
export interface ToolCapability {
  readonly id: string;
  readonly category: string;
  readonly label?: string;
  readonly description?: string;
  /** Host-declared evidence facts this operation capability can attest. */
  readonly producesEvidenceKinds?: readonly string[];
  /** Host-declared source classes used by planning and evidence contracts. */
  readonly sourceKinds?: readonly string[];
}

/**
 * Stable provenance for Tools materialized by one source. `transport` is an
 * implementation detail; planning matches provenance separately from operation capabilities.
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
}

export interface RuntimeTool<TInput = unknown> extends Pick<ModelToolDefinition, "name" | "description" | "inputSchema"> {
  /** Operation-owned implementation declarations. Never an invocation grant. */
  /** Explicit registration provenance. Never inferred from an operation name. */
  readonly builtin?: true;
  readonly capabilities?: readonly ToolCapability[];
  /** Admitted output slots from parsed operation input, including fixed Skill bindings. */
  readonly productionTargets?: (input: TInput) => readonly string[];
  readonly workspaceOutput?: WorkspaceOutput;
  /** Trusted host implementation of an already selected input preparation.
   * All returned reads are required, in order. Runtime alone may create an
   * immutable input bundle and bind it to this same operation. Never exposed
   * as model arguments or inferred from ToolOutput recommendations. */
  readonly requiredResultInputs?: (input: {
    readonly grant: CapabilityGrant;
    readonly parameters: Readonly<Record<string, unknown>>;
    readonly result: unknown;
  }) => Promise<{
    readonly parameter: string;
    readonly inputSha256?: string;
    readonly reads: readonly Pick<ModelToolCall, "name" | "arguments">[];
  } | undefined>;
  /** Project the model schema and argument binder together for this request. */
  bindInputs?(inputs: readonly WorkspaceInput[], grant: CapabilityGrant, rejectedDraft?: ModelToolCall): Pick<RuntimeTool<TInput>, "inputSchema" | "parse"> | undefined;
  /** Host-owned scope, never a grant. Base operations need no method selection. */
  readonly scopeRole?: "base" | "context" | "input" | "delivery" | "orchestration";
  /** Can construct a new artifact from supplied content without an existing file. */
  readonly createsArtifactsFromContent?: boolean;
  /** Result content for semantic assessment. Preparation/context never becomes delivered data. */
  /** Authoritative calendar lookup. Its successful JSON Result supplies
   * definition: { expression, startInclusive, endExclusive, timeZone? } for the requested period. */
  readonly providesTemporalDefinition?: true;
  readonly assessmentResult?: import("../runtime/result-assessment.ts").ToolResultAssessment;
  /** Host registration only; never supplied in model arguments. */
  readonly observation?: ToolObservationAdapter<TInput>;
  /** Existing executor's authorized immutable-file capture, for composed tools. */
  captureInputDependencies?(context: ToolExecutionContext, paths: readonly (string | ObservationInputReference)[]): Promise<readonly ObservationDependency[]>;
  readonly artifactVerification?: readonly import("../acceptance/verification-capabilities.ts").ArtifactVerificationCapability[];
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
  /** Trusted registration metadata, never parsed from model arguments. */
  readonly skillActionIdentity?: { readonly skillId: string; readonly packageHash: string; readonly executorId: string; readonly actionId: string };
  /** Source contract version for diagnostics; does not alter the provider schema. */
  readonly schemaVersion?: string;
  /** May narrow an already-granted Tool to its immutable resource/scope binding. */
  isAvailableInGrant?(grant: CapabilityGrant): boolean;
  /**
   * Host-owned effect on the observed resource, independent of replay safety.
   * Read tools may persist Runtime audit/results, but cannot mutate user or
   * external state. Effect metadata does not grant or revoke Run-authorized tool access.
   */
  readonly effect?: "read" | "write";
  readonly source?: ToolSourceDescriptor;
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
  readonly prepare: (call: ModelToolCall, excluded?: ReadonlySet<string>) => PreparedToolCall;
}

export class ToolRegistry {
  private readonly tools = new Map<string, RuntimeTool<unknown>>();
  private readonly plugins: readonly ToolExecutionPlugin[];
  private readonly temporalContext?: () => import("../runtime/runtime-clock.ts").EffectiveTemporalContext;

  /** Host-owned effect metadata; consulting it does not grant tool access. */
  effectOf(name: string): RuntimeTool["effect"] { return this.tools.get(name)?.effect; }

  getTool(name: string): RuntimeTool<unknown> | undefined { return this.tools.get(name); }

  operationNameOf(name: string): string { return this.tools.get(name)?.executionDelegate?.name ?? name; }

  withTools(tools: readonly RuntimeTool<unknown>[]): ToolRegistry {
    return new ToolRegistry([...this.tools.values(), ...tools], { plugins: this.plugins, temporalContext: this.temporalContext });
  }

  /** Kernel dispatch projection; cloning tools retains the same current-state reader. */
  withTemporalContext(temporalContext: () => import("../runtime/runtime-clock.ts").EffectiveTemporalContext): ToolRegistry {
    return new ToolRegistry([...this.tools.values()], { plugins: this.plugins, temporalContext });
  }

  constructor(tools: readonly RuntimeTool<unknown>[], options: { readonly plugins?: readonly ToolExecutionPlugin[]; readonly temporalContext?: () => import("../runtime/runtime-clock.ts").EffectiveTemporalContext } = {}) {
    this.plugins = Object.freeze([...(options.plugins ?? [])]);
    this.temporalContext = options.temporalContext;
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
    options: { readonly rejectedDraft?: ModelToolCall; readonly workspaceInputs?: readonly WorkspaceInput[]; readonly decisionLedger?: readonly RuntimeDecisionCommit[]; readonly contentBudget?: ToolContentBudget; readonly skillActivations?: readonly SkillActivation[];
      readonly currentSkillActivations?: () => readonly SkillActivation[]; readonly visibleToolNames?: ReadonlySet<string>;
      readonly currentWorkScope?: (bound: readonly RuntimeTool<unknown>[]) => ReadonlySet<string> | undefined } = {},
  ): MaterializedTools {
    const available = (tool: RuntimeTool<unknown>, scope: CapabilityGrant, activations: readonly SkillActivation[] | undefined) =>
      scope.allowedToolNames.has(tool.name)
      && (tool.executionDelegate === undefined || scope.allowedToolNames.has(tool.executionDelegate.name))
      && (tool.requiresSkillActivation === undefined || activations?.some(activation =>
        activationMatchesGrant(activation, scope) && activation.skillId === tool.requiresSkillActivation!.skillId
        && activation.contentHash === tool.requiresSkillActivation!.contentHash
        && activation.packageHash === tool.requiresSkillActivation!.packageHash) === true)
      && (tool.isAvailableInGrant?.(scope) ?? true);
    const authorized = [...this.tools.values()].filter(tool => available(tool, grant, options.skillActivations));
    const missingInputs = new Set<string>();
    const boundTools = authorized.flatMap(tool => {
      if (grant.directToolNames?.has(tool.name) === false) return [];
      const draft = options.rejectedDraft;
      const bound = tool.bindInputs?.((options.workspaceInputs ?? []).filter(input => inputStillGranted(input, grant)), grant,
        tool.builtin && tool.name === "computer_write_file" && draft && grant.allowedToolNames.has(draft.name)
          && grant.directToolNames?.has(draft.name) !== false ? draft : undefined);
      if (tool.bindInputs && !bound) missingInputs.add(tool.name);
      if (options.visibleToolNames?.has(tool.name) === false) return [];
      if (!tool.bindInputs) return [tool];
      return bound ? [{ ...tool, inputSchema: bound.inputSchema, parse: bound.parse }] : [];
    });
    const scopeNames = options.currentWorkScope?.(boundTools);
    const visible = scopeNames ? boundTools.filter(tool => scopeNames.has(tool.name)) : boundTools;
    const candidatesFor = (excluded?: ReadonlySet<string>, skillId?: string, scope = grant) => visible.filter(tool => !excluded?.has(tool.name) && tool.skillActionIdentity
      && (skillId === undefined || tool.skillActionIdentity.skillId === skillId)
      && scope.directToolNames?.has(tool.name) !== false
      && available(tool, scope, options.currentSkillActivations?.() ?? options.skillActivations))
      .slice(0, 8).map(tool => ({ toolName: tool.name, skillId: tool.skillActionIdentity!.skillId,
        executorId: tool.skillActionIdentity!.executorId, actionId: tool.skillActionIdentity!.actionId }));
    const byName = new Map(visible.map((tool) => [tool.name, tool]));
    const preparedContentTargets = new Set<string>();
    const definitionFor = (tool: RuntimeTool<unknown>): ModelToolDefinition => {
      // Dynamic authoring budgets and committed positions belong in Runtime
      // context. Tool definitions stay stable across recovery revisions.
      return { name: tool.name, description: tool.description, inputSchema: tool.inputSchema,
        ...(tool.source?.transport === "mcp" ? { decisionContextTransport: "runtime" as const } : {}) };
    };
    return {
      boundedContentTools: new Map(visible.flatMap(tool => tool.boundedContent === undefined ? [] : [[tool.name, tool.boundedContent] as const])),
      definitions: visible.map(definitionFor),
      completionPreparationDefinitions: visible
        .filter((tool) => tool.availableDuringCompletionPreparation === true)
        .map(definitionFor),
      prepare: (call, excluded) => {
        const tool = byName.get(call.name);
        if (tool === undefined) {
          const registered = this.tools.get(call.name);
          if (missingInputs.has(call.name)) throw invocationDenied("No authorized input Result is bound to this operation", {
            code: "missing_bound_input", phase: "prepare", toolName: call.name, operationToolName: call.name,
          });
          const hidden = authorized.some(tool => tool.name === call.name);
          const outsideWork = hidden && (options.visibleToolNames?.has(call.name) === false || scopeNames?.has(call.name) === false);
          const delegatedOnly = hidden && !outsideWork;
          const required = registered?.requiresSkillActivation;
          const root = required && grant.skillExecutionRoots.find(root => root.skillId === required.skillId);
          const hostAllowed = grant.allowedToolNames.has(call.name)
            && (registered?.executionDelegate === undefined || grant.allowedToolNames.has(registered.executionDelegate.name));
          const changed = required && root?.packageHash !== undefined && root.packageHash !== required.packageHash;
          const unbound = registered?.isAvailableInGrant?.(grant) === false;
          const code = outsideWork ? "outside_current_work_scope" : delegatedOnly ? "direct_invocation_not_allowed" : !hostAllowed ? "tool_not_authorized"
            : changed ? "skill_package_changed" : unbound ? "skill_binding_unbound" : required ? "skill_binding_inactive" : "tool_not_authorized";
          const candidates = delegatedOnly ? candidatesFor(excluded) : [];
          throw invocationDenied(outsideWork ? "This operation is outside the current admitted work. Correct the current-work decision rather than retrying or widening its tools."
            : delegatedOnly ? "This interface is delegated-only; use a current named Skill action and its native schema. The original task and inputs remain valid."
            : `Tool "${call.name}" is not available in this run`, {
            code, phase: "prepare", toolName: call.name, operationToolName: registered?.executionDelegate?.name ?? call.name,
            ...(required ? { binding: { state: !hostAllowed || unbound ? "unbound" : changed ? "changed" : "inactive",
              skillId: required.skillId, packageHash: required.packageHash } } : {}),
            ...(delegatedOnly ? { candidates,
              binding: { state: candidates.length ? "active" : "inactive" },
            } : {}),
          });
        }
        if (excluded?.has(call.name)) {
          const allowed = available(tool, grant, options.currentSkillActivations?.() ?? options.skillActivations)
            && grant.directToolNames?.has(call.name) !== false;
          throw invocationDenied(allowed ? "Operation was not exposed in this request" : "Tool authorization changed", {
            code: allowed ? "not_exposed_this_turn" : "tool_not_authorized", phase: "prepare",
            toolName: call.name, operationToolName: this.operationNameOf(call.name),
          });
        }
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
          if (tool.skillActionIdentity && details) Object.assign(details, {
            invocationDiagnostic: boundedInvocationDiagnostic({ code: "action_arguments_invalid", phase: "prepare",
              toolName: tool.name, operationToolName: tool.executionDelegate?.name ?? tool.name,
              ...(typeof details.path === "string" ? { field: details.path } : {}),
              binding: { state: "active", ...tool.skillActionIdentity },
            }), executionReceipt: notStartedReceipt,
          });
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
        const execute = async (suppliedContext: ToolExecutionContext): Promise<unknown> => {
          const context: ToolExecutionContext = { ...suppliedContext,
            ...(this.temporalContext === undefined ? {} : { temporalContext: this.temporalContext() }) };
          const assertCurrentActivation = (): void => {
            if (context.grant.directToolNames?.has(tool.name) === false || !context.grant.allowedToolNames.has(tool.name)
              || tool.executionDelegate && !context.grant.allowedToolNames.has(operation.name)
              || tool.isAvailableInGrant?.(context.grant) === false) throw invocationDenied(`Tool "${call.name}" is not bound to this execution scope`, {
                code: "tool_binding_unbound", phase: "preflight", toolName: tool.name, operationToolName: operation.name,
                ...(tool.skillActionIdentity ? { binding: { state: "unbound", ...tool.skillActionIdentity } } : {}),
              }, "FORBIDDEN");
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
          const failBeforeEffect = (error: unknown, phase: ToolInvocationDiagnostic["phase"]): unknown => {
            if (error instanceof AppError) {
              const existing = error.details?.invocationDiagnostic === undefined ? undefined
                : boundedInvocationDiagnostic(error.details.invocationDiagnostic as ToolInvocationDiagnostic);
              const required = tool.requiresSkillActivation;
              const identity = tool.skillActionIdentity;
              const expected = options.skillActivations?.find(activation => activation.skillId === required?.skillId);
              const active = required && (options.currentSkillActivations?.() ?? options.skillActivations)?.some(activation =>
                activationMatchesGrant(activation, context.grant) && activation.skillId === required.skillId
                && activation.contentHash === required.contentHash && activation.packageHash === required.packageHash && activation.activationId === expected?.activationId);
              const changed = error.code === "SKILL_PACKAGE_MUTATED";
              const reportedSkill = existing?.binding?.skillId;
              const reportedRoot = context.grant.skillExecutionRoots.find(root => root.skillId === reportedSkill);
              const reportedActive = reportedRoot && (options.currentSkillActivations?.() ?? options.skillActivations)?.some(activation =>
                activationMatchesGrant(activation, context.grant) && activation.skillId === reportedSkill && activation.packageHash === reportedRoot.packageHash);
              const diagnostic = boundedInvocationDiagnostic({
                code: changed ? "skill_package_changed" : String(error.details?.policyCode
                  ?? (error.code === "TOOL_EXECUTION_ERROR" && phase === "launch" ? "process_start_failed" : "tool_preflight_denied")), phase,
                ...existing,
                ...(required ? { binding: { state: changed ? "changed" : existing?.code === "tool_binding_unbound" ? "unbound" : active ? "active" : "inactive", ...identity, skillId: required.skillId, contentHash: required.contentHash, activationId: expected?.activationId } } : {}),
                ...(reportedSkill && existing?.code === "direct_invocation_not_allowed" ? { binding: { ...existing.binding!, state: reportedActive ? "active" as const : "inactive" as const } } : {}),
                toolName: tool.name, operationToolName: operation.name,
                // Suggestions are intersected with this request's actual authorized interfaces.
                ...(existing?.candidates ? { candidates: candidatesFor(excluded, undefined, context.grant).filter(candidate => existing.candidates!.some(reported => reported.toolName === candidate.toolName)) }
                  : existing?.code === "direct_invocation_not_allowed" ? { candidates: candidatesFor(excluded, existing.binding?.skillId, context.grant) } : {}),
              });
              return markActionFailedBeforeEffect(new AppError(error.code, error.message, error.status, {
                ...error.details, invocationDiagnostic: diagnostic, executionReceipt: preEffectReceipt(operation.name),
                // Private correlation is exact even when the public bounded diagnostic omits an opaque provider ID.
                ...(expected === undefined ? {} : { skillActivation: expected }),
              }));
            }
            return markActionFailedBeforeEffect(invocationDenied("Tool preflight failed before execution", {
              code: "tool_preflight_failed", phase, toolName: tool.name, operationToolName: operation.name,
            }));
          };
          if (tool.skillActionIdentity && tool.executionDelegate) delegatedInvocations.set(context, { identity: tool.skillActionIdentity,
            validate: async () => {
              try {
                assertCurrentActivation();
                await tool.preflight?.(context, input);
                assertCurrentActivation();
              } catch (error) { throw failBeforeEffect(error, "preflight"); }
            },
          });
          let phase: ToolInvocationDiagnostic["phase"] = "policy";
          try {
            assertCurrentActivation();
            for (const policyTool of tool.executionDelegate === undefined ? [tool] : [tool, operation]) {
              await evaluateToolExecutionPolicies(this.plugins, {
                call: policyTool === tool ? call : { ...call, name: operation.name, arguments: input },
                tool: policyTool, input, context,
              }, tool.name);
            }
            phase = "preflight";
            await tool.preflight?.(context, input);
            // Policy and preflight may await external work. Recheck at the
            // actual effect boundary, including the exact load instance.
            assertCurrentActivation();
          } catch (error) {
            throw failBeforeEffect(error, phase);
          }
          try {
            return await executeWithObservation({ adapter: tool.observation, context, input, execute: admittedContext => {
              const delegation = delegatedInvocations.get(context);
              if (delegation && admittedContext !== context) delegatedInvocations.set(admittedContext, delegation);
              return tool.execute(admittedContext, input);
            } });
          } catch (error) {
            // Only an executor/observation boundary can prove no effect began.
            // Remote exceptions and timeouts without that proof stay unknown.
            if (actionFailedBeforeExecution(error)) throw failBeforeEffect(error,
              error instanceof AppError && error.code === "TOOL_EXECUTION_ERROR" ? "launch" : "preflight");
            throw error;
          }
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

/** Same pre-effect host policy for registered tools and versioned kernel controls. */
export async function evaluateToolExecutionPolicies(plugins: readonly ToolExecutionPlugin[], input: ToolExecutionPluginInput,
  diagnosticToolName = input.tool.name): Promise<void> {
  for (const plugin of plugins) {
    let decision;
    try {
      decision = await plugin.evaluate(input);
    } catch {
      throw new AppError(
        "TOOL_POLICY_DENIED",
        `Tool execution plugin ${plugin.id}@${plugin.version} failed closed`,
        403,
        { pluginId: plugin.id, pluginVersion: plugin.version, toolName: diagnosticToolName, policyCode: "host_policy_failed_closed" },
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
          toolName: diagnosticToolName,
          policyCode: decision.code,
          ...(decision.ruleId === undefined ? {} : { ruleId: decision.ruleId }),
          ...(decision.diagnostic === undefined ? {} : { invocationDiagnostic: boundedInvocationDiagnostic(decision.diagnostic) }),
        },
      );
    }
    throw new AppError(
      "TOOL_POLICY_DENIED",
      `Tool execution plugin ${plugin.id}@${plugin.version} returned an invalid decision`,
      403,
      { pluginId: plugin.id, pluginVersion: plugin.version, toolName: diagnosticToolName, policyCode: "host_policy_invalid_decision" },
    );
  }
}
