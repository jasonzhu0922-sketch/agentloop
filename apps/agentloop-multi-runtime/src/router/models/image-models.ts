import { randomUUID } from "node:crypto";
import type { SqlConnection } from "@zhujun/agentloop";
import { PlatformError, type AgentManifest } from "../../platform/contracts.ts";
import type { AgentRegistry } from "../../platform/registry.ts";
import { imageApiBase, type ImageConnection } from "../../shared/model-catalog-contracts.ts";
import { sealCredential, openCredential, type SealedCredential } from "./model-credentials.ts";

interface Entry extends Omit<ImageConnection, "apiKey"> {
  id: string;
  displayName: string;
  credential: SealedCredential;
}
interface Catalog {
  revision: number;
  models: Entry[];
  bindings: { agentId: string; modelId: string }[];
}
function invalid(): never { throw new PlatformError("invalid_image_model_request", 400); }
function fields(value: unknown, allowed: string[]) {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(k => !allowed.includes(k))) invalid();
  return value as Record<string, unknown>;
}
function text(value: unknown, max = 160) {
  if (typeof value !== "string" || !value.trim() || value.length > max || /[\x00-\x1f\x7f]/.test(value)) invalid();
  return value.trim();
}
function endpoint(value: unknown) {
  const raw = text(value, 2048);
  if (/[?#]/.test(raw)) invalid();
  let url: URL;
  try { url = new URL(raw); } catch { invalid(); }
  if (url.protocol !== "https:" || url.username || url.password) throw new PlatformError("invalid_provider_endpoint", 400);
  return url.href.replace(/\/+$/, "");
}
function entry(catalog: Catalog, id: unknown) {
  const item = catalog.models.find(m => m.id === id);
  if (!item) throw new PlatformError("image_model_not_found", 404);
  return item;
}
function identity(id: string, url: string) { return JSON.stringify(["image-responses", id, url]); }

/** Separate from conversation providers: no image credentials in default Host or user catalogs. */
export class ImageModels {
  private db: SqlConnection;
  private registry: AgentRegistry;
  private key: Buffer;
  constructor(db: SqlConnection, registry: AgentRegistry, key: Buffer) {
    this.db = db; this.registry = registry; this.key = key;
  }
  private async current(): Promise<Catalog> {
    return await this.registry.get<Catalog>("image-models", "current") ?? { revision: 0, models: [], bindings: [] };
  }
  async snapshot() {
    const { revision, models, bindings } = await this.current();
    return { revision, bindings, models: models.map(({ id, displayName, baseUrl, model, protocol = "responses" }) => ({ id, displayName, baseUrl, model, protocol })) };
  }
  async enabled(agentId: string) {
    return (await this.current()).bindings.some(b => b.agentId === agentId);
  }
  private connection(item: Entry): ImageConnection {
    return { protocol: item.protocol ?? "responses", baseUrl: item.baseUrl, model: item.model, apiKey: openCredential(this.key, identity(item.id, item.baseUrl), item.credential) };
  }
  async forExecution(agentId: string) {
    const catalog = await this.current();
    const binding = catalog.bindings.find(b => b.agentId === agentId);
    if (!binding) throw new PlatformError("image_model_not_bound", 403);
    return this.connection(entry(catalog, binding.modelId));
  }
  async change(body: unknown, actor: string) {
    const value = fields(body, ["action", "expectedRevision", "id", "model", "baseUrl", "displayName", "apiKey", "agentId", "protocol"]);
    const { action, expectedRevision } = value;
    if (!Number.isSafeInteger(expectedRevision)) invalid();
    await this.db.transaction(async () => {
      if (this.db.dialect === "postgres") await this.db.prepare("SELECT pg_advisory_xact_lock(hashtext(?))").get("agentloop.platform.image-models");
      const catalog = await this.current();
      if (catalog.revision !== expectedRevision) throw new PlatformError("image_model_revision_conflict", 409);
      const common = ["action", "expectedRevision", "id"];
      let id: string | null;
      let target = "models";
      if (action === "save") {
        fields(value, [...common, "displayName", "baseUrl", "model", "apiKey", "protocol"]);
        const prior = value.id === undefined ? undefined : entry(catalog, value.id);
        const baseUrl = endpoint(value.baseUrl), model = text(value.model), displayName = text(value.displayName);
        if (!/^[a-zA-Z0-9._:/-]+$/.test(model)) invalid();
        id = prior?.id ?? randomUUID();
        const credential = value.apiKey === undefined
          ? (prior?.baseUrl === baseUrl ? prior.credential : undefined)
          : sealCredential(this.key, identity(id, baseUrl), text(value.apiKey, 8192));
        if (!credential) throw new PlatformError("provider_credential_required", 400);
        const protocol = value.protocol === undefined ? prior?.protocol ?? "responses" : value.protocol;
        if (protocol !== "responses" && protocol !== "seektoken-jobs") invalid();
        const next: Entry = { id, displayName, baseUrl, model, credential, protocol };
        if (prior) Object.assign(prior, next);
        else catalog.models.push(next);
      } else if (action === "bind") {
        fields(value, [...common, "agentId"]);
        target = text(value.agentId);
        const manifest = await this.registry.get<AgentManifest>("manifest", target);
        if (!manifest?.capabilities.includes("image")) throw new PlatformError("image_agent_required", 400);
        id = value.id === null ? null : entry(catalog, value.id).id;
        catalog.bindings = catalog.bindings.filter(b => b.agentId !== target);
        if (id) catalog.bindings.push({ agentId: target, modelId: id });
      } else if (action === "delete") {
        fields(value, common);
        id = entry(catalog, value.id).id;
        if (catalog.bindings.some(b => b.modelId === id)) throw new PlatformError("image_model_in_use", 409);
        catalog.models = catalog.models.filter(m => m.id !== id);
      } else invalid();
      catalog.revision++;
      await this.registry.put("image-models", "current", catalog);
      await this.registry.audit(actor, "image.model." + action, target, { id, revision: catalog.revision, credentialChanged: value.apiKey !== undefined });
    });
    return this.snapshot();
  }
  async probe(body: unknown) {
    const { id, expectedRevision } = fields(body, ["id", "expectedRevision"]);
    const catalog = await this.current();
    if (catalog.revision !== expectedRevision) throw new PlatformError("image_model_revision_conflict", 409);
    const { apiKey, baseUrl, model, protocol } = this.connection(entry(catalog, id));
    try {
      const response = await fetch(imageApiBase({ baseUrl, protocol }) + "/models", { headers: { authorization: "Bearer " + apiKey },
        redirect: "error", signal: AbortSignal.timeout(12000) });
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        return { ok: false, status: response.status };
      }
      let size = 0;
      const chunks: Uint8Array[] = [];
      for await (const chunk of response.body) {
        if ((size += chunk.length) > 2_097_152) invalid();
        chunks.push(chunk);
      }
      const { data } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (!Array.isArray(data)) invalid();
      return { ok: true, listed: data.some(item => item?.id === model) };
    } catch { throw new PlatformError("image_probe_failed", 502); }
  }
}
