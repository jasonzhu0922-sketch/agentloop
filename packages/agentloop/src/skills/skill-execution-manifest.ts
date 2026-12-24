import { canonicalArtifactFormatFamily } from "../shared/artifact-format.ts";
import { promises as fs } from "node:fs";
import { resolve, sep } from "node:path";
import type { JsonSchema } from "../runtime/contracts.ts";
import { assertSkillInputSchema } from "./skill-input-schema.ts";
import { AppError } from "../shared/errors.ts";
import { assertSelections, validSelector, type SkillObservationRecipe, type ObservationSelector, type ObservationSelection } from "../runtime/observation-identity.ts";

export const SKILL_EXECUTION_MANIFEST_FILE = "agentloop.executors.json";

export interface SkillExecutionInput {
  readonly name: string;
  readonly description: string;
  readonly required: boolean;
  readonly schema: JsonSchema;
  readonly serialization: "text" | "json";
  /**
   * A path-valued input whose bytes must be captured by Runtime when this
   * action publishes workflow evidence.  This is provenance, not a domain
   * schema: the Skill still owns how it interprets those bytes.
   */
  readonly evidenceInput?: "immutable_workspace_artifact";
}

export interface SkillExecutionDecisionBinding {
  readonly labelInputs?: readonly string[];
  readonly identityRefInputs?: readonly string[];
  readonly selectedOptionIdInputs?: readonly string[];
}

export interface SkillExecutionAction {
  readonly observation?: SkillObservationRecipe;
  readonly sourceKinds?: readonly string[];
  readonly id: string;
  readonly description: string;
  readonly inputs: readonly SkillExecutionInput[];
  readonly args: readonly string[];
  readonly result: string;
  readonly effect: "read" | "write";
  readonly replayPolicy: "never" | "safe";
  readonly timeoutMs?: number;
  /**
   * Runtime-neutral evidence vocabulary published by this package action.
   * The package owns the computation and the result schema; Runtime only uses
   * this declaration to order a bound workflow before a dependent delivery.
   */
  readonly producesEvidenceKinds: readonly string[];
  /**
   * Opt-in command-computation inputs.  These names must refer to declared
   * immutable evidence inputs; provenance alone never makes an action a
   * command computation.
   */
  readonly computationInputs?: readonly string[];
  readonly decisionBinding?: SkillExecutionDecisionBinding;
  /** Each slot is a complete formal file set; other files remain support material. */
  readonly deliveryOutputs?: readonly { readonly id: string; readonly pathInputs: readonly string[]; readonly required?: boolean; readonly kind?: string; readonly format?: string }[];
}

/** One manifest output contract for Admission and the granted action schema. */
export function skillDeliveryOutputTargets(
  slot: NonNullable<SkillExecutionAction["deliveryOutputs"]>[number],
  targets: readonly { readonly id: string; readonly kind?: string; readonly format?: string }[],
): string[] {
  return targets.filter(target => (!slot.kind || !target.kind || target.kind === slot.kind)
    && (!slot.format || !target.format || canonicalArtifactFormatFamily(slot.format) === canonicalArtifactFormatFamily(target.format)))
    .map(target => target.id);
}

export interface SkillDeliverySelection {
  readonly outputId: string;
  readonly targetId: string;
}

/** A view of the admitted targets and the package's formal output slots.
 * No observed path, file name or model prose participates in this relation. */
export function resolveSkillDeliveryOutputs(action: SkillExecutionAction,
  targets: Parameters<typeof skillDeliveryOutputTargets>[1],
): { kind: "incompatible" | "determined" | "choice_required"; bindings: readonly SkillDeliverySelection[] } {
  const slots = action.deliveryOutputs ?? [];
  const choices = slots.map(slot => skillDeliveryOutputTargets(slot, targets));
  const match = (excluded?: SkillDeliverySelection) => {
    const owners = new Map<string, number>();
    const assigned = new Map<number, string>();
    const occupy = (slot: number, seen: Set<string>): boolean => choices[slot]!.some(id => {
      if (seen.has(id) || excluded?.outputId === slots[slot]!.id && excluded.targetId === id) return false;
      seen.add(id);
      const previous = owners.get(id);
      if (previous !== undefined && !occupy(previous, seen)) return false;
      owners.set(id, slot);
      assigned.set(slot, id);
      return true;
    });
    // Preserve mandatory output coverage while finding the maximal binding
    // of the current work's other formal slots. Unmatched outputs in support
    // work never acquire a user delivery obligation.
    for (let i = 0; i < slots.length; i++) if (slots[i]!.required && !occupy(i, new Set())) return;
    for (let i = 0; i < slots.length; i++) if (!slots[i]!.required) occupy(i, new Set());
    return [...assigned].sort(([a], [b]) => a - b).map(([index, targetId]) => ({ outputId: slots[index]!.id, targetId }));
  };
  const bindings = match();
  if (!bindings) return { kind: "incompatible", bindings: [] };
  // Every distinct maximal mapping omits at least one edge from this one.
  // Reuse the same matching constraints to prove uniqueness without choosing
  // by registration order or enumerating a factorial number of assignments.
  const determined = bindings.filter(edge => match(edge)?.length !== bindings.length);
  return { kind: determined.length === bindings.length ? "determined" : "choice_required", bindings: determined };
}

export function canBindSkillDeliveryOutputs(action: SkillExecutionAction,
  targets: Parameters<typeof skillDeliveryOutputTargets>[1],
): boolean {
  return resolveSkillDeliveryOutputs(action, targets).kind !== "incompatible";
}

export interface SkillExecutionEntrypoint {
  /** Exact package contract version that declared these executable inputs. */
  readonly schemaVersion: "agentloop.skillExecutors/v2" | "agentloop.skillExecutors/v3";
  readonly id: string;
  readonly description: string;
  readonly command: string;
  readonly script: string;
  readonly actions: readonly SkillExecutionAction[];
}

/**
 * Read a package-owned execution interface for model guidance. This describes
 * how to invoke an already-authorized Skill asset; it grants no capability and
 * does not participate in Runtime state transitions.
 */
export async function readSkillExecutionManifest(packageRoot: string): Promise<readonly SkillExecutionEntrypoint[]> {
  const path = resolve(packageRoot, SKILL_EXECUTION_MANIFEST_FILE);
  let content: string;
  try {
    content = await fs.readFile(path, "utf8");
  } catch (error: unknown) {
    if (isMissingFile(error)) return [];
    throw new Error(`Unable to read ${SKILL_EXECUTION_MANIFEST_FILE}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (content.length > 64_000) throw new Error(`${SKILL_EXECUTION_MANIFEST_FILE} exceeds 64000 characters`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    throw new Error(`${SKILL_EXECUTION_MANIFEST_FILE} is not valid JSON`);
  }
  return freezeManifest(parseManifest(parsed));
}

function parseManifest(value: unknown): readonly SkillExecutionEntrypoint[] {
  const root = record(value, "Skill execution manifest");
  if (root.schema !== "agentloop.skillExecutors/v2" && root.schema !== "agentloop.skillExecutors/v3") throw new AppError("SKILL_PACKAGE_INVALID", "Skill execution manifest requires agentloop.skillExecutors/v2 or v3; migrate inputs to explicit schema/serialization and declare effect/replayPolicy (no legacy execution)", 422,
    { reason: "skill_execution_manifest_version_unsupported", expectedSchema: "agentloop.skillExecutors/v2", ...(typeof root.schema === "string" ? { actualSchema: root.schema } : {}) });
  assertKeys(root, ["schema", "executors"], "Skill execution manifest");
  const executors = array(root.executors, "Skill execution manifest executors", 1, 16);
  const schemaVersion = root.schema as SkillExecutionEntrypoint["schemaVersion"];
  const parsed = executors.map((entry) => parseEntrypoint(entry, schemaVersion, schemaVersion === "agentloop.skillExecutors/v3"));
  if (new Set(parsed.map(entry => entry.id)).size !== parsed.length) throw new Error("Skill executor ids must be unique");
  return parsed;
}

function parseEntrypoint(value: unknown, schemaVersion: SkillExecutionEntrypoint["schemaVersion"], observationEnabled: boolean): SkillExecutionEntrypoint {
  const entry = record(value, "Skill executor");
  assertKeys(entry, ["id", "description", "command", "script", "actions"], "Skill executor");
  const id = identifier(entry.id, "Skill executor id");
  const description = text(entry.description, "Skill executor description", 500);
  const command = text(entry.command, "Skill executor command", 120);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._+-]*$/u.test(command)) throw new Error("Skill executor command must be a bare executable name");
  const script = relativePath(entry.script, "Skill executor script");
  const actions = array(entry.actions, "Skill executor actions", 1, 32).map((action) => parseAction(action, observationEnabled));
  if (new Set(actions.map((action) => action.id)).size !== actions.length) throw new Error("Skill executor action ids must be unique");
  return { schemaVersion, id, description, command, script, actions };
}

function parseAction(value: unknown, observationEnabled: boolean): SkillExecutionAction {
  const action = record(value, "Skill executor action");
  assertKeys(action, ["id", "description", "inputs", "args", "result", "sourceKinds", "producesEvidenceKinds", "computationInputs", "decisionBinding", "deliveryOutputs", "effect", "replayPolicy", "timeoutMs", ...(observationEnabled ? ["observation"] : [])], "Skill executor action");
  const id = identifier(action.id, "Skill executor action id");
  const description = text(action.description, "Skill executor action description", 500);
  const inputs = array(action.inputs, "Skill executor action inputs", 0, 16).map((input) => parseInput(input));
  if (new Set(inputs.map((input) => input.name)).size !== inputs.length) throw new Error("Skill executor action input names must be unique");
  if (inputs.some(input => input.name === "deliveryBindings")) throw new Error("deliveryBindings is reserved for Runtime target selection");
  const args = array(action.args, "Skill executor action args", 1, 32)
    .map((argument) => {
      if (typeof argument !== "string" || argument.length > 2_000 || argument.includes("\0")) throw new Error(`Skill executor action ${id} argument must be a NUL-free string of at most 2000 characters`);
      return argument;
    });
  for (const argument of args) {
    const tokens = [...argument.matchAll(/\{\{([^{}]+)\}\}/gu)];
    if (argument.replace(/\{\{[^{}]+\}\}/gu, "").includes("{{") || argument.replace(/\{\{[^{}]+\}\}/gu, "").includes("}}")) throw new Error(`Skill executor action ${id} has malformed placeholder`);
    for (const token of tokens) {
      const input = inputs.find(input => input.name === token[1]);
      if (input === undefined) throw new Error(`Skill executor action ${id} references undeclared input ${token[1]}`);
      if (argument !== token[0]) throw new Error(`Skill executor action ${id} input ${input.name} must occupy one complete argument`);
    }
  }
  for (const input of inputs) {
    if (!args.some((argument) => argument.includes(`{{${input.name}}}`))) {
      throw new Error(`Skill executor action ${id} does not use declared input ${input.name}`);
    }
  }
  let optionalSuffix = false;
  for (const argument of args) {
    const declaration = inputs.find(entry => argument === `{{${entry.name}}}`);
    if (declaration?.required === false) optionalSuffix = true;
    else if (optionalSuffix) throw new Error(`Skill executor action ${id} optional inputs must form a positional argument suffix`);
  }
  for (const input of inputs.filter((entry) => entry.evidenceInput !== undefined)) {
    if (args.filter(argument => argument === `{{${input.name}}}`).length !== 1) {
      throw new Error(`Skill executor action ${id} evidenceInput ${input.name} must occupy exactly one complete argument`);
    }
  }
  const result = text(action.result, "Skill executor action result", 500);
  if (action.effect !== "read" && action.effect !== "write") throw new Error(`Skill executor action ${id} must declare effect read/write`);
  if (action.replayPolicy !== "never" && action.replayPolicy !== "safe") throw new Error(`Skill executor action ${id} must declare replayPolicy never/safe`);
  if (action.timeoutMs !== undefined && (!Number.isSafeInteger(action.timeoutMs) || (action.timeoutMs as number) < 100 || (action.timeoutMs as number) > 300_000)) throw new Error(`Skill executor action ${id} timeoutMs must be an integer between 100 and 300000`);
  const producesEvidenceKinds = optionalEvidenceKinds(action.producesEvidenceKinds, id);
  if (producesEvidenceKinds.length && inputs.some(entry => entry.evidenceInput !== undefined && !entry.required)) {
    throw new Error("Skill executor action publishing evidence requires every evidenceInput");
  }
  const computationInputs = action.computationInputs === undefined ? undefined
    : array(action.computationInputs, `Skill executor action ${id} computationInputs`, 1, 16)
      .map(name => identifier(name, `Skill executor action ${id} computation input`));
  if (computationInputs !== undefined && (new Set(computationInputs).size !== computationInputs.length
    || computationInputs.some(name => !inputs.some(input => input.name === name && input.required && input.evidenceInput !== undefined)))) {
    throw new Error(`Skill executor action ${id} computationInputs must be unique declared evidenceInput names`);
  }
  const decisionBinding = parseDecisionBinding(action.decisionBinding, inputs, id);
  const deliveryOutputs = action.deliveryOutputs === undefined ? undefined
    : array(action.deliveryOutputs, "deliveryOutputs", 1, 16).map(value => {
      const slot = record(value, "delivery output");
      assertKeys(slot, ["id", "pathInputs", "required", "kind", "format"], "delivery output");
      const pathInputs = array(slot.pathInputs, "delivery output pathInputs", 1, 64).map(name => identifier(name, "delivery output input"));
      if (new Set(pathInputs).size !== pathInputs.length || pathInputs.some(name => !inputs.some(input => input.name === name
        && input.required && input.serialization === "text" && input.evidenceInput === undefined))) {
        throw new Error("delivery output paths must reference unique required text inputs, distinct from evidence inputs");
      }
      if (slot.required !== undefined && typeof slot.required !== "boolean") throw new Error("delivery output required must be boolean");
      if (slot.required === true && typeof slot.kind !== "string") throw new Error("required delivery outputs declare their file kind");
      return { id: identifier(slot.id, "delivery output id"), pathInputs,
        ...(slot.required === undefined ? {} : { required: slot.required as boolean }),
        ...(slot.kind === undefined ? {} : { kind: text(slot.kind, "delivery output kind", 80) }),
        ...(slot.format === undefined ? {} : { format: text(slot.format, "delivery output format", 32) }) };
    });
  if (deliveryOutputs !== undefined && (action.effect !== "write"
    || new Set(deliveryOutputs.map(slot => slot.id)).size !== deliveryOutputs.length
    || new Set(deliveryOutputs.flatMap(slot => slot.pathInputs)).size !== deliveryOutputs.flatMap(slot => slot.pathInputs).length)) {
    throw new Error("deliveryOutputs require a write action and disjoint, uniquely named file sets");
  }
  return {
    id,
    description,
    inputs,
    args,
    result,
    effect: action.effect,
    replayPolicy: action.replayPolicy,
    ...(action.timeoutMs === undefined ? {} : { timeoutMs: action.timeoutMs as number }),
    producesEvidenceKinds,
    ...(action.sourceKinds === undefined ? {} : { sourceKinds: array(action.sourceKinds, "action sourceKinds", 1, 16).map(kind => identifier(kind, "source kind")) }),
    ...(action.observation === undefined ? {} : { observation: parseObservationRecipe(action.observation, inputs) }),
    ...(computationInputs === undefined ? {} : { computationInputs }),
    ...(decisionBinding === undefined ? {} : { decisionBinding }),
    ...(deliveryOutputs === undefined ? {} : { deliveryOutputs }),
  };
}

function parseObservationRecipe(value: unknown, inputs: readonly SkillExecutionInput[]): SkillObservationRecipe {
  const recipe = record(value, "observation recipe");
  assertKeys(recipe, ["schema", "capability", "source", "semanticInputs", "dependencyInputs", "publicationInputs", "selections", "acquisition", "argumentSelections", "dependencySelections"], "observation recipe");
  if (recipe.schema !== "agentloop.observationRecipe/v1") throw new Error("Unsupported observation recipe version");
  const names = (key: string) => array(recipe[key], key, 0, 16).map(name => identifier(name, key));
  const semanticInputs = names("semanticInputs"), dependencyInputs = names("dependencyInputs"), publicationInputs = names("publicationInputs");
  const all = [...semanticInputs, ...dependencyInputs, ...publicationInputs];
  if (new Set(all).size !== all.length || all.length !== inputs.length || all.some(name => !inputs.some(input => input.name === name))) {
    throw new Error("Observation recipe must assign every declared input exactly one role");
  }
  if (dependencyInputs.some(name => !inputs.some(input => input.name === name && input.required && input.serialization === "text"))) {
    throw new Error("Observation dependency inputs must be required text paths");
  }
  const source = record(recipe.source, "observation source");
  assertKeys(source, ["id", "version"], "observation source");
  const selector = (value: unknown, role: boolean): ObservationSelector => {
    const item = record(value, "observation selector");
    assertKeys(item, ["pointer", "encoding", "select", ...(role ? ["role"] : [])], "observation selector");
    if (!validSelector(item)) throw new Error("Invalid observation selector; decoding a JSON string must be explicit");
    return { pointer: item.pointer, ...(item.encoding ? { encoding: item.encoding } : {}), ...(item.select === undefined ? {} : { select: item.select as string }) };
  };
  const selections = array(recipe.selections, "observation selections", 1, 32).map(value => {
    const item = record(value, "observation selection");
    return { ...selector(value, true), role: item.role } as ObservationSelection;
  });
  assertSelections(selections);
  const inputSelections = (key: string, allowed: readonly string[]) => {
    if (recipe[key] === undefined) return undefined;
    const entries = array(recipe[key], key, 1, 16).map(value => {
      const entry = record(value, key);
      assertKeys(entry, ["input", "selectors"], key);
      const name = identifier(entry.input, `${key}.input`);
      if (!allowed.includes(name)) throw new Error(`${key} must select an input of the corresponding role`);
      return { input: name, selectors: array(entry.selectors, `${key}.selectors`, 1, 32).map(value => selector(value, false)) };
    });
    if (new Set(entries.map(entry => entry.input)).size !== entries.length) throw new Error(`${key} input names must be unique`);
    return entries;
  };
  const argumentSelections = inputSelections("argumentSelections", semanticInputs);
  const dependencySelections = inputSelections("dependencySelections", dependencyInputs);
  const acquisition = recipe.acquisition === undefined ? undefined : record(recipe.acquisition, "observation acquisition");
  if (acquisition) assertKeys(acquisition, ["kind", "origin", "collectedAt"], "observation acquisition");
  return { schema: "agentloop.observationRecipe/v1", capability: text(recipe.capability, "observation capability", 200),
    source: { id: text(source.id, "observation source id", 200), version: text(source.version, "observation source version (use unknown if unavailable)", 200) },
    semanticInputs, dependencyInputs, publicationInputs, selections,
    ...(argumentSelections ? { argumentSelections } : {}), ...(dependencySelections ? { dependencySelections } : {}),
    ...(acquisition ? { acquisition: { kind: selector(acquisition.kind, false), origin: selector(acquisition.origin, false),
      ...(acquisition.collectedAt === undefined ? {} : { collectedAt: selector(acquisition.collectedAt, false) }) } } : {}) };
}

function optionalEvidenceKinds(value: unknown, actionId: string): readonly string[] {
  if (value === undefined) return [];
  const kinds = array(value, `Skill executor action ${actionId} producesEvidenceKinds`, 1, 32)
    .map((kind) => evidenceKind(kind, `Skill executor action ${actionId} evidence kind`));
  if (new Set(kinds).size !== kinds.length) {
    throw new Error(`Skill executor action ${actionId} producesEvidenceKinds must be unique`);
  }
  return kinds;
}

function evidenceKind(value: unknown, label: string): string {
  const normalized = text(value, label, 80);
  if (!/^[a-z][a-z0-9_-]*$/u.test(normalized)) {
    throw new Error(`${label} must use lowercase identifier syntax`);
  }
  return normalized;
}

function parseDecisionBinding(
  value: unknown,
  inputs: readonly SkillExecutionInput[],
  actionId: string,
): SkillExecutionDecisionBinding | undefined {
  if (value === undefined) return undefined;
  const binding = record(value, `Skill executor action ${actionId} decisionBinding`);
  assertKeys(binding, ["labelInputs", "identityRefInputs", "selectedOptionIdInputs"], `Skill executor action ${actionId} decisionBinding`);
  const inputNames = new Set(inputs.map((input) => input.name));
  const parseNames = (field: string): readonly string[] | undefined => {
    if (binding[field] === undefined) return undefined;
    const names = array(binding[field], `Skill executor action ${actionId} decisionBinding.${field}`, 1, 16)
      .map((name) => identifier(name, `Skill executor action ${actionId} decision binding input`));
    if (names.some((name) => !inputNames.has(name))) {
      throw new Error(`Skill executor action ${actionId} decision binding references an undeclared input`);
    }
    if (names.some(name => inputs.find(input => input.name === name)?.serialization !== "text")) throw new Error(`Skill executor action ${actionId} decision binding inputs must use text serialization`);
    if (new Set(names).size !== names.length) {
      throw new Error(`Skill executor action ${actionId} decision binding inputs must be unique`);
    }
    return names;
  };
  const labelInputs = parseNames("labelInputs");
  const identityRefInputs = parseNames("identityRefInputs");
  const selectedOptionIdInputs = parseNames("selectedOptionIdInputs");
  const parsed = {
    ...(labelInputs === undefined ? {} : { labelInputs }),
    ...(identityRefInputs === undefined ? {} : { identityRefInputs }),
    ...(selectedOptionIdInputs === undefined ? {} : { selectedOptionIdInputs }),
  };
  if (Object.keys(parsed).length === 0) throw new Error(`Skill executor action ${actionId} decisionBinding must declare at least one input`);
  return parsed;
}

function parseInput(value: unknown): SkillExecutionInput {
  const input = record(value, "Skill executor action input");
  assertKeys(input, ["name", "description", "required", "schema", "serialization", "evidenceInput"], "Skill executor action input");
  if (typeof input.required !== "boolean") throw new Error("Skill executor action input required must be boolean");
  assertSkillInputSchema(input.schema, `input/${String(input.name)}/schema`);
  if (input.serialization !== "text" && input.serialization !== "json") throw new Error(`Skill executor input ${String(input.name)} requires explicit text/json serialization`);
  if (input.serialization === "text" && input.schema.type !== "string") throw new Error(`Skill executor input ${String(input.name)} text serialization requires string schema`);
  const evidenceInput = input.evidenceInput;
  if (evidenceInput !== undefined && evidenceInput !== "immutable_workspace_artifact") {
    throw new Error("Skill executor action input evidenceInput must be immutable_workspace_artifact");
  }
  if (evidenceInput !== undefined && (input.serialization !== "text" || input.schema.type !== "string")) throw new Error("Skill executor evidenceInput requires a text string path");
  return {
    name: identifier(input.name, "Skill executor action input name"),
    description: text(input.description, "Skill executor action input description", 300),
    required: input.required,
    schema: input.schema,
    serialization: input.serialization,
    ...(evidenceInput === undefined ? {} : { evidenceInput }),
  };
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} must be an object`);
  return value as Record<string, unknown>;
}

function assertKeys(value: Record<string, unknown>, allowed: readonly string[], label: string): void {
  for (const key of Object.keys(value)) if (!allowed.includes(key)) throw new Error(`${label}/${key}: unknown field`);
}

function array(value: unknown, label: string, minimum: number, maximum: number): unknown[] {
  if (!Array.isArray(value) || value.length < minimum || value.length > maximum) throw new Error(`${label} must contain ${minimum}-${maximum} items`);
  return value;
}

function text(value: unknown, label: string, maximum: number): string {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > maximum) throw new Error(`${label} must be a non-empty string of at most ${maximum} characters`);
  return value.trim();
}

function identifier(value: unknown, label: string): string {
  const normalized = text(value, label, 80);
  if (!/^[a-z][a-z0-9-]*$/u.test(normalized)) throw new Error(`${label} must use lowercase kebab-case`);
  return normalized;
}

function relativePath(value: unknown, label: string): string {
  const path = text(value, label, 240);
  if (path.includes("\\") || path.startsWith("/") || path.split("/").some((part) => !part || part === "." || part === "..")) {
    throw new Error(`${label} must be a safe package-relative path`);
  }
  if (resolve("/skill", ...path.split("/")) === resolve("/skill") || path.includes(sep + "..")) throw new Error(`${label} must be a safe package-relative path`);
  return path;
}

function isMissingFile(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === "ENOENT";
}

function freezeManifest<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const entry of Object.values(value)) freezeManifest(entry);
    Object.freeze(value);
  }
  return value;
}
