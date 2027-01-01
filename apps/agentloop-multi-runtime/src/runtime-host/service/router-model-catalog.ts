import { HostDispatchStore } from "../persistence/host-dispatch-store.ts";
import type { AgentExecutionBinding } from "../../platform/contracts.ts";
import { LlmProviderRegistry, type ModelAdapter, type ModelInvocation, type ModelRetryReporter, type RuntimePersistence } from "@zhujun/agentloop";
import type { ImageGeneration } from "@zhujun/agentloop-agent";
import type { RuntimeDispatchEnvelope } from "../../shared/contracts.ts";
import type { HostModelConfiguration, ImageConnection } from "../../shared/model-catalog-contracts.ts";

/** A run retains its first catalog revision; provider keys are re-resolved on every invocation for rotation. */
export class RouterModelCatalog {
  private current?: HostModelConfiguration;
  private readonly registries = new Map<string, LlmProviderRegistry>();
  private readonly environments = new Map<number, Record<string, string>>();
  private readonly pinned = new Map<string, number>();
  private readonly configurations = new Map<number, HostModelConfiguration>();
  private readonly pinning = new Map<string, Promise<number>>();
  private readonly options: {
    routerUrl: string; runtimeId: string; token: string; binding?: AgentExecutionBinding; revision?: number;
    state: RuntimePersistence;
    fetchImpl?: typeof fetch;
  };
  constructor(options: RouterModelCatalog["options"]) { this.options = options; }
  configurationForValidation() { return this.current?.configuration; }
  retainedModelKeys() { return [...new Set([...this.configurations.values()].flatMap(value => Object.keys(value.configuration.models)))]; }
  defaultModelKey() { return this.current?.configuration.defaultModelKey; }
  async refresh() {
    this.current = await this.fetch(this.options.revision);
    this.configurations.set(this.current.revision, this.current);
    const { binding, state, runtimeId } = this.options;
    const owned = binding ? new Set(await new HostDispatchStore(state, runtimeId, binding).ownedRunIds()) : undefined;
    for (const observation of await this.options.state.records.find("runtime_observations", { scope: "platform.run-model-catalog/v1" })) {
      if (owned && !owned.has(observation.id)) continue;
      const revision = JSON.parse(observation.payload_json).revision;
      this.pinned.set(observation.id, revision);
      if (!this.configurations.has(revision)) this.configurations.set(revision, await this.fetch(revision));
    }
    return this.registry(this.current);
  }
  private registry(value: HostModelConfiguration) {
    // Keep the registry across credential rotation to preserve native Responses continuation state.
    const key = String(value.revision);
    const environment = this.environments.get(value.revision) ?? {};
    for (const key of Object.keys(environment)) delete environment[key];
    Object.assign(environment, value.credentials); this.environments.set(value.revision, environment);
    let registry = this.registries.get(key);
    if (!registry) { registry = LlmProviderRegistry.fromConfigObject(value.configuration, environment); this.registries.set(key, registry); }
    return registry;
  }
  create(modelKey: string, retry?: ModelRetryReporter): ModelAdapter {
    if (!this.current) throw new Error("model_catalog_not_loaded");
    const source = Object.hasOwn(this.current.configuration.models, modelKey) ? this.current
      : [...this.configurations.values()].find(value => Object.hasOwn(value.configuration.models, modelKey));
    if (!source) throw new Error("model_not_in_retained_catalog");
    const initial = this.registry(source).create(modelKey, retry);
    const adapter = (invocation: ModelInvocation) => {
      const revision = this.pinned.get(invocation.runId) ?? source.revision;
      const configuration = this.configurations.get(revision);
      if (!configuration) throw new Error("pinned_model_configuration_unavailable");
      return this.registry(configuration).create(modelKey, retry);
    };
    const resolve = async (invocation: ModelInvocation) => {
      const runId = invocation.runId;
      let revision = this.pinned.get(runId) ?? source.revision;
      if (runId) {
        let pending = this.pinning.get(runId);
        if (!pending) {
          pending = (async () => {
            const scope = "platform.run-model-catalog/v1";
            const prior = (await this.options.state.records.find("runtime_observations", { scope, id: runId }))[0];
            if (prior) return JSON.parse(prior.payload_json).revision as number;
            await this.options.state.records.insert("runtime_observations", { scope, id: runId, category: "config", created_at: Date.now(), payload_json: JSON.stringify({ revision }) });
            return revision;
          })();
          this.pinning.set(runId, pending);
        }
        revision = await pending; this.pinned.set(runId, revision);
      }
      const current = await this.fetch(revision);
      this.configurations.set(revision, current);
      return this.registry(current).create(modelKey, retry);
    };
    return {
      limits: initial.limits,
      completedExchangePolicy: initial.completedExchangePolicy,
      reasoningHistoryPolicy: initial.reasoningHistoryPolicy,
      reasoningVisibility: initial.reasoningVisibility,
      completeTimeoutMs: initial.completeTimeoutMs,
      operationTimeoutMs: initial.operationTimeoutMs,
      estimateInputTokens: invocation => adapter(invocation).estimateInputTokens?.(invocation),
      requestLogContext: (invocation, stream) => adapter(invocation).requestLogContext?.(invocation, stream),
      complete: async (invocation, signal) => (await resolve(invocation)).complete(invocation, signal),
      ...(initial.streamComplete ? { streamComplete: async (invocation, emit, signal) => {
        const model = await resolve(invocation);
        if (!model.streamComplete) throw new Error("pinned_model_streaming_unavailable");
        return model.streamComplete(invocation, emit, signal);
      } } : {}),
    };
  }
  imageGeneration(executionForRun: (runId: string, actor: string) => Promise<RuntimeDispatchEnvelope | undefined>): ImageGeneration {
    return {
      enabled: () => this.current?.imageEnabled === true,
      request: async (runId, actor, prompt, signal) => {
        const imageExecution = await executionForRun(runId, actor);
        if (!imageExecution) throw Error("design_provider_binding_missing");
        const { model, baseUrl, apiKey } = await this.configurationRequest({ imageExecution }, signal)
          .catch(() => { throw Error("design_provider_not_authorized"); }) as ImageConnection;
        const endpoint = new URL(baseUrl + "/responses");
        if (!apiKey || !model || endpoint.protocol !== "https:" || endpoint.username || endpoint.password || endpoint.search || endpoint.hash)
          throw Error("design_provider_config_invalid");
        const response = await fetch(endpoint, {
          method: "POST", redirect: "error", signal,
          headers: { Authorization: "Bearer " + apiKey, "Content-Type": "application/json", Accept: "text/event-stream" },
          body: JSON.stringify({ model, input: "Use image_generation to create exactly one image. " + prompt,
            tools: [{ type: "image_generation" }], tool_choice: "auto", stream: true, store: false }),
        });
        return { response, model };
      },
    };
  }
  private async configurationRequest(params: { revision?: number; imageExecution?: RuntimeDispatchEnvelope }, signal?: AbortSignal): Promise<unknown> {
    const response = await (this.options.fetchImpl ?? fetch)(new URL("/v1/internal/model-configuration", this.options.routerUrl), {
      method: "POST", redirect: "error", signal: AbortSignal.any([AbortSignal.timeout(10_000), ...(signal ? [signal] : [])]),
      headers: { authorization: `Bearer ${this.options.token}`, "content-type": "application/json" },
      body: JSON.stringify({ runtimeId: this.options.runtimeId, ...params, ...(this.options.binding ? { binding: this.options.binding } : {}) }),
    });
    if (!response.ok) throw new Error(`router_model_configuration_denied:${response.status}`);
    const text = await response.text(); if (text.length > 1_048_576) throw new Error("router_model_configuration_oversize");
    return JSON.parse(text);
  }
  private async fetch(revision?: number): Promise<HostModelConfiguration> {
    const value = await this.configurationRequest({ revision }) as HostModelConfiguration;
    if (value.schema !== "agentloop.hostModelConfiguration/v1" || !Number.isSafeInteger(value.revision) || revision !== undefined && value.revision !== revision) throw new Error("router_model_configuration_invalid");
    return value;
  }
}
