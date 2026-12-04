import { createHash } from "node:crypto";
import type { CapabilityGrant, JsonSchema } from "../runtime/contracts.ts";
import type { PrivateSkill } from "../skills/skill-service.ts";
import type { SkillExecutionAction, SkillExecutionEntrypoint } from "../skills/skill-execution-manifest.ts";
import { inspectSkillPackage } from "../skills/skill-package.ts";
import { validateSkillInput } from "../skills/skill-input-schema.ts";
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
        properties: { ...Object.fromEntries(action.inputs.map(entry => [entry.name, { ...entry.schema, description: entry.description }])),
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
          && grant.skillExecutionRoots.some(root => root.skillId === skill.id && root.path === packageRoot && root.cwd === `@skills/${skill.name}`);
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
            return parsed;
          } catch (error) {
            if (!(error instanceof AppError) || error.code !== "BAD_REQUEST") throw error;
            throw badRequest(error.message, {
              code: "invalid_tool_argument", phase: "prepare", ...identity,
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
          return { ...record,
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
