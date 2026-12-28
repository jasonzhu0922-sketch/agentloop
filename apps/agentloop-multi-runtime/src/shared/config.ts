import { readFile } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { canonicalWebSearchConnection } from "./web-search-configuration.ts";
import { assertPracticeProfileCatalog, type PracticeProfileCatalog, type WebToolsOptions } from "@zhujun/agentloop";
import type { RuntimeInstance, RuntimeProfile } from "./contracts.ts";

export interface SkillDirectoriesConfig {
  readonly schema: "agentloop.skillDirectories/v1";
  readonly customSkillDirectories: readonly string[];
}

export interface RuntimeEndpointConfig {
  readonly id: string;
  readonly endpoint: string;
  readonly profile: RuntimeProfile;
  readonly capabilities: readonly string[];
  readonly maxConcurrentRuns: number;
}

export interface MultiRuntimeConfig {
  readonly schema: "agentloop.multiRuntimeConfig/v1";
  readonly runtimes: readonly RuntimeEndpointConfig[];
}

export interface StepExecutionStrategyProfileConfig {
  readonly schema: "agentloop.stepExecutionStrategyConfig/v1";
  readonly profile: "action-aware" | "full-catalog";
  readonly projection: {
    readonly diagnosticProjectionCharacters?: number;
    readonly diagnosticPreviewCharacters?: number;
    readonly terminalProjectionCharacters?: number;
    readonly terminalPreviewCharacters?: number;
  };
}

/** Deployment-owned professional prompt guidance, separate from Skills and Tool policy. */
export interface PracticeProfileConfig extends PracticeProfileCatalog {}

/**
 * Maps deployment-owned search credentials to the generic Host web tools.
 * Router requests never participate in this mapping, so the selected search
 * backend remains an execution-environment concern.
 */
export function webToolsOptionsFromEnvironment(
  environment: Readonly<Record<string, string | undefined>>,
): WebToolsOptions {
  const json = (name: string) => {
    const raw = environment[name]; if (raw === undefined) return undefined;
    try { return JSON.parse(raw); } catch { throw new Error(`${name} must be valid JSON`); }
  };
  if (environment.WEB_SEARCH_PROVIDER) throw new Error("WEB_SEARCH_PROVIDER is retired; configure WEB_SEARCH_AUTH, WEB_SEARCH_REQUEST and WEB_SEARCH_RESPONSE explicitly");
  return canonicalWebSearchConnection({
    ...(environment.WEB_SEARCH_ENGINE === undefined ? {} : { searchEngine: environment.WEB_SEARCH_ENGINE }),
    ...(environment.WEB_SEARCH_ENDPOINT === undefined ? {} : { searchEndpoint: environment.WEB_SEARCH_ENDPOINT }),
    ...(environment.WEB_SEARCH_API_KEY === undefined ? {} : { searchApiKey: environment.WEB_SEARCH_API_KEY }),
    ...(environment.WEB_SEARCH_SECRET_KEY === undefined ? {} : { searchSecretKey: environment.WEB_SEARCH_SECRET_KEY }),
    ...(environment.WEB_SEARCH_AUTH === undefined ? {} : { searchAuth: json("WEB_SEARCH_AUTH") }),
    ...(environment.WEB_SEARCH_REQUEST === undefined ? {} : { searchRequest: json("WEB_SEARCH_REQUEST") }),
    ...(environment.WEB_SEARCH_RESPONSE === undefined ? {} : { searchResponse: json("WEB_SEARCH_RESPONSE") }),
  });
}

export async function loadMultiRuntimeConfig(path: string): Promise<MultiRuntimeConfig> {
  return parseMultiRuntimeConfig(await readFile(path, "utf8"));
}

export async function loadStepExecutionStrategyProfileConfig(path: string): Promise<StepExecutionStrategyProfileConfig> {
  return parseStepExecutionStrategyProfileConfig(await readFile(path, "utf8"));
}

export async function loadPracticeProfileConfig(path: string): Promise<PracticeProfileConfig> {
  return parsePracticeProfileConfig(await readFile(path, "utf8"));
}

/**
 * Loads application-owned extension Skill roots. Relative directories are
 * deliberately resolved from the application root, never a Router request or
 * the Host process working directory.
 */
export async function loadSkillDirectoriesConfig(input: {
  readonly appRoot: string;
  readonly configPath: string;
}): Promise<readonly string[]> {
  return resolveSkillDirectoriesConfig(parseSkillDirectoriesConfig(await readFile(input.configPath, "utf8")), input.appRoot);
}

export function parseSkillDirectoriesConfig(raw: string): SkillDirectoriesConfig {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new TypeError("Skill directories config must be valid JSON");
  }
  if (!isRecord(value) || value.schema !== "agentloop.skillDirectories/v1" || !Array.isArray(value.customSkillDirectories)) {
    throw new TypeError("Skill directories config must use schema agentloop.skillDirectories/v1");
  }
  if (value.customSkillDirectories.some((directory) => typeof directory !== "string" || directory.trim().length === 0)) {
    throw new TypeError("customSkillDirectories must be an array of non-empty strings");
  }
  return {
    schema: "agentloop.skillDirectories/v1",
    customSkillDirectories: value.customSkillDirectories as readonly string[],
  };
}

export function parsePracticeProfileConfig(raw: string): PracticeProfileConfig {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new TypeError("practice profile config must be valid JSON");
  }
  if (!isRecord(value) || value.schema !== "agentloop.practiceProfileCatalog/v1") {
    throw new TypeError("practice profile config must use schema agentloop.practiceProfileCatalog/v1");
  }
  assertOnlyKeys(value, ["schema", "enabled", "mode", "maxActiveProfiles", "maxInstructions", "profiles"], "practice profile config");
  if (value.enabled !== undefined && typeof value.enabled !== "boolean") throw new TypeError("practice profile config enabled must be boolean when provided");
  if (value.mode !== undefined && value.mode !== "observe" && value.mode !== "active") {
    throw new TypeError("practice profile config mode must be observe or active when provided");
  }
  if (!Array.isArray(value.profiles)) throw new TypeError("practice profile config profiles must be an array");
  for (const [index, item] of value.profiles.entries()) assertPracticeProfileConfigShape(item, index);
  return assertPracticeProfileCatalog(value as unknown as PracticeProfileConfig);
}

export function resolveSkillDirectoriesConfig(config: SkillDirectoriesConfig, appRoot: string): readonly string[] {
  return uniqueStrings(config.customSkillDirectories.map((directory) => resolve(appRoot, directory)));
}

export function mergeSkillDirectories(
  bundledDirectories: readonly string[],
  customDirectories: readonly string[],
): readonly string[] {
  return uniqueStrings([...bundledDirectories, ...customDirectories]);
}

export function parseMultiRuntimeConfig(raw: string): MultiRuntimeConfig {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new TypeError("multi-runtime config must be valid JSON");
  }
  if (!isRecord(value) || value.schema !== "agentloop.multiRuntimeConfig/v1" || !Array.isArray(value.runtimes)) {
    throw new TypeError("multi-runtime config must use schema agentloop.multiRuntimeConfig/v1");
  }
  const ids = new Set<string>();
  const runtimes = value.runtimes.map((item, index) => {
    if (!isRecord(item)) throw new TypeError(`runtimes[${index}] must be an object`);
    const id = requiredString(item.id, `runtimes[${index}].id`);
    if (ids.has(id)) throw new TypeError(`duplicate runtime id: ${id}`);
    ids.add(id);
    const endpoint = requiredString(item.endpoint, `runtimes[${index}].endpoint`);
    let parsedEndpoint: URL;
    try {
      parsedEndpoint = new URL(endpoint);
    } catch {
      throw new TypeError(`runtimes[${index}].endpoint must be an absolute URL`);
    }
    if (parsedEndpoint.protocol !== "http:" && parsedEndpoint.protocol !== "https:") {
      throw new TypeError(`runtimes[${index}].endpoint must use http or https`);
    }
    const profile = requiredString(item.profile, `runtimes[${index}].profile`);
    if (profile !== "general" && profile !== "artifact") {
      throw new TypeError(`runtimes[${index}].profile is not allowed in cloud v1`);
    }
    const capabilities = item.capabilities;
    if (!Array.isArray(capabilities) || capabilities.some((capability) => typeof capability !== "string" || capability.length === 0)) {
      throw new TypeError(`runtimes[${index}].capabilities must be a string array`);
    }
    const maxConcurrentRuns = item.maxConcurrentRuns;
    if (typeof maxConcurrentRuns !== "number" || !Number.isSafeInteger(maxConcurrentRuns) || maxConcurrentRuns < 1) {
      throw new TypeError(`runtimes[${index}].maxConcurrentRuns must be a positive integer`);
    }
    for (const key of ["visibleDirectories", "workspaceRoot", "databasePath"]) {
      if (Object.hasOwn(item, key)) throw new TypeError(`${key} is not allowed in cloud runtime config`);
    }
    return {
      id,
      endpoint,
      profile: profile as RuntimeProfile,
      capabilities: capabilities as string[],
      maxConcurrentRuns: maxConcurrentRuns as number,
    };
  });
  return { schema: "agentloop.multiRuntimeConfig/v1", runtimes };
}

/**
 * Runtime Hosts intentionally accept only the built-in profiles. A Host's
 * execution policy is deployment configuration, not code supplied by Router
 * requests or individual tasks.
 */
export function parseStepExecutionStrategyProfileConfig(raw: string): StepExecutionStrategyProfileConfig {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new TypeError("step execution strategy config must be valid JSON");
  }
  if (!isRecord(value) || value.schema !== "agentloop.stepExecutionStrategyConfig/v1") {
    throw new TypeError("step execution strategy config must use schema agentloop.stepExecutionStrategyConfig/v1");
  }
  for (const field of Object.keys(value)) {
    if (!(["schema", "profile", "projection"] as readonly string[]).includes(field)) {
      throw new TypeError(`unsupported step execution strategy config field: ${field}`);
    }
  }
  const profile = requiredString(value.profile, "step execution strategy profile");
  if (profile !== "action-aware" && profile !== "full-catalog") {
    throw new TypeError("step execution strategy profile must be action-aware or full-catalog");
  }
  const projection = value.projection;
  if (projection === undefined) {
    return { schema: "agentloop.stepExecutionStrategyConfig/v1", profile, projection: {} };
  }
  if (!isRecord(projection)) throw new TypeError("step execution strategy projection must be an object");
  const allowedProjectionFields = [
    "diagnosticProjectionCharacters",
    "diagnosticPreviewCharacters",
    "terminalProjectionCharacters",
    "terminalPreviewCharacters",
  ];
  for (const field of Object.keys(projection)) {
    if (!allowedProjectionFields.includes(field)) throw new TypeError(`unsupported step execution strategy projection field: ${field}`);
  }
  const parsedProjection = Object.fromEntries(Object.entries(projection).map(([field, fieldValue]) => {
    if (typeof fieldValue !== "number" || !Number.isSafeInteger(fieldValue) || fieldValue < 1) {
      throw new TypeError(`step execution strategy projection ${field} must be a positive integer`);
    }
    return [field, fieldValue];
  }));
  return {
    schema: "agentloop.stepExecutionStrategyConfig/v1",
    profile,
    projection: parsedProjection,
  };
}

export function toRuntimeInstance(config: RuntimeEndpointConfig): RuntimeInstance {
  return { ...config, status: "ready", activeRunCount: 0 };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function requiredString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) throw new TypeError(`${field} must be a non-empty string`);
  if (isAbsolute(value) && field.endsWith("endpoint")) throw new TypeError(`${field} must be a URL, not a local path`);
  return value;
}

function assertPracticeProfileConfigShape(value: unknown, index: number): void {
  if (!isRecord(value)) throw new TypeError(`practice profile config profiles[${index}] must be an object`);
  assertOnlyKeys(value, ["schema", "id", "version", "enabled", "name", "priority", "appliesTo", "guidance", "executionScope"], `practice profile config profiles[${index}]`);
  if (value.enabled !== undefined && typeof value.enabled !== "boolean") throw new TypeError(`practice profile config profiles[${index}].enabled must be boolean when provided`);
  if (value.executionScope !== undefined) {
    if (!isRecord(value.executionScope)) throw new TypeError(`practice profile config profiles[${index}].executionScope must be an object`);
    assertOnlyKeys(value.executionScope, ["leafRoles", "artifactKinds"], `practice profile config profiles[${index}].executionScope`);
  }
  if (value.appliesTo !== undefined) {
    if (!isRecord(value.appliesTo)) throw new TypeError(`practice profile config profiles[${index}].appliesTo must be an object`);
    assertOnlyKeys(value.appliesTo, ["operationProfiles", "artifactKinds", "sourceNeeds", "deliverySurfaces", "inputFamilies", "allTerms", "anyTerms"], `practice profile config profiles[${index}].appliesTo`);
  }
  if (!isRecord(value.guidance)) throw new TypeError(`practice profile config profiles[${index}].guidance must be an object`);
  assertOnlyKeys(value.guidance, ["instructions", "antiPatterns"], `practice profile config profiles[${index}].guidance`);
}

function assertOnlyKeys(value: Record<string, unknown>, allowed: readonly string[], label: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new TypeError(`${label} has unsupported field: ${key}`);
  }
}

function uniqueStrings(values: readonly string[]): readonly string[] {
  return [...new Set(values)];
}
