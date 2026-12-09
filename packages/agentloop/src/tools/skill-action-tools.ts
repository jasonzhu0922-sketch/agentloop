import { createHash } from "node:crypto";
import { isAbsolute, relative } from "node:path";
import type { CapabilityGrant, JsonSchema } from "../runtime/contracts.ts";
import type { PrivateSkill } from "../skills/skill-service.ts";
import type { SkillExecutionAction, SkillExecutionEntrypoint } from "../skills/skill-execution-manifest.ts";
import { inspectSkillPackage } from "../skills/skill-package.ts";
import { materializeSkillInputSchema, validateSkillInput } from "../skills/skill-input-schema.ts";
import { AppError, badRequest, forbidden } from "../shared/errors.ts";
import type { RuntimeTool, ToolExecutionContext } from "./tool-registry.ts";
import { selectObservationText } from "../runtime/observation-identity.ts";

export function skillActionToolName(skill: Pick<PrivateSkill, "id" | "package">, executorId: string, actionId: string): string {
  return `skill_${createHash("sha256").update(JSON.stringify([skill.id, skill.package?.packageHash, executorId, actionId])).digest("hex").slice(0, 40)}`;
}

/** Package interfaces lower to the existing command Tool, never to a second executor. */
export function createSkillActionTools(input: {
  readonly commandTool: RuntimeTool<unknown> | undefined;
  readonly skills: readonly PrivateSkill[];
  readonly manifests: ReadonlyMap<string, readonly SkillExecutionEntrypoint[]>;
  readonly scope: Pick<CapabilityGrant, "actorUserId" | "runId" | "planId" | "stepId">;
  readonly deliveryTargetIds?: readonly string[];
}): RuntimeTool<unknown>[] {
  const commandTool = input.commandTool;
  if (commandTool === undefined) return [];
  const scope = Object.freeze({ ...input.scope });
  const tools: RuntimeTool<unknown>[] = [];
  const packageSkills = input.skills.filter(skill => skill.sourceKind === "package" && skill.package !== undefined);
  if (new Set(packageSkills.map(skill => skill.name)).size !== packageSkills.length) throw new Error("Duplicate Skill command-root name");
  for (const skill of input.skills) {
    if (skill.sourceKind !== "package" || skill.package === undefined) continue;
    const packageRoot = skill.package.root;
    const packageHash = skill.package.packageHash;
    for (const executor of input.manifests.get(skill.id) ?? []) for (const action of executor.actions) {
      const identity = Object.freeze({ skillId: skill.id, packageHash, executorId: executor.id, actionId: action.id });
      const name = skillActionToolName(skill, executor.id, action.id);
      const observationParameters = new WeakMap<object, Readonly<Record<string, unknown>>>();
      const schema: JsonSchema = {
        type: "object", additionalProperties: false,
        properties: { ...Object.fromEntries(action.inputs.map(entry => [entry.name, { ...materializeSkillInputSchema(entry.schema, entry.name), description: entry.description }])),
          ...(action.deliveryOutputs === undefined ? {} : { deliveryBindings: {
            type: "array", maxItems: action.deliveryOutputs.length,
            description: "Select admitted target and formal output slot before execution. Runtime binds the complete file set using observed identities. Use [] for support-only execution.",
            items: { type: "object", additionalProperties: false, required: ["targetId", "outputId"], properties: {
              targetId: { type: "string", ...(input.deliveryTargetIds?.length ? { enum: input.deliveryTargetIds } : {}) },
              outputId: { type: "string", enum: action.deliveryOutputs.map(slot => slot.id) },
            } },
          } }),
        },
        required: action.inputs.filter(entry => entry.required).map(entry => entry.name),
      };
      const isBound = (grant: CapabilityGrant): boolean => grant.actorUserId === scope.actorUserId && grant.runId === scope.runId
          && grant.planId === scope.planId && grant.stepId === scope.stepId
          && grant.allowedSkillIds.has(skill.id) && grant.allowedToolNames.has(name)
          && grant.allowedToolNames.has(commandTool.name)
          && grant.skillExecutionRoots.some(root => root.skillId === skill.id && root.path === packageRoot && root.cwd === `@skills/${skill.name}` && (root.packageHash === undefined || root.packageHash === packageHash));
      const assertScope = (context: ToolExecutionContext): void => {
        if (!isBound(context.grant)) {
          throw forbidden(`Skill action ${name} is not bound to this execution scope`);
        }
      };
      tools.push({
        name,
        ...(action.observation === undefined ? {} : { observation: {
          selections: action.observation.selections,
          acquisition: action.observation.acquisition,
          capture: async (context: ToolExecutionContext, value: unknown) => {
            assertScope(context);
            const recipe = action.observation!;
            const parameters = value !== null && typeof value === "object" ? observationParameters.get(value) : undefined;
            if (!parameters) throw forbidden("Observation inputs are not bound to this named Skill invocation");
            const inspected = await inspectSkillPackage(packageRoot);
            if (inspected.packageHash !== packageHash) throw forbidden("Observation implementation changed after authorization");
            const references = recipe.dependencyInputs.flatMap(name => {
              const path = parameters[name] as string;
              const selectors = recipe.dependencySelections?.find(entry => entry.input === name)?.selectors;
              return selectors ? selectors.map(selection => ({ path, selection })) : [{ path }];
            });
            if (references.length && !commandTool.captureInputDependencies) throw forbidden("Command executor cannot capture observation dependencies");
            const dependencies = references.length ? await commandTool.captureInputDependencies!(context, references) : [];
            const effective = Object.fromEntries(recipe.semanticInputs.map(name => {
              const selectors = recipe.argumentSelections?.find(entry => entry.input === name)?.selectors;
              if (!selectors) return [name, parameters[name]];
              const serialized = JSON.stringify(parameters[name]);
              return [name, selectors.map(selector => {
                const value = selectObservationText(serialized, selector);
                if (value === undefined) throw forbidden("Declared semantic argument selection is absent");
                return { selector, value };
              })];
            }));
            return { capability: `skill:${skill.id}:${executor.id}:${action.id}:${recipe.capability}`,
              recipeVersion: recipe.schema, implementationVersion: packageHash,
              arguments: { effective,
                ...(parameters.deliveryBindings === undefined ? {} : { deliveryBindings: parameters.deliveryBindings }) },
              dependencies, sourceScope: recipe.source,
              publication: Object.fromEntries(recipe.publicationInputs.map(key => [key, parameters[key]])) };
          },
        } }),
        requiresSkillActivation: { skillId: skill.id, contentHash: skill.contentHash, packageHash },
        isAvailableInGrant: isBound,
        executionDelegate: commandTool,
        skillActionIdentity: identity,
        schemaVersion: executor.schemaVersion,
        description: `${skill.name}/${executor.id}/${action.id}: ${action.description} Result: ${action.result}`,
        source: { id: `skill:${skill.id}:${packageHash}`, toolName: action.id, transport: "command", capabilities: [] },
        inputSchema: schema,
        // A package cannot weaken the command transport's audited effect or replay boundary.
        effect: commandTool.effect,
        executionMode: commandTool.executionMode,
        replaySafe: commandTool.replaySafe && action.replayPolicy === "safe",
        timeoutMs: commandTool.timeoutMs,
        executionTimeoutMs: commandTool.executionTimeoutMs,
        maxResultCharacters: commandTool.maxResultCharacters,
        parse: value => {
          try {
            validateSkillInput(value, schema);
            const parameters = value as Record<string, unknown>;
            const selections = (parameters.deliveryBindings ?? []) as { targetId: string; outputId: string }[];
            if (new Set(selections.map(item => item.targetId)).size !== selections.length
              || new Set(selections.map(item => item.outputId)).size !== selections.length) throw badRequest("Select each target and complete output slot at most once");
            const outputBindings = selections.flatMap(selection => action.deliveryOutputs!.find(slot => slot.id === selection.outputId)!.pathInputs.map(name => {
              const path = parameters[name] as string;
              const relative = path.startsWith("@workspace/") ? path.slice("@workspace/".length) : path;
              if (!relative || relative.startsWith("/") || relative.startsWith("@") || relative.includes("\\")
                || relative.split("/").some(part => !part || part === "." || part === "..")) throw badRequest("Formal outputs require a workspace-relative path");
              return { targetId: selection.targetId, path: relative };
            }));
            for (const entry of action.inputs.filter(entry => entry.evidenceInput !== undefined)) {
              if (!(parameters[entry.name] as string).startsWith("@workspace/")) throw badRequest("Evidence inputs require an explicit @workspace/<relative-path> reference", {
                code: "invalid_tool_argument", path: `/${entry.name}`, keyword: "workspace_reference_required", expectedType: "string",
              });
            }
            for (const name of action.observation?.dependencyInputs ?? []) {
              if (!(parameters[name] as string).startsWith("@workspace/")) throw badRequest("Observation dependencies require an explicit @workspace reference");
            }
            const args = renderSkillActionArguments(executor, action, parameters);
            const computationPaths = (action.computationInputs ?? []).map(name => ({ path: parameters[name] as string }));
            const commandInput = commandTool.parse({
              command: executor.command, cwd: `@skills/${skill.name}`, args,
              ...(action.timeoutMs === undefined ? {} : { timeoutMs: action.timeoutMs }),
              ...(computationPaths.length === 0 ? {} : { computationInputs: computationPaths }),
              ...(parameters.deliveryBindings === undefined ? {} : { outputBindings }),
            });
            const parsed = { ...(commandInput as Record<string, unknown>), skillActionBinding: { ...identity,
              deliveryOutputs: (action.deliveryOutputs ?? []).map(slot => ({ id: slot.id,
                paths: slot.pathInputs.map(name => String(parameters[name]).replace(/^@workspace\//u, "")) })),
            } };
            observationParameters.set(parsed, JSON.parse(JSON.stringify(parameters)));
            return freezeActionInput(parsed);
          } catch (error) {
            if (!(error instanceof AppError) || error.code !== "BAD_REQUEST") throw error;
            throw badRequest(error.message, {
              code: "invalid_tool_argument", phase: "prepare", ...identity,
              schemaVersion: executor.schemaVersion,
              actionInputDiagnostic: {
                schema: "agentloop.actionInputDiagnostic/v1", stage: "prepare", action: identity,
                schemaVersion: executor.schemaVersion,
                ...(inputDigest(value) === undefined ? {} : { inputDigest: inputDigest(value) }),
                jsonPointer: typeof error.details?.path === "string" && error.details.path.startsWith("/") ? error.details.path : "/",
                category: typeof error.details?.keyword === "string" ? error.details.keyword : "contract_validation",
                allowedStructure: error.details?.issues ?? error.details?.expectedType ?? schema,
                executed: false, sideEffect: "none", safeToRetry: true,
                repairScope: typeof error.details?.path === "string" && error.details.path.startsWith("/") ? error.details.path : "/",
              },
              schemaRef: `agentloop.executors.json#/executors/${(input.manifests.get(skill.id) ?? []).indexOf(executor)}/actions/${executor.actions.indexOf(action)}/inputs`,
              executionReceipt: { schema: "agentloop.commandExecutionReceipt/v1", startState: "not_started", completionState: "not_started", effectScope: "none" },
              ...(error.details ?? {}), tool: name,
            });
          }
        },
        preflight: async (context, value) => {
          assertScope(context);
          if (((value as { outputBindings?: { targetId: string }[] }).outputBindings ?? [])
            .some(binding => !context.grant.artifactTargetIds?.includes(binding.targetId))) throw forbidden("Skill output target is not admitted in this step");
          const inspected = await inspectSkillPackage(packageRoot);
          if (inspected.packageHash !== packageHash) throw new AppError("SKILL_PACKAGE_MUTATED", `Skill ${skill.id} differs from the authorized installation`, 409, identity);
          await commandTool.preflight?.(context, value);
        },
        execute: async (context, value) => {
          assertScope(context);
          const result = await commandTool.execute(context, value);
          const outputs = (value as { skillActionBinding?: { deliveryOutputs?: { id: string; paths: string[] }[] } }).skillActionBinding?.deliveryOutputs ?? [];
          const record = result as Record<string, unknown>;
          const repairProgress = await bindSkillRepairProgress(commandTool, context, record, identity);
          const binding = record.deliveryBinding as Record<string, unknown> | undefined;
          // Only the package contract distinguishes formal slots from support
          // side effects. Do not call a complete selection partial merely
          // because the generator also wrote input data or intermediates.
          const formalPaths = new Set(outputs.flatMap(slot => slot.paths));
          const observedPaths = Array.isArray(binding?.observedPaths) ? binding.observedPaths as string[] : [];
          const declared = (value as { outputBindings?: { targetId: string; path: string }[] }).outputBindings;
          const complete = declared !== undefined && declared.length > 0
            && (record.outputArtifacts as { path: string; sha256?: string; bytes?: number }[] | undefined)?.length === declared.length
            && (record.outputArtifacts as { sha256?: string; bytes?: number }[]).every(file => file.sha256 && (file.bytes ?? 0) > 0);
          const actionInputDiagnostic = actionInputRejection(record.stdout, record.stderr, {
            identity, schemaVersion: executor.schemaVersion, action,
            inputDigest: value !== null && typeof value === "object" ? inputDigest(observationParameters.get(value) ?? value) : undefined,
          });
          return { ...record,
            ...(actionInputDiagnostic === undefined ? {} : { actionInputDiagnostic }),
            ...(repairProgress === undefined ? {} : { repairProgress }),
            ...(binding === undefined || outputs.length === 0 ? {} : { deliveryBinding: { ...binding,
              ...(complete ? { status: "explicit" } : {}),
              formalOutputPaths: [...formalPaths], supportPaths: observedPaths.filter(path => !formalPaths.has(path)),
              unboundObservedPaths: observedPaths.filter(path => formalPaths.has(path) && !declared?.some(file => file.path === path)),
            } }),
            skillAction: { schema: "agentloop.skillActionInvocation/v1", tool: name, ...identity,
            deliveryOutputs: outputs,
            effect: action.effect, replayPolicy: action.replayPolicy } };
        },
      });
    }
  }
  if (new Set(tools.map(tool => tool.name)).size !== tools.length) throw new Error("Duplicate Skill action tool identity");
  return tools;
}

/**
 * Package handlers can report a schema/handler mismatch without asking the
 * kernel to infer domain rules from error prose. Only this bounded envelope is
 * promoted into a machine-readable Runtime diagnostic.
 */
function actionInputRejection(stdout: unknown, stderr: unknown, input: {
  readonly identity: Readonly<Record<string, string>>;
  readonly schemaVersion: string;
  readonly action: SkillExecutionAction;
  readonly inputDigest?: string;
}): Record<string, unknown> | undefined {
  for (const candidate of [stdout, stderr]) {
    if (typeof candidate !== "string" || candidate.length > 16_384) continue;
    let value: unknown;
    try { value = JSON.parse(candidate); } catch { continue; }
    if (value === null || typeof value !== "object" || Array.isArray(value)) continue;
    const rejection = value as Record<string, unknown>;
    if (rejection.schema !== "agentloop.skillActionInputRejection/v1"
      || typeof rejection.code !== "string" || !/^[A-Za-z0-9_.:-]{1,120}$/u.test(rejection.code)
      || typeof rejection.jsonPointer !== "string" || rejection.jsonPointer.length > 256
      || (rejection.jsonPointer !== "" && !rejection.jsonPointer.startsWith("/"))
      || typeof rejection.category !== "string" || !/^[A-Za-z0-9_.:-]{1,80}$/u.test(rejection.category)
      || rejection.executed !== false || rejection.sideEffect !== "none") continue;
    const allowedStructure = boundedJsonShape(rejection.allowedStructure, 0);
    if (allowedStructure === undefined) continue;
    const safeToRetry = rejection.safeToRetry === true && input.action.effect === "read" && input.action.replayPolicy === "safe";
    const repairScope = typeof rejection.repairScope === "string" && rejection.repairScope.length <= 256
      && (rejection.repairScope === "" || rejection.repairScope.startsWith("/")) ? rejection.repairScope : rejection.jsonPointer;
    return {
      schema: "agentloop.actionInputDiagnostic/v1", stage: "handler", action: input.identity,
      schemaVersion: input.schemaVersion, code: rejection.code,
      ...(input.inputDigest === undefined ? {} : { inputDigest: input.inputDigest }),
      jsonPointer: rejection.jsonPointer || "/", category: rejection.category,
      allowedStructure, executed: false, sideEffect: "none", safeToRetry, repairScope: repairScope || "/",
    };
  }
  return undefined;
}

function inputDigest(value: unknown): string | undefined {
  try { return createHash("sha256").update(stableJson(value)).digest("hex"); }
  catch { return undefined; }
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value !== null && typeof value === "object") return `{${Object.keys(value).sort().map(key =>
    `${JSON.stringify(key)}:${stableJson((value as Record<string, unknown>)[key])}`).join(",")}}`;
  const encoded = JSON.stringify(value);
  if (encoded === undefined) throw new TypeError("Action input is not JSON serializable");
  return encoded;
}

function boundedJsonShape(value: unknown, depth: number): unknown | undefined {
  if (depth > 5) return undefined;
  if (value === null || typeof value === "boolean" || typeof value === "number") return value;
  if (typeof value === "string") return value.length <= 240 ? value : undefined;
  if (Array.isArray(value)) return value.length <= 32 ? value.map(item => boundedJsonShape(item, depth + 1)).every(item => item !== undefined)
    ? value : undefined : undefined;
  if (value === null || typeof value !== "object") return undefined;
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length > 32) return undefined;
  const output: Record<string, unknown> = {};
  for (const [key, item] of entries) {
    if (key.length > 120) return undefined;
    const bounded = boundedJsonShape(item, depth + 1);
    if (bounded === undefined) return undefined;
    output[key] = bounded;
  }
  return output;
}

/** The installed package owns check meanings; Runtime only binds the reported
 * observations to authorized, unchanged source bytes. No stdout heuristics or
 * artifact acceptance is inferred from a successful intermediate check.
 */
async function bindSkillRepairProgress(command: RuntimeTool<unknown>, context: ToolExecutionContext,
  result: Record<string, unknown>, identity: Readonly<Record<string, string>>) {
  if (result.truncated === true || result.timedOut === true || result.signal !== null || typeof result.stdout !== "string"
    || !command.captureInputDependencies) return undefined;
  let observation: any;
  try { observation = JSON.parse(result.stdout).repairObservation; } catch { return undefined; }
  if (observation?.schema !== "agentloop.repairObservation/v1" || !Array.isArray(observation.sources)
    || observation.sources.length < 1 || observation.sources.length > 64 || !Array.isArray(observation.checks)
    || observation.checks.length < 1 || observation.checks.length > 32) return undefined;
  const sources: { path: string; sha256: string }[] = [];
  for (const source of observation.sources) {
    if (typeof source?.path !== "string" || !/^[a-f0-9]{64}$/.test(source.sha256)) return undefined;
    const path = isAbsolute(source.path) ? relative(context.grant.workspaceRoot!, source.path) : source.path;
    if (path === ".." || path.startsWith("../") || isAbsolute(path)) return undefined;
    sources.push({ path, sha256: source.sha256 });
  }
  const checks: { id: string; passed: boolean }[] = [];
  for (const check of observation.checks) {
    if (typeof check?.id !== "string" || check.id.length < 1 || check.id.length > 128 || typeof check.passed !== "boolean"
      || checks.some(existing => existing.id === check.id)) return undefined;
    checks.push({ id: check.id, passed: check.passed });
  }
  try {
    const captured = await command.captureInputDependencies(context, sources.map(source => source.path));
    if (captured.length !== sources.length || captured.some((source, index) => source.sha256 !== sources[index]!.sha256)) return undefined;
    return { schema: "agentloop.skillRepairProgress/v1", skill: identity, sourceRefs: captured, checks };
  } catch { return undefined; /* Unverified progress never changes the operation's original outcome. */ }
}

export function renderSkillActionArguments(executor: SkillExecutionEntrypoint, action: SkillExecutionAction, parameters: Readonly<Record<string, unknown>>): string[] {
  let omitted = false;
  return [executor.script, ...action.args.flatMap(template => {
    const token = /^\{\{([^{}]+)\}\}$/u.exec(template)?.[1];
    if (token === undefined) return [template];
    if (!Object.hasOwn(parameters, token)) { omitted = true; return []; }
    if (omitted) throw badRequest("Optional positional inputs must be supplied as a contiguous prefix", { code: "invalid_tool_argument", path: `/${token}`, keyword: "optional_argument_gap" });
    const declaration = action.inputs.find(entry => entry.name === token)!;
    return [declaration.serialization === "text" ? parameters[token] as string : JSON.stringify(parameters[token])];
  })];
}

/** A parsed native action is a fixed invocation, even across asynchronous policy hooks. */
function freezeActionInput<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const entry of Object.values(value)) freezeActionInput(entry);
    Object.freeze(value);
  }
  return value;
}
