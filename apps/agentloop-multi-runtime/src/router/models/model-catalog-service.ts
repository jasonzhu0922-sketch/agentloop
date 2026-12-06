import { assertRunSettingsPlacement, type RunSettingsSnapshot } from "../../shared/run-settings-contracts.ts";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { LlmProviderRegistry, MODEL_CONFIGURATION_EDITOR_SCHEMA, type SqlConnection } from "@zhujun/agentloop";
import { canonicalJson, PlatformError } from "../../platform/contracts.ts";
import type { AgentRegistry } from "../../platform/registry.ts";
import type { HostModelConfiguration, ModelCatalogRevision, ModelConfiguration } from "../../shared/model-catalog-contracts.ts";

/** SQL owns immutable catalog revisions. Secret values use AEAD with a deployment-owned encryption key. */
export class ModelCatalogService {
  private readonly database: SqlConnection;
  private readonly registry: AgentRegistry;
  private readonly key: Buffer;
  constructor(database: SqlConnection, registry: AgentRegistry, key: Buffer) {
    if (key.length !== 32) throw new Error("model_catalog_encryption_key_invalid");
    this.database = database; this.registry = registry; this.key = key;
  }
  async revision(revision?: number): Promise<ModelCatalogRevision> {
    const head = revision ?? (await this.registry.get<{ revision: number }>("model-catalog-head", "current"))?.revision;
    const value = head ? await this.registry.get<ModelCatalogRevision>("model-catalog-revision", String(head)) : undefined;
    if (!value) throw new PlatformError("model_catalog_not_configured", 503);
    return value;
  }
  async seed(raw: unknown, environment: Readonly<Record<string, string | undefined>>) {
    if (await this.registry.get("model-catalog-head", "current")) return;
    const value = structuredClone(raw) as ModelConfiguration;
    const keys: Record<string, string> = {};
    for (const [id, provider] of Object.entries(value.providers ?? {})) {
      const secret = provider.apiKey ?? (typeof provider.apiKeyEnv === "string" ? environment[provider.apiKeyEnv] : undefined);
      if (typeof secret === "string" && secret) keys[id] = secret;
      delete provider.apiKey;
      // Preserve legacy layout compatibility in imported deployment config. New editors cannot change layout.
    }
    await this.save({ expectedRevision: 0, configuration: value, credentials: keys }, "deployment-bootstrap", true);
  }
  async adminSnapshot() {
    const value = await this.revision();
    const configured: Record<string, boolean> = {};
    for (const [id, ref] of Object.entries(value.credentialRefs)) configured[id] = !!await this.registry.get("model-credential", ref);
    return { schema: value.schema, revision: value.revision, configuration: value.configuration, credentialConfigured: configured, updatedAt: value.createdAt, editorSchema: MODEL_CONFIGURATION_EDITOR_SCHEMA };
  }
  async save(body: unknown, actor: string, importing = false) {
    const input = object(body);
    if (Object.keys(input).some(k => !["expectedRevision", "configuration", "credentials"].includes(k)) || !Number.isSafeInteger(input.expectedRevision)) throw new PlatformError("invalid_model_catalog_request", 400);
    const configuration = structuredClone(input.configuration) as ModelConfiguration;
    object(configuration); object(configuration.providers); object(configuration.models);
    if (Object.keys(configuration).some(k => !["defaultProvider", "defaultModelKey", "providers", "models"].includes(k))) throw new PlatformError("invalid_model_catalog_request", 400);
    if (!Object.keys(configuration.providers).length || !Object.keys(configuration.models).length) throw new PlatformError("model_catalog_requires_model", 400);
    const credentials = input.credentials === undefined ? {} : object(input.credentials);
    if (Object.keys(credentials).some(k => !Object.hasOwn(configuration.providers, k))) throw new PlatformError("invalid_credential_provider", 400);
    for (const [providerId, provider] of Object.entries(configuration.providers)) {
      object(provider);
      if (provider.apiKey !== undefined) throw new PlatformError("model_secret_must_use_credential_field", 400);
      if (!importing && provider.promptLayout !== undefined) {
        const old = await this.registry.get<{ revision: number }>("model-catalog-head", "current");
        if (!old || canonicalJson((await this.revision(old.revision)).configuration.providers[providerId]?.promptLayout) !== canonicalJson(provider.promptLayout)) throw new PlatformError("prompt_layout_runtime_owned", 400);
      }
      let endpoint: URL;
      try { endpoint = new URL(String(provider.baseUrl)); } catch { throw new PlatformError("invalid_provider_endpoint", 400); }
      if (!["http:", "https:"].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) throw new PlatformError("invalid_provider_endpoint", 400);
      // Keep endpoints explicit and deployment-visible. Connectivity checks do not run on save.
      provider.apiKeyEnv ??= `PLATFORM_MODEL_${createHash("sha256").update(providerId).digest("hex").slice(0, 16).toUpperCase()}`;
    }
    for (const [modelId, model] of Object.entries(configuration.models)) {
      object(model);
      if (!importing && model.promptLayout !== undefined) {
        const old = await this.registry.get<{ revision: number }>("model-catalog-head", "current");
        if (!old || canonicalJson((await this.revision(old.revision)).configuration.models[modelId]?.promptLayout) !== canonicalJson(model.promptLayout)) throw new PlatformError("prompt_layout_runtime_owned", 400);
      }
      if (model.apiKey !== undefined || model.apiKeyEnv !== undefined || model.baseUrl !== undefined) throw new PlatformError("model_provider_override_denied", 400);
    }
    try { LlmProviderRegistry.fromConfigObject(configuration, {}); } catch { throw new PlatformError("invalid_model_configuration", 400); }
    const identities = new Map<string, string>();
    for (const provider of Object.values(configuration.providers)) {
      const name = String(provider.apiKeyEnv), identity = canonicalJson([provider.kind, provider.baseUrl]);
      if (identities.has(name) && identities.get(name) !== identity) throw new PlatformError("credential_environment_collision", 400);
      identities.set(name, identity);
    }
    await this.database.transaction(async () => {
      if (this.database.dialect === "postgres") await this.database.prepare("SELECT pg_advisory_xact_lock(hashtext(?))").get("agentloop.platform.model-catalog");
      const runSettings = await this.registry.get<RunSettingsSnapshot>("runtime-run-settings", "current");
      if (runSettings?.saved) {
        try { assertRunSettingsPlacement(runSettings, configuration); } catch { throw new PlatformError("run_settings_placement_conflict", 400); }
      }
      const current = (await this.registry.get<{ revision: number }>("model-catalog-head", "current"))?.revision ?? 0;
      if (current !== input.expectedRevision) throw new PlatformError("model_catalog_revision_conflict", 409);
      // A model key is an execution identity. Semantic edits use a new key so Run adapter limits and
      // native continuation contracts cannot change between planning/execution/recovery factories.
      for (const prior of await this.registry.list<ModelCatalogRevision>("model-catalog-revision")) {
        for (const key of Object.keys(configuration.models)) {
          if (prior.configuration.models[key] && modelSemantics(prior.configuration, key) !== modelSemantics(configuration, key)) throw new PlatformError("model_key_semantics_immutable", 409);
        }
      }
      const refs: Record<string, string> = {};
      for (const [id, provider] of Object.entries(configuration.providers)) {
        const ref = createHash("sha256").update(canonicalJson([provider.kind, provider.baseUrl, provider.apiKeyEnv])).digest("hex");
        refs[id] = ref;
        const secret = credentials[id];
        if (secret !== undefined) {
          if (typeof secret !== "string" || !secret.trim() || secret.length > 8192) throw new PlatformError("invalid_provider_credential", 400);
          const iv = randomBytes(12), cipher = createCipheriv("aes-256-gcm", this.key, iv);
          cipher.setAAD(Buffer.from(ref)); const encrypted = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
          await this.registry.put("model-credential", ref, { iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), ciphertext: encrypted.toString("base64") });
        }
        if (!await this.registry.get("model-credential", ref)) throw new PlatformError("provider_credential_required", 400);
      }
      const revision = current + 1;
      await this.registry.put("model-catalog-revision", String(revision), { schema: "agentloop.modelCatalog/v1", revision, configuration, credentialRefs: refs, createdAt: Date.now() } satisfies ModelCatalogRevision, true);
      await this.registry.put("model-catalog-head", "current", { revision });
      await this.registry.audit(actor, "model.catalog.update", "models", { revision, providerCount: Object.keys(configuration.providers).length, modelCount: Object.keys(configuration.models).length, credentialsRotated: Object.keys(credentials) });
    });
    return this.adminSnapshot();
  }
  async forHost(revision?: number, modelKeys?: readonly string[]): Promise<HostModelConfiguration> {
    const source = await this.revision(revision), configuration = structuredClone(source.configuration);
    if (modelKeys) configuration.models = Object.fromEntries(Object.entries(configuration.models).filter(([key]) => modelKeys.includes(key)));
    if (!Object.keys(configuration.models).length) throw new PlatformError("release_model_catalog_empty", 503);
    const used = new Set(Object.values(configuration.models).map(model => String(model.providerKey)));
    configuration.providers = Object.fromEntries(Object.entries(configuration.providers).filter(([key]) => used.has(key)));
    if (!Object.hasOwn(configuration.models, configuration.defaultModelKey)) configuration.defaultModelKey = Object.keys(configuration.models)[0];
    configuration.defaultProvider = String(configuration.models[configuration.defaultModelKey].providerKey);
    const credentials: Record<string, string> = {};
    for (const [id, provider] of Object.entries(configuration.providers)) {
      const ref = source.credentialRefs[id], value = await this.registry.get<{ iv: string; tag: string; ciphertext: string }>("model-credential", ref);
      if (!value) throw new PlatformError("provider_credential_unavailable", 503);
      try {
        const decipher = createDecipheriv("aes-256-gcm", this.key, Buffer.from(value.iv, "base64")); decipher.setAAD(Buffer.from(ref)); decipher.setAuthTag(Buffer.from(value.tag, "base64"));
        credentials[String(provider.apiKeyEnv)] = Buffer.concat([decipher.update(Buffer.from(value.ciphertext, "base64")), decipher.final()]).toString("utf8");
      } catch { throw new PlatformError("provider_credential_unavailable", 503); }
    }
    return { schema: "agentloop.hostModelConfiguration/v1", revision: source.revision, configuration, credentials };
  }
}
export function modelSemantics(configuration: ModelConfiguration, key: string) {
  const model = configuration.models[key], provider = configuration.providers[String(model.providerKey)];
  const effective = { ...provider, ...model };
  for (const field of ["providerKey", "displayName", "defaultModel", "apiKeyEnv", "apiKey"]) delete effective[field];
  return canonicalJson(effective);
}
function object(value: unknown): Record<string, any> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new PlatformError("invalid_model_catalog_request", 400);
  return value as Record<string, any>;
}
/** Keep outside SQL backups. Missing key for an existing catalog must fail closed, never regenerate. */
export async function modelCatalogEncryptionKey(path: string, catalogExists: boolean): Promise<Buffer> {
  try { const info = await stat(path); if ((info.mode & 0o077) !== 0) throw new Error("model_key_permissions_invalid"); const value = await readFile(path); if (value.length !== 32) throw new Error("model_key_invalid"); return value; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT" || catalogExists) throw new Error("model_key_unavailable"); }
  await mkdir(dirname(path), { recursive: true, mode: 0o700 }); const value = randomBytes(32); await writeFile(path, value, { mode: 0o600, flag: "wx" }); return value;
}
