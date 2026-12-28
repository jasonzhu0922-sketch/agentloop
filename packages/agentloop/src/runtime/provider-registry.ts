import { promises as fs } from "node:fs";
import { resolve } from "node:path";
import { AppError } from "../shared/errors.ts";
import type { ModelAdapter, ModelRetryReporter, ModelStreamRawCaptureWriter } from "./contracts.ts";
import {
  InMemoryResponsesReasoningContinuationStore,
  OpenAICompatibleModel,
  ResponsesModel,
  type ResponsesReasoningContinuationStore,
} from "./models.ts";
import { MODEL_SDK_RESERVED_OPTION_KEYS, modelProviderDefinition, validateModelEditorFields, type ModelProviderKind, type ModelReasoning } from "./model-configuration-schema.ts";
import type { RuntimeContextPlacement } from "./prompt-protocol.ts";
import { PromptCacheDiagnostics } from "./prompt-cache-diagnostics.ts";

const PROVIDER_KEY_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MODEL_KEY_PATTERN = /^[a-z0-9]+(?:[.-][a-z0-9]+)*$/;
const ENVIRONMENT_KEY_PATTERN = /^[A-Z_][A-Z0-9_]*$/;
const MAX_CONTEXT_WINDOW_TOKENS = 10_000_000;
const MAX_OUTPUT_TOKENS = 1_000_000;
const MAX_TIMEOUT_MS = 30 * 60 * 1_000;

const MODEL_PARAMETER_NAMES = [
  "providerKey", "providerModel", "displayName", "contextWindowTokens", "maxOutputTokens", "timeoutMs",
  "maxAttempts", "retryDelayMs", "toolChoiceMode", "runtimeContextPlacement", "promptLayout", "reasoningSummary",
  "reasoningEncryptedContent", "reasoningHistoryPolicy", "reasoningEffort", "temperature", "topP", "thinkingMode", "enableThinking",
  "thinkingEffort", "reasoningVisibility", "planningThinkingMode", "chatTemplateKwargs", "protocol", "reasoning", "providerOptions",
] as const;

const PROVIDER_PARAMETER_NAMES = [
  "kind", "baseUrl", "apiKey", "apiKeyEnv", "defaultModel", "contextWindowTokens", "maxOutputTokens",
  "timeoutMs", "maxAttempts", "retryDelayMs", "toolChoiceMode", "runtimeContextPlacement", "promptLayout", "reasoningSummary",
  "reasoningEncryptedContent", "reasoningHistoryPolicy", "reasoningEffort", "temperature", "topP", "thinkingMode", "enableThinking",
  "thinkingEffort", "reasoningVisibility", "planningThinkingMode", "chatTemplateKwargs", "protocol", "reasoning", "providerOptions",
] as const;

export interface LlmProviderSummary {
  readonly key: string;
  readonly kind: ModelProviderKind;
  readonly defaultModel: string;
}

export interface LlmModelSummary {
  readonly key: string;
  readonly displayName: string;
  readonly providerKey: string;
  readonly providerModel: string;
  readonly kind: ModelProviderKind;
}

interface OpenAICompatibleProviderConfig extends LlmProviderSummary {
  readonly baseUrl: string;
  readonly apiKey?: string;
  readonly apiKeyEnv?: string;
  readonly contextWindowTokens: number;
  readonly maxOutputTokens: number;
  readonly timeoutMs: number;
  readonly maxAttempts: number;
  readonly retryDelayMs: number;
  readonly toolChoiceMode: "native" | "constrained-as-auto" | "named-as-required";
  readonly runtimeContextPlacement: RuntimeContextPlacement;
  readonly promptLayout: import("./contracts.ts").PromptLayout;
  readonly reasoningSummary?: "auto" | "detailed";
  readonly reasoningEncryptedContent: boolean;
  readonly reasoningHistoryPolicy?: "retain" | "releasable";
  readonly temperature?: number;
  readonly topP?: number;
  readonly reasoningEffort?: "none" | "low" | "medium" | "high";
  readonly thinkingMode?: "enabled" | "disabled";
  /** Bailian's vendor-specific root-level `enable_thinking` request flag. */
  readonly enableThinking?: boolean;
  readonly thinkingEffort?: "low" | "medium" | "high";
  readonly reasoningVisibility: "visible" | "hidden";
  readonly planningThinkingMode?: "enabled" | "disabled";
  readonly chatTemplateKwargs?: Readonly<Record<string, unknown>>;
  readonly reasoning?: ModelReasoning;
  readonly providerOptions?: Readonly<Record<string, unknown>>;
  readonly providerParameters: Readonly<Record<string, unknown>>;
  readonly protocol: "chat-completions" | "responses";
}

interface OpenAICompatibleModelConfig extends LlmModelSummary {
  readonly baseUrl: string;
  readonly apiKey?: string;
  readonly apiKeyEnv?: string;
  readonly contextWindowTokens: number;
  readonly maxOutputTokens: number;
  readonly timeoutMs: number;
  readonly maxAttempts: number;
  readonly retryDelayMs: number;
  readonly toolChoiceMode: "native" | "constrained-as-auto" | "named-as-required";
  readonly runtimeContextPlacement: RuntimeContextPlacement;
  readonly promptLayout: import("./contracts.ts").PromptLayout;
  readonly reasoningSummary?: "auto" | "detailed";
  readonly reasoningEncryptedContent: boolean;
  readonly reasoningHistoryPolicy?: "retain" | "releasable";
  readonly temperature?: number;
  readonly topP?: number;
  readonly reasoningEffort?: "none" | "low" | "medium" | "high";
  readonly thinkingMode?: "enabled" | "disabled";
  /** Bailian's vendor-specific root-level `enable_thinking` request flag. */
  readonly enableThinking?: boolean;
  readonly thinkingEffort?: "low" | "medium" | "high";
  readonly reasoningVisibility: "visible" | "hidden";
  readonly planningThinkingMode?: "enabled" | "disabled";
  readonly chatTemplateKwargs?: Readonly<Record<string, unknown>>;
  readonly reasoning?: ModelReasoning;
  readonly providerOptions?: Readonly<Record<string, unknown>>;
  readonly providerParameters: Readonly<Record<string, unknown>>;
  readonly protocol: "chat-completions" | "responses";
}

interface ParsedProviderDocument {
  readonly defaultProvider: string;
  readonly defaultModelKey: string;
  readonly providers: readonly OpenAICompatibleProviderConfig[];
  readonly models: readonly OpenAICompatibleModelConfig[];
}

export interface LlmProviderRegistryOptions {
  /** Trusted host switch. Never a provider parameter or model choice. */
  readonly decodeToolContainers?: boolean;
  /** Deployment-owned persistence for anomalous raw provider streams. */
  readonly streamRawCaptureWriter?: ModelStreamRawCaptureWriter;
}

/**
 * Server-owned registry for model providers.
 *
 * The JSON configuration defines provider endpoints and the environment
 * variable containing each secret. AgentLoop is a single-agent runtime: the
 * server-default provider and model are the only ones used, and no Run input
 * can provide a base URL, key, or other connection setting.
 */
export class LlmProviderRegistry {
  readonly defaultProviderKey: string;
  readonly defaultModelKey: string;
  private readonly providers: ReadonlyMap<string, OpenAICompatibleProviderConfig>;
  private readonly models: ReadonlyMap<string, OpenAICompatibleModelConfig>;
  private readonly environment: Readonly<Record<string, string | undefined>>;
  private readonly reasoningContinuationStore: ResponsesReasoningContinuationStore;
  private readonly decodeToolContainers: boolean;
  private readonly prefixDiagnostics = new PromptCacheDiagnostics();
  private readonly streamRawCaptureWriter?: ModelStreamRawCaptureWriter;

  private constructor(
    parsed: ParsedProviderDocument,
    environment: Readonly<Record<string, string | undefined>>,
    options: LlmProviderRegistryOptions = {},
  ) {
    this.defaultProviderKey = parsed.defaultProvider;
    this.defaultModelKey = parsed.defaultModelKey;
    this.providers = new Map(parsed.providers.map((provider) => [provider.key, provider]));
    this.models = new Map(parsed.models.map((model) => [model.key, model]));
    this.environment = environment;
    this.reasoningContinuationStore = new InMemoryResponsesReasoningContinuationStore();
    this.decodeToolContainers = options.decodeToolContainers === true;
    this.streamRawCaptureWriter = options.streamRawCaptureWriter;
  }

  static fromEnvironment(
    environment: Readonly<Record<string, string | undefined>> = process.env,
    options: LlmProviderRegistryOptions = {},
  ): LlmProviderRegistry {
    const raw = environment.LLM_PROVIDERS_JSON;
    if (raw === undefined || raw.trim().length === 0) {
      throw new Error("LLM_PROVIDERS_JSON must configure at least one server-side LLM provider");
    }
    return LlmProviderRegistry.fromJson(raw, "LLM_PROVIDERS_JSON", environment, options);
  }

  static async fromConfigFile(
    path: string,
    environment: Readonly<Record<string, string | undefined>> = process.env,
    options: LlmProviderRegistryOptions = {},
  ): Promise<LlmProviderRegistry> {
    const resolved = resolve(path);
    const raw = await fs.readFile(resolved, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") {
        throw new Error(`LLM provider configuration file does not exist: ${resolved}`);
      }
      throw error;
    });
    return LlmProviderRegistry.fromJson(raw, `LLM provider configuration file ${resolved}`, environment, options);
  }

  /**
   * Build the registry from an in-memory configuration object with the same
   * schema as the JSON file accepted by {@link fromConfigFile}. Embedded hosts
   * typically source this object from their own configuration service;
   * `environment` controls how each `apiKeyEnv` reference resolves to a secret,
   * so keys can come from a KMS or vault cache instead of process.env.
   */
  static fromConfigObject(
    config: unknown,
    environment: Readonly<Record<string, string | undefined>> = process.env,
    options: LlmProviderRegistryOptions = {},
  ): LlmProviderRegistry {
    return new LlmProviderRegistry(
      parseProviderDocument(config, "LLM provider configuration object"),
      environment,
      options,
    );
  }

  catalog(): readonly LlmProviderSummary[] {
    return [...this.providers.values()]
      .map(({ key, kind, defaultModel }) => ({ key, kind, defaultModel }))
      .sort((left, right) => left.key.localeCompare(right.key, "en"));
  }

  keys(): readonly string[] {
    return this.catalog().map((provider) => provider.key);
  }

  modelCatalog(): readonly LlmModelSummary[] {
    return [...this.models.values()]
      .map(({ key, displayName, providerKey, providerModel, kind }) => ({
        key,
        displayName,
        providerKey,
        providerModel,
        kind,
      }))
      .sort((left, right) => left.key.localeCompare(right.key, "en"));
  }

  modelKeys(): readonly string[] {
    return this.modelCatalog().map((model) => model.key);
  }

  /**
   * Create a model adapter bound to a server-declared model profile. Run input
   * may select the public model key only; endpoints, secrets, provider models,
   * protocols, and limits remain server-owned configuration.
   */
  create(modelKeyOrRetry?: string | ModelRetryReporter, onRetryValue?: ModelRetryReporter): ModelAdapter {
    const modelKey = typeof modelKeyOrRetry === "string" ? modelKeyOrRetry : this.defaultModelKey;
    const onRetry = typeof modelKeyOrRetry === "function" ? modelKeyOrRetry : onRetryValue;
    const model = this.models.get(modelKey);
    if (model === undefined) {
      throw new AppError("MODEL_ERROR", `Unknown server-side model key: ${modelKey}`, 400);
    }
    const apiKey = model.apiKey ?? (model.apiKeyEnv === undefined ? undefined : this.environment[model.apiKeyEnv]);
    if (apiKey === undefined || apiKey.trim().length === 0) {
      throw new AppError("MODEL_ERROR", `LLM model "${model.key}" is not configured`, 503);
    }
    const modelOptions = {
      prefixDiagnostics: this.prefixDiagnostics,
      prefixDiagnosticsScope: model.key,
      decodeToolContainers: this.decodeToolContainers,
      providerKind: model.kind,
      reasoning: model.reasoning,
      providerOptions: model.providerOptions,
      baseUrl: model.baseUrl,
      apiKey,
      model: model.providerModel,
      contextWindowTokens: model.contextWindowTokens,
      maxOutputTokens: model.maxOutputTokens,
      timeoutMs: model.timeoutMs,
      maxAttempts: model.maxAttempts,
      retryDelayMs: model.retryDelayMs,
      toolChoiceMode: model.toolChoiceMode,
      runtimeContextPlacement: model.runtimeContextPlacement,
      promptLayout: model.promptLayout,
      reasoningHistoryPolicy: model.reasoningHistoryPolicy,
      ...(model.reasoningSummary === undefined ? {} : { reasoningSummary: model.reasoningSummary }),
      ...(model.reasoningEncryptedContent ? {
        reasoningEncryptedContent: true,
        reasoningContinuationStore: this.reasoningContinuationStore,
        reasoningContinuationScope: model.key,
      } : {}),
      ...(model.temperature === undefined ? {} : { temperature: model.temperature }),
      ...(model.topP === undefined ? {} : { topP: model.topP }),
      ...(model.reasoningEffort === undefined ? {} : { reasoningEffort: model.reasoningEffort }),
      ...(model.thinkingMode === undefined ? {} : { thinkingMode: model.thinkingMode }),
      ...(model.enableThinking === undefined ? {} : { enableThinking: model.enableThinking }),
      ...(model.thinkingEffort === undefined ? {} : { thinkingEffort: model.thinkingEffort }),
      reasoningVisibility: model.reasoningVisibility,
      ...(model.planningThinkingMode === undefined ? {} : { planningThinkingMode: model.planningThinkingMode }),
      ...(model.chatTemplateKwargs === undefined ? {} : { chatTemplateKwargs: model.chatTemplateKwargs }),
      providerParameters: model.providerParameters,
      ...(onRetry === undefined ? {} : { onRetry }),
      ...(this.streamRawCaptureWriter === undefined ? {} : { streamRawCaptureWriter: this.streamRawCaptureWriter }),
    };
    return model.protocol === "responses"
      ? new ResponsesModel(modelOptions)
      : new OpenAICompatibleModel(modelOptions);
  }

  private static fromJson(
    raw: string,
    label: string,
    environment: Readonly<Record<string, string | undefined>>,
    options: LlmProviderRegistryOptions = {},
  ): LlmProviderRegistry {
    let value: unknown;
    try {
      value = JSON.parse(raw) as unknown;
    } catch {
      throw new Error(`${label} must be valid JSON`);
    }
    return new LlmProviderRegistry(parseProviderDocument(value, label), environment, options);
  }
}

function parseProviderDocument(value: unknown, label: string): ParsedProviderDocument {
  const document = requireObject(value, label);
  assertExactKeys(document, ["defaultProvider", "defaultModelKey", "providers", "models"], label);
  // `defaultProvider` was part of the legacy server configuration contract.
  // Model selection is now explicit at the Run boundary, so newer documents
  // may omit it; when omitted we derive it from the selected default model.
  const configuredDefaultProvider = document.defaultProvider === undefined
    ? undefined
    : requireProviderKey(document.defaultProvider, `${label}.defaultProvider`);
  const providersRecord = requireObject(document.providers, `${label}.providers`);
  const entries = Object.entries(providersRecord);
  if (entries.length === 0) throw new Error(`${label}.providers must contain at least one provider`);
  const providers = entries.map(([key, config]) => parseProvider(key, config, label));
  if (configuredDefaultProvider !== undefined && !providers.some((provider) => provider.key === configuredDefaultProvider)) {
    throw new Error(`${label}.defaultProvider must name a configured provider`);
  }
  const models = document.models === undefined
    ? legacyModelsFromProviders(providers)
    : parseModels(document.models, providers, label);
  const defaultModelKey = document.defaultModelKey === undefined
    ? configuredDefaultProvider === undefined
      ? models[0]?.key
      : legacyModelKeyForProvider(providers.find((provider) => provider.key === configuredDefaultProvider)!)
    : requireModelKey(document.defaultModelKey, `${label}.defaultModelKey`);
  if (defaultModelKey === undefined || !models.some((model) => model.key === defaultModelKey)) {
    throw new Error(`${label}.defaultModelKey must name a configured model`);
  }
  const defaultProvider = configuredDefaultProvider ?? models.find((model) => model.key === defaultModelKey)!.providerKey;
  return { defaultProvider, defaultModelKey, providers, models };
}

function parseProvider(key: string, value: unknown, documentLabel: string): OpenAICompatibleProviderConfig {
  const providerKey = requireProviderKey(key, `${documentLabel}.providers key`);
  const label = `LLM provider "${providerKey}"`;
  const config = requireObject(value, label);
  const providerParameters = collectProviderParameters(config, PROVIDER_PARAMETER_NAMES, `${label}.providerParameters`);
  const definition = modelProviderDefinition(String(config.kind));
  const baseUrl = requireHttpUrl(config.baseUrl, `${label}.baseUrl`);
  if ("strictToolBasePathSuffix" in definition && !new URL(baseUrl).pathname.replace(/\/$/, "").endsWith(definition.strictToolBasePathSuffix)) throw new TypeError(`${label}.baseUrl: ${definition.hint}`);
  const apiKey = config.apiKey === undefined ? undefined : requireNonEmptyString(config.apiKey, `${label}.apiKey`, 8_192);
  const apiKeyEnv = config.apiKeyEnv === undefined ? undefined : requireEnvironmentKey(config.apiKeyEnv, `${label}.apiKeyEnv`);
  if ((apiKey === undefined) === (apiKeyEnv === undefined)) {
    throw new Error(`${label} must configure exactly one of apiKey or apiKeyEnv`);
  }
  const defaultModel = requireNonEmptyString(config.defaultModel, `${label}.defaultModel`, 160);
  const contextWindowTokens = optionalInteger(
    config.contextWindowTokens,
    128_000,
    4_096,
    MAX_CONTEXT_WINDOW_TOKENS,
    `${label}.contextWindowTokens`,
  );
  const maxOutputTokens = optionalInteger(
    config.maxOutputTokens,
    8_192,
    1,
    Math.min(MAX_OUTPUT_TOKENS, contextWindowTokens - 1),
    `${label}.maxOutputTokens`,
  );
  const timeoutMs = optionalInteger(
    config.timeoutMs,
    120_000,
    1_000,
    MAX_TIMEOUT_MS,
    `${label}.timeoutMs`,
  );
  const maxAttempts = optionalInteger(
    config.maxAttempts,
    3,
    1,
    5,
    `${label}.maxAttempts`,
  );
  const retryDelayMs = optionalInteger(
    config.retryDelayMs,
    250,
    0,
    30_000,
    `${label}.retryDelayMs`,
  );
  const toolChoiceMode = optionalToolChoiceMode(config.toolChoiceMode, `${label}.toolChoiceMode`);
  const runtimeContextPlacement = optionalRuntimeContextPlacement(
    config.runtimeContextPlacement,
    `${label}.runtimeContextPlacement`,
  );
  const reasoningSummary = optionalReasoningSummary(config.reasoningSummary, `${label}.reasoningSummary`);
  const reasoningEncryptedContent = optionalBoolean(config.reasoningEncryptedContent, false, `${label}.reasoningEncryptedContent`);
  const reasoningHistoryPolicy = optionalReasoningHistoryPolicy(config.reasoningHistoryPolicy, `${label}.reasoningHistoryPolicy`);
  validateReasoningHistoryPolicy(reasoningEncryptedContent, reasoningHistoryPolicy, label);
  const temperature = optionalSamplingNumber(config.temperature, 2, `${label}.temperature`);
  const topP = optionalSamplingNumber(config.topP, 1, `${label}.topP`);
  const reasoningEffort = optionalReasoningEffort(config.reasoningEffort, `${label}.reasoningEffort`);
  const thinkingMode = optionalThinkingMode(config.thinkingMode, `${label}.thinkingMode`);
  const enableThinking = optionalBoolean(config.enableThinking, false, `${label}.enableThinking`);
  const thinkingEffort = optionalThinkingEffort(config.thinkingEffort, `${label}.thinkingEffort`);
  const reasoningVisibility = optionalReasoningVisibility(config.reasoningVisibility, `${label}.reasoningVisibility`);
  const planningThinkingMode = optionalThinkingMode(config.planningThinkingMode, `${label}.planningThinkingMode`);
  const chatTemplateKwargs = optionalJsonObject(config.chatTemplateKwargs, `${label}.chatTemplateKwargs`);
  const protocol = optionalProtocol(config.protocol, `${label}.protocol`, definition.id === "openai-compatible" ? "chat-completions" : definition.defaultProtocol);
  validateSdkConfiguration(config, definition.id, protocol, label);
  if (thinkingMode !== undefined && protocol !== "chat-completions") {
    throw new Error(`${label}.thinkingMode is supported only with chat-completions`);
  }
  if (thinkingEffort !== undefined && protocol !== "chat-completions") {
    throw new Error(`${label}.thinkingEffort is supported only with chat-completions`);
  }
  if (thinkingEffort !== undefined && thinkingMode === "disabled") {
    throw new Error(`${label}.thinkingEffort cannot be set when thinkingMode is disabled`);
  }
  if (planningThinkingMode !== undefined && protocol !== "chat-completions") {
    throw new Error(`${label}.planningThinkingMode is supported only with chat-completions`);
  }
  if (reasoningEffort !== undefined && protocol !== "responses" && reasoningEffort !== "none") {
    throw new Error(`${label}.reasoningEffort for chat-completions must be none; low, medium, and high require responses`);
  }
  validateModelEditorFields(config, label);
  if (config.promptLayout !== undefined && config.promptLayout !== "legacy" && config.runtimeContextPlacement === "user-envelope") {
    throw new TypeError(`${label}: stable prompt layouts require system placement`);
  }
  return {
    key: providerKey,
    kind: definition.id,
    baseUrl,
    ...(apiKey === undefined ? {} : { apiKey }),
    ...(apiKeyEnv === undefined ? {} : { apiKeyEnv }),
    defaultModel,
    contextWindowTokens,
    maxOutputTokens,
    timeoutMs,
    maxAttempts,
    retryDelayMs,
    toolChoiceMode,
    runtimeContextPlacement,
    promptLayout: optionalPromptLayout(config.promptLayout, `${label}.promptLayout`),
    ...(reasoningSummary === undefined ? {} : { reasoningSummary }),
    reasoningEncryptedContent,
    ...(reasoningHistoryPolicy === undefined ? {} : { reasoningHistoryPolicy }),
    ...(temperature === undefined ? {} : { temperature }),
    ...(topP === undefined ? {} : { topP }),
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    ...(thinkingMode === undefined ? {} : { thinkingMode }),
    ...(config.enableThinking === undefined ? {} : { enableThinking }),
    ...(thinkingEffort === undefined ? {} : { thinkingEffort }),
    reasoningVisibility,
    ...(planningThinkingMode === undefined ? {} : { planningThinkingMode }),
    ...(chatTemplateKwargs === undefined ? {} : { chatTemplateKwargs }),
    ...(config.reasoning === undefined ? {} : { reasoning: config.reasoning as ModelReasoning }),
    ...(config.providerOptions === undefined ? {} : { providerOptions: optionalJsonObject(config.providerOptions, `${label}.providerOptions`) }),
    providerParameters,
    protocol,
  };
}

function parseModels(
  value: unknown,
  providers: readonly OpenAICompatibleProviderConfig[],
  documentLabel: string,
): OpenAICompatibleModelConfig[] {
  const providersByKey = new Map(providers.map((provider) => [provider.key, provider]));
  const modelsRecord = requireObject(value, `${documentLabel}.models`);
  const entries = Object.entries(modelsRecord);
  if (entries.length === 0) throw new Error(`${documentLabel}.models must contain at least one model`);
  return entries.map(([key, config]) => parseModel(key, config, providersByKey, documentLabel));
}

function parseModel(
  key: string,
  value: unknown,
  providersByKey: ReadonlyMap<string, OpenAICompatibleProviderConfig>,
  documentLabel: string,
): OpenAICompatibleModelConfig {
  const modelKey = requireModelKey(key, `${documentLabel}.models key`);
  const label = `LLM model "${modelKey}"`;
  const config = requireObject(value, label);
  const modelParameters = collectProviderParameters(config, MODEL_PARAMETER_NAMES, `${label}.providerParameters`);
  const providerKey = requireProviderKey(config.providerKey, `${label}.providerKey`);
  const provider = providersByKey.get(providerKey);
  if (provider === undefined) throw new Error(`${label}.providerKey must name a configured provider`);
  const providerModel = requireNonEmptyString(config.providerModel, `${label}.providerModel`, 160);
  const contextWindowTokens = optionalInteger(
    config.contextWindowTokens,
    provider.contextWindowTokens,
    4_096,
    MAX_CONTEXT_WINDOW_TOKENS,
    `${label}.contextWindowTokens`,
  );
  const protocol = optionalProtocol(config.protocol, `${label}.protocol`, provider.protocol);
  validateSdkConfiguration({ ...provider, ...config }, provider.kind, protocol, label);
  const thinkingMode = optionalThinkingMode(config.thinkingMode, `${label}.thinkingMode`, provider.thinkingMode);
  const enableThinking = optionalBoolean(config.enableThinking, provider.enableThinking ?? false, `${label}.enableThinking`);
  const planningThinkingMode = optionalThinkingMode(
    config.planningThinkingMode,
    `${label}.planningThinkingMode`,
    provider.planningThinkingMode,
  );
  const thinkingEffort = optionalThinkingEffort(
    config.thinkingEffort,
    `${label}.thinkingEffort`,
    provider.thinkingEffort,
  );
  const temperature = optionalSamplingNumber(config.temperature, 2, `${label}.temperature`, provider.temperature);
  const topP = optionalSamplingNumber(config.topP, 1, `${label}.topP`, provider.topP);
  const reasoningEffort = optionalReasoningEffort(
    config.reasoningEffort,
    `${label}.reasoningEffort`,
    provider.reasoningEffort,
  );
  const reasoningEncryptedContent = optionalBoolean(
    config.reasoningEncryptedContent,
    provider.reasoningEncryptedContent,
    `${label}.reasoningEncryptedContent`,
  );
  const reasoningHistoryPolicy = optionalReasoningHistoryPolicy(config.reasoningHistoryPolicy, `${label}.reasoningHistoryPolicy`, provider.reasoningHistoryPolicy);
  validateReasoningHistoryPolicy(reasoningEncryptedContent, reasoningHistoryPolicy, label);
  const reasoningVisibility = optionalReasoningVisibility(
    config.reasoningVisibility,
    `${label}.reasoningVisibility`,
    provider.reasoningVisibility,
  );
  const chatTemplateKwargs = optionalJsonObject(
    config.chatTemplateKwargs,
    `${label}.chatTemplateKwargs`,
    provider.chatTemplateKwargs,
  );
  const providerParameters = collectProviderParameters(
    modelParameters,
    [],
    `${label}.providerParameters`,
    provider.providerParameters,
  );
  if (thinkingMode !== undefined && protocol !== "chat-completions") {
    throw new Error(`${label}.thinkingMode is supported only with chat-completions`);
  }
  if (planningThinkingMode !== undefined && protocol !== "chat-completions") {
    throw new Error(`${label}.planningThinkingMode is supported only with chat-completions`);
  }
  if (thinkingEffort !== undefined && protocol !== "chat-completions") {
    throw new Error(`${label}.thinkingEffort is supported only with chat-completions`);
  }
  if (thinkingEffort !== undefined && thinkingMode === "disabled") {
    throw new Error(`${label}.thinkingEffort cannot be set when thinkingMode is disabled`);
  }
  if (reasoningEffort !== undefined && protocol !== "responses" && reasoningEffort !== "none") {
    throw new Error(`${label}.reasoningEffort for chat-completions must be none; low, medium, and high require responses`);
  }
  validateModelEditorFields(config, label);
  if ((config.promptLayout ?? provider.promptLayout) !== "legacy" && (config.runtimeContextPlacement ?? provider.runtimeContextPlacement) === "user-envelope") {
    throw new TypeError(`${label}: stable prompt layouts require system placement`);
  }
  return {
    key: modelKey,
    displayName: optionalDisplayName(config.displayName, providerModel, `${label}.displayName`),
    providerKey,
    providerModel,
    kind: provider.kind,
    baseUrl: provider.baseUrl,
    ...(provider.apiKey === undefined ? {} : { apiKey: provider.apiKey }),
    ...(provider.apiKeyEnv === undefined ? {} : { apiKeyEnv: provider.apiKeyEnv }),
    contextWindowTokens,
    maxOutputTokens: optionalInteger(
      config.maxOutputTokens,
      Math.min(provider.maxOutputTokens, contextWindowTokens - 1),
      1,
      Math.min(MAX_OUTPUT_TOKENS, contextWindowTokens - 1),
      `${label}.maxOutputTokens`,
    ),
    timeoutMs: optionalInteger(config.timeoutMs, provider.timeoutMs, 1_000, MAX_TIMEOUT_MS, `${label}.timeoutMs`),
    maxAttempts: optionalInteger(config.maxAttempts, provider.maxAttempts, 1, 5, `${label}.maxAttempts`),
    retryDelayMs: optionalInteger(config.retryDelayMs, provider.retryDelayMs, 0, 30_000, `${label}.retryDelayMs`),
    toolChoiceMode: optionalToolChoiceMode(config.toolChoiceMode, `${label}.toolChoiceMode`, provider.toolChoiceMode),
    runtimeContextPlacement: optionalRuntimeContextPlacement(
      config.runtimeContextPlacement,
      `${label}.runtimeContextPlacement`,
      provider.runtimeContextPlacement,
    ),
    promptLayout: optionalPromptLayout(config.promptLayout, `${label}.promptLayout`, provider.promptLayout),
    reasoningSummary: optionalReasoningSummary(
      config.reasoningSummary,
      `${label}.reasoningSummary`,
      provider.reasoningSummary,
    ),
    reasoningEncryptedContent,
    ...(reasoningHistoryPolicy === undefined ? {} : { reasoningHistoryPolicy }),
    ...(temperature === undefined ? {} : { temperature }),
    ...(topP === undefined ? {} : { topP }),
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    ...(thinkingMode === undefined ? {} : { thinkingMode }),
    ...(config.enableThinking === undefined && provider.enableThinking === undefined ? {} : { enableThinking }),
    ...(thinkingEffort === undefined ? {} : { thinkingEffort }),
    reasoningVisibility,
    ...(planningThinkingMode === undefined ? {} : { planningThinkingMode }),
    ...(chatTemplateKwargs === undefined ? {} : { chatTemplateKwargs }),
    reasoning: config.reasoning as ModelReasoning | undefined ?? provider.reasoning,
    providerOptions: optionalJsonObject(config.providerOptions, `${label}.providerOptions`, provider.providerOptions),
    providerParameters,
    protocol,
  };
}

function legacyModelsFromProviders(
  providers: readonly OpenAICompatibleProviderConfig[],
): OpenAICompatibleModelConfig[] {
  return providers.map((provider) => ({
    key: legacyModelKeyForProvider(provider),
    displayName: provider.defaultModel,
    providerKey: provider.key,
    providerModel: provider.defaultModel,
    kind: provider.kind,
    baseUrl: provider.baseUrl,
    apiKeyEnv: provider.apiKeyEnv,
    contextWindowTokens: provider.contextWindowTokens,
    maxOutputTokens: provider.maxOutputTokens,
    timeoutMs: provider.timeoutMs,
    maxAttempts: provider.maxAttempts,
    retryDelayMs: provider.retryDelayMs,
    toolChoiceMode: provider.toolChoiceMode,
    runtimeContextPlacement: provider.runtimeContextPlacement,
    promptLayout: provider.promptLayout,
    ...(provider.reasoningSummary === undefined ? {} : { reasoningSummary: provider.reasoningSummary }),
    reasoningEncryptedContent: provider.reasoningEncryptedContent,
    ...(provider.reasoningHistoryPolicy === undefined ? {} : { reasoningHistoryPolicy: provider.reasoningHistoryPolicy }),
    ...(provider.temperature === undefined ? {} : { temperature: provider.temperature }),
    ...(provider.topP === undefined ? {} : { topP: provider.topP }),
    ...(provider.reasoningEffort === undefined ? {} : { reasoningEffort: provider.reasoningEffort }),
    ...(provider.thinkingMode === undefined ? {} : { thinkingMode: provider.thinkingMode }),
    ...(provider.enableThinking === undefined ? {} : { enableThinking: provider.enableThinking }),
    ...(provider.thinkingEffort === undefined ? {} : { thinkingEffort: provider.thinkingEffort }),
    reasoningVisibility: provider.reasoningVisibility,
    ...(provider.planningThinkingMode === undefined ? {} : { planningThinkingMode: provider.planningThinkingMode }),
    ...(provider.chatTemplateKwargs === undefined ? {} : { chatTemplateKwargs: provider.chatTemplateKwargs }),
    reasoning: provider.reasoning,
    providerOptions: provider.providerOptions,
    providerParameters: provider.providerParameters,
    protocol: provider.protocol,
  }));
}

function legacyModelKeyForProvider(provider: OpenAICompatibleProviderConfig): string {
  const candidate = provider.defaultModel.trim().toLowerCase();
  return MODEL_KEY_PATTERN.test(candidate) ? candidate : provider.key;
}

function requireObject(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be a JSON object`);
  }
  return value as Record<string, unknown>;
}

function assertExactKeys(value: Record<string, unknown>, allowed: readonly string[], label: string): void {
  const invalid = Object.keys(value).filter((key) => !allowed.includes(key));
  if (invalid.length > 0) throw new Error(`${label} contains unsupported fields: ${invalid.join(", ")}`);
}

/**
 * Preserve provider-owned request parameters without making the registry know
 * every vendor extension. Core connection and runtime fields are excluded by
 * the caller's known-name list; extensions are still bounded to JSON data so
 * they can be durably persisted and safely serialized onto the wire.
 */
function collectProviderParameters(
  value: Record<string, unknown>,
  known: readonly string[],
  label: string,
  inherited: Readonly<Record<string, unknown>> = {},
): Readonly<Record<string, unknown>> {
  const parameters: Record<string, unknown> = { ...inherited };
  for (const [key, parameter] of Object.entries(value)) {
    if (known.includes(key)) continue;
    if (key === "__proto__" || key === "prototype" || key === "constructor") {
      throw new Error(`${label} contains a forbidden extension key: ${key}`);
    }
    parameters[key] = parameter;
  }
  try {
    const serialized = JSON.stringify(parameters);
    if (serialized === undefined || serialized.length > 65_536) throw new Error();
    const parsed = JSON.parse(serialized) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
    return parsed as Readonly<Record<string, unknown>>;
  } catch {
    throw new Error(`${label} must contain JSON values of at most 65536 characters`);
  }
}

function requireProviderKey(value: unknown, label: string): string {
  const key = requireNonEmptyString(value, label, 80);
  if (!PROVIDER_KEY_PATTERN.test(key)) throw new Error(`${label} must use lowercase kebab-case`);
  return key;
}

function requireModelKey(value: unknown, label: string): string {
  const key = requireNonEmptyString(value, label, 120);
  if (!MODEL_KEY_PATTERN.test(key)) throw new Error(`${label} must use lowercase model-key syntax`);
  return key;
}

function requireEnvironmentKey(value: unknown, label: string): string {
  const key = requireNonEmptyString(value, label, 128);
  if (!ENVIRONMENT_KEY_PATTERN.test(key)) throw new Error(`${label} must be an environment-variable name`);
  return key;
}

function requireHttpUrl(value: unknown, label: string): string {
  const raw = requireNonEmptyString(value, label, 4_000);
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`${label} must be an absolute HTTP(S) URL`);
  }
  if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) {
    throw new Error(`${label} must be an HTTP(S) URL without embedded credentials`);
  }
  url.hash = "";
  return url.toString().replace(/\/$/u, "");
}

function requireNonEmptyString(value: unknown, label: string, maximum: number): string {
  if (typeof value !== "string" || value.trim().length === 0 || value.trim().length > maximum) {
    throw new Error(`${label} must be a non-empty string of at most ${maximum} characters`);
  }
  return value.trim();
}

function optionalInteger(
  value: unknown,
  fallback: number,
  minimum: number,
  maximum: number,
  label: string,
): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || (value as number) < minimum || (value as number) > maximum) {
    throw new Error(`${label} must be an integer between ${minimum} and ${maximum}`);
  }
  return value as number;
}

function optionalDisplayName(value: unknown, fallback: string, label: string): string {
  if (value === undefined) return fallback;
  return requireNonEmptyString(value, label, 120);
}

function optionalToolChoiceMode(
  value: unknown,
  label: string,
  fallback: "native" | "constrained-as-auto" | "named-as-required" = "native",
): "native" | "constrained-as-auto" | "named-as-required" {
  if (value === undefined) return fallback;
  if (value === "native" || value === "constrained-as-auto" || value === "named-as-required") return value;
  throw new Error(`${label} must be native, constrained-as-auto, or named-as-required`);
}

function optionalRuntimeContextPlacement(
  value: unknown,
  label: string,
  fallback: RuntimeContextPlacement = "system",
): RuntimeContextPlacement {
  if (value === undefined) return fallback;
  if (value === "system" || value === "user-envelope") return value;
  throw new Error(`${label} must be system or user-envelope`);
}

function optionalBoolean(value: unknown, fallback: boolean, label: string): boolean {
  if (value === undefined) return fallback;
  if (typeof value === "boolean") return value;
  throw new Error(`${label} must be a boolean`);
}

function optionalThinkingMode(
  value: unknown,
  label: string,
  fallback?: "enabled" | "disabled",
): "enabled" | "disabled" | undefined {
  if (value === undefined) return fallback;
  if (value === "enabled" || value === "disabled") return value;
  throw new Error(`${label} must be enabled or disabled`);
}

function optionalThinkingEffort(
  value: unknown,
  label: string,
  fallback?: "low" | "medium" | "high",
): "low" | "medium" | "high" | undefined {
  if (value === undefined) return fallback;
  if (value === "low" || value === "medium" || value === "high") return value;
  throw new Error(`${label} must be low, medium, or high`);
}

function optionalReasoningVisibility(
  value: unknown,
  label: string,
  fallback: "visible" | "hidden" = "visible",
): "visible" | "hidden" {
  if (value === undefined) return fallback;
  if (value === "visible" || value === "hidden") return value;
  throw new Error(`${label} must be visible or hidden`);
}

function optionalReasoningEffort(
  value: unknown,
  label: string,
  fallback?: "none" | "low" | "medium" | "high",
): "none" | "low" | "medium" | "high" | undefined {
  if (value === undefined) return fallback;
  if (value === "none" || value === "low" || value === "medium" || value === "high") return value;
  throw new Error(`${label} must be none, low, medium, or high`);
}

/** A provider-owned JSON object forwarded as `chat_template_kwargs`. */
function optionalJsonObject(
  value: unknown,
  label: string,
  fallback?: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> | undefined {
  if (value === undefined) return fallback;
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be a JSON object`);
  }
  try {
    const serialized = JSON.stringify(value);
    if (serialized === undefined || serialized.length > 16_384) throw new Error();
    const parsed = JSON.parse(serialized) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
    return parsed as Readonly<Record<string, unknown>>;
  } catch {
    throw new Error(`${label} must be a JSON object of at most 16384 characters`);
  }
}

function optionalProtocol(
  value: unknown,
  label: string,
  fallback: "chat-completions" | "responses" = "chat-completions",
): "chat-completions" | "responses" {
  if (value === undefined) return fallback;
  if (value === "chat-completions" || value === "responses") return value;
  throw new Error(`${label} must be chat-completions or responses`);
}

function optionalReasoningSummary(
  value: unknown,
  label: string,
  fallback?: "auto" | "detailed",
): "auto" | "detailed" | undefined {
  if (value === undefined) return fallback;
  if (value === "auto" || value === "detailed") return value;
  throw new Error(`${label} must be auto or detailed`);
}

function optionalSamplingNumber(value: unknown, max: number, label: string, inherited?: number): number | undefined {
  if (value === undefined) return inherited;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > max) {
    throw new Error(`${label} must be a number between 0 and ${max}`);
  }
  return value;
}

function validateSdkConfiguration(config: Record<string, unknown>, kind: ModelProviderKind, protocol: string, label: string): void {
  const definition = modelProviderDefinition(kind);
  if (!(definition.protocols as readonly string[]).includes(protocol)) throw new TypeError(`${label}.protocol is unsupported by ${kind}`);
  if (config.reasoning !== undefined && ["reasoningEffort", "thinkingMode", "thinkingEffort", "enableThinking", "planningThinkingMode"].some(key => config[key] !== undefined)) throw new TypeError(`${label}.reasoning cannot be combined with legacy thinking controls`);
  if (kind !== "openai-compatible" && ["thinkingMode", "thinkingEffort", "enableThinking", "planningThinkingMode", "chatTemplateKwargs"].some(key => config[key] !== undefined)) throw new TypeError(`${label} uses native SDK options; use providerOptions for vendor controls`);
  if (config.providerOptions !== undefined) {
    const options = requireObject(config.providerOptions, `${label}.providerOptions`);
    if (JSON.stringify(options).length > 65536) throw new TypeError(`${label}.providerOptions is too large`);
    if (Object.keys(options).some(key => (MODEL_SDK_RESERVED_OPTION_KEYS as readonly string[]).includes(key))) throw new TypeError(`${label}.providerOptions contains reserved fields`);
  }
}

function optionalPromptLayout(value: unknown, label: string, fallback: import("./contracts.ts").PromptLayout = "legacy"): import("./contracts.ts").PromptLayout {
  if (value === undefined) return fallback;
  if (value === "legacy" || value === "stable-prefix-v1" || value === "history-prefix-v1" || value === "history-prefix-v2") return value;
  throw new TypeError(`${label} must be legacy, stable-prefix-v1, history-prefix-v1, or history-prefix-v2`);
}

function optionalReasoningHistoryPolicy(value: unknown, label: string, fallback?: "retain" | "releasable"): "retain" | "releasable" | undefined {
  if (value === undefined) return fallback;
  if (value !== "retain" && value !== "releasable") throw new TypeError(`${label} must be retain or releasable`);
  return value;
}

function validateReasoningHistoryPolicy(encrypted: boolean, policy: "retain" | "releasable" | undefined, label: string): void {
  if (encrypted && policy === "releasable") throw new TypeError(`${label}: encrypted reasoning continuation requires retained history`);
}
