import { createHash } from 'node:crypto';
import type { CapabilityGrant, RuntimeTool, ToolExecutionContext, RuntimeResultRepository } from '@zhujun/agentloop';
import { BrowserError, type BrowserTransport } from './contracts.ts';
import { createBrowserTools } from './tools.ts';
import { permittedDocument } from './origin-guard.ts';
export interface BrowserResource {
  readonly endpoint: string;
  readonly mode: 'attached' | 'dedicated';
  /** Empty allows all HTTP(S) sites; nonempty restricts to exact origins. */
  readonly origins: readonly string[];
  /** Required for attached instances; obtained through an explicit host selection. */
  readonly tabs?: readonly string[];
}
export interface BrowserArtifactWriter {
  (context: ToolExecutionContext, input: { path: string; bytes: Uint8Array; mime: 'image/png' }): Promise<Record<string, unknown>>;
}
const claims = new Map<string, BrowserPlugin>();
export function validateBrowserResource(resource: BrowserResource): void {
  if (!['attached', 'dedicated'].includes(resource.mode)) throw new BrowserError('browser_connection_mode_invalid');
  const endpoint = new URL(resource.endpoint);
  if (endpoint.protocol !== 'ws:' || !['127.0.0.1', '[::1]'].includes(endpoint.hostname) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash || !/^\/devtools\/browser\/[a-zA-Z0-9-]+$/.test(endpoint.pathname)) throw new BrowserError('browser_local_endpoint_invalid');
  if (resource.origins.length > 30 || resource.origins.some(origin => {
    try { const url = new URL(origin); return !['http:', 'https:'].includes(url.protocol) || url.origin !== origin || Boolean(url.username || url.password); } catch { return true; }
  })) throw new BrowserError('browser_origins_invalid');
  if (resource.mode === 'attached' && (!resource.tabs?.length || resource.tabs.length > 100 || resource.tabs.some(tab => !/^[a-zA-Z0-9_-]{1,128}$/.test(tab)))) throw new BrowserError('browser_explicit_tabs_required');
}
export class BrowserPlugin {
  private enabled = false;
  private revision = 0;
  private transport?: BrowserTransport;
  private connectingTransport?: BrowserTransport;
  private resource?: BrowserResource;
  private busy = false;
  private connecting = false;
  private product?: string;
  readonly ownerUserId: string;
  private readonly transportFactory: () => BrowserTransport;
  private readonly writeArtifact?: BrowserArtifactWriter;
  constructor(ownerUserId: string, transportFactory: () => BrowserTransport, writeArtifact?: BrowserArtifactWriter) { this.ownerUserId = ownerUserId; this.transportFactory = transportFactory; this.writeArtifact = writeArtifact; }
  status() { return { enabled: this.enabled, connected: Boolean(this.transport) && this.transport?.alive !== false, revision: this.revision,
    ...(this.resource ? { mode: this.resource.mode, origins: this.resource.origins, tabCount: this.resource.tabs?.length, product: this.product } : {}),
    visualInput: false, screenshotAvailable: Boolean(this.writeArtifact) }; }
  enable(): void { if (!this.enabled) { this.enabled = true; this.revision++; } }
  async connect(resource: BrowserResource): Promise<void> {
    validateBrowserResource(resource);
    if (!this.enabled) throw new BrowserError('browser_disabled');
    if (this.connecting || this.transport) throw new BrowserError('browser_already_connected');
    if (claims.has(resource.endpoint)) throw new BrowserError('browser_instance_in_use');
    this.connecting = true; claims.set(resource.endpoint, this);
    const revision = ++this.revision;
    let transport: BrowserTransport | undefined;
    try {
      transport = this.transportFactory(); this.connectingTransport = transport;
      const result = await transport.request('connect', { endpoint: resource.endpoint, origins: [...resource.origins], ...(resource.tabs ? { tabs: [...resource.tabs] } : {}) });
      if (!this.enabled || this.revision !== revision) throw new BrowserError('browser_resource_revoked');
      this.resource = structuredClone(resource); this.product = typeof result.product === 'string' ? result.product : undefined; this.transport = transport;
    } catch (error) { await transport?.close(); if (claims.get(resource.endpoint) === this) claims.delete(resource.endpoint); throw error; }
    finally { this.connecting = false; this.connectingTransport = undefined; }
  }
  async disable(): Promise<void> { this.enabled = false; await this.disconnect(); }
  async disconnect(): Promise<void> {
    this.revision++; const transport = this.transport; this.transport = undefined;
    // Fence first; do not wait on process shutdown to revoke authority.
    for (const [key, owner] of claims) if (owner === this) claims.delete(key);
    this.resource = undefined; this.product = undefined;
    await transport?.close();
    await this.connectingTransport?.close();
  }
  declaredTools(results?: Pick<RuntimeResultRepository,'readAuthorized'>): RuntimeTool<unknown>[] {
    return createBrowserTools(this, this.revision, Boolean(this.writeArtifact), results);
  }
  permitsDocument(url: string): boolean {
    return !!this.resource && permittedDocument(url, this.resource.origins);
  }
  tools(results?: Pick<RuntimeResultRepository,'readAuthorized'>): RuntimeTool<unknown>[] {
    return this.enabled && this.transport && this.transport.alive !== false ? this.declaredTools(results) : [];
  }
  available(grant: CapabilityGrant, revision: number): boolean {
    return this.enabled && Boolean(this.transport) && this.transport?.alive !== false && this.revision === revision && grant.actorUserId === this.ownerUserId;
  }
  async invoke(operation: string, input: Record<string, unknown>, context: ToolExecutionContext, revision: number, toolName: string): Promise<unknown> {
    if (!this.available(context.grant, revision)) throw new BrowserError('browser_resource_revoked');
    if (!context.grant.allowedToolNames.has(toolName)) throw new BrowserError('browser_tool_not_granted');
    if (context.signal?.aborted) throw new BrowserError('browser_cancelled');
    if (this.busy) throw new BrowserError('browser_resource_busy');
    this.busy = true;
    const { path, ...parameters } = input;
    try {
      const result = await this.transport!.request(operation, parameters, context.signal, context.execution);
      if (!this.available(context.grant, revision)) throw new BrowserError('browser_resource_revoked', 'unknown');
      if (typeof result.imageBase64 === 'string') {
        if (!this.writeArtifact || typeof path !== 'string') throw new BrowserError('browser_artifact_writer_unavailable', 'unknown');
        const bytes = Buffer.from(result.imageBase64, 'base64');
        if (bytes.length > 10 * 1024 * 1024 || bytes.length < 24 || !bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) throw new BrowserError('browser_invalid_image', 'unknown');
        const receipt = await this.writeArtifact(context, { path, bytes, mime: 'image/png' });
        return { ...receipt, mime: 'image/png', width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20),
          bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'),
          source: { tabRef: parameters.tabRef, url: result.url, captureScope: result.captureScope, documentVersionVerified: result.documentVersionVerified },
          saved: true, nativeImageProvided: false };
      }
      return result;
    } catch (error) {
      if (error instanceof BrowserError && error.code === 'browser_worker_disconnected' && revision === this.revision) await this.disconnect();
      throw error;
    } finally { this.busy = false; }
  }
}
