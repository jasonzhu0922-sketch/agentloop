import { promises as fs } from "node:fs";
import { resolve, sep } from "node:path";
import type { JsonSchema } from "../runtime/contracts.ts";
import { assertSkillInputSchema } from "./skill-input-schema.ts";
import { AppError } from "../shared/errors.ts";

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
  readonly decisionBinding?: SkillExecutionDecisionBinding;
  /** Each slot is a complete formal file set; other files remain support material. */
  readonly deliveryOutputs?: readonly { readonly id: string; readonly pathInputs: readonly string[] }[];
}

export interface SkillExecutionEntrypoint {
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
  if (root.schema !== "agentloop.skillExecutors/v2") throw new AppError("SKILL_PACKAGE_INVALID", "Skill execution manifest requires agentloop.skillExecutors/v2; migrate inputs to explicit schema/serialization and declare effect/replayPolicy (no legacy execution)", 422,
    { reason: "skill_execution_manifest_version_unsupported", expectedSchema: "agentloop.skillExecutors/v2", ...(typeof root.schema === "string" ? { actualSchema: root.schema } : {}) });
  assertKeys(root, ["schema", "executors"], "Skill execution manifest");
  const executors = array(root.executors, "Skill execution manifest executors", 1, 16);
  const parsed = executors.map((entry) => parseEntrypoint(entry));
  if (new Set(parsed.map(entry => entry.id)).size !== parsed.length) throw new Error("Skill executor ids must be unique");
  return parsed;
}

function parseEntrypoint(value: unknown): SkillExecutionEntrypoint {
  const entry = record(value, "Skill executor");
  assertKeys(entry, ["id", "description", "command", "script", "actions"], "Skill executor");
  const id = identifier(entry.id, "Skill executor id");
  const description = text(entry.description, "Skill executor description", 500);
  const command = text(entry.command, "Skill executor command", 120);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._+-]*$/u.test(command)) throw new Error("Skill executor command must be a bare executable name");
  const script = relativePath(entry.script, "Skill executor script");
  const actions = array(entry.actions, "Skill executor actions", 1, 32).map((action) => parseAction(action));
  if (new Set(actions.map((action) => action.id)).size !== actions.length) throw new Error("Skill executor action ids must be unique");
  return { id, description, command, script, actions };
}

function parseAction(value: unknown): SkillExecutionAction {
  const action = record(value, "Skill executor action");
  assertKeys(action, ["id", "description", "inputs", "args", "result", "producesEvidenceKinds", "decisionBinding", "deliveryOutputs", "effect", "replayPolicy", "timeoutMs"], "Skill executor action");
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
  const decisionBinding = parseDecisionBinding(action.decisionBinding, inputs, id);
  const deliveryOutputs = action.deliveryOutputs === undefined ? undefined
    : array(action.deliveryOutputs, "deliveryOutputs", 1, 16).map(value => {
      const slot = record(value, "delivery output");
      assertKeys(slot, ["id", "pathInputs"], "delivery output");
      const pathInputs = array(slot.pathInputs, "delivery output pathInputs", 1, 64).map(name => identifier(name, "delivery output input"));
      if (new Set(pathInputs).size !== pathInputs.length || pathInputs.some(name => !inputs.some(input => input.name === name
        && input.required && input.serialization === "text" && input.evidenceInput === undefined))) {
        throw new Error("delivery output paths must reference unique required text inputs, distinct from evidence inputs");
      }
      return { id: identifier(slot.id, "delivery output id"), pathInputs };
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
    ...(decisionBinding === undefined ? {} : { decisionBinding }),
    ...(deliveryOutputs === undefined ? {} : { deliveryOutputs }),
  };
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
  if (evidenceInput !== undefined && input.required !== true) {
    throw new Error("Skill executor action evidenceInput must be required");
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
