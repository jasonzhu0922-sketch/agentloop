import { DatabaseSync } from 'node:sqlite';
import { mkdir, realpath } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { AppError, ComputerExecutor, createRuntimeCapabilitySnapshotFromSources } from '@zhujun/agentloop';
import type { LocalRuntimeToolContribution } from '@zhujun/agentloop-local-runtime';
import type { BrowserPlugin, AgentBrowserClient } from '@zhujun/agentloop-browser';
class BrowserError extends Error { readonly code: string; constructor(code: string) { super(code); this.code = code; } }
export interface DesktopBrowserBinding { readonly chrome: string; readonly headless?: boolean }
export class DesktopBrowserHost {
  private readonly db: DatabaseSync;
  private plugin?: BrowserPlugin;
  private generation = 0;
  private dedicated?: AgentBrowserClient;
  private operation = false;
  private connecting = false;
  private closed = false;
  private preparationError?: string;
  private readonly applied = new Map<string, number>();
  private readonly root: string;
  private readonly binding?: DesktopBrowserBinding;
  constructor(root: string, owner: string, binding?: DesktopBrowserBinding) {
    this.root = root; this.binding = binding;
    this.db = new DatabaseSync(join(root, 'supervisor.db'));
    this.db.exec('CREATE TABLE IF NOT EXISTS desktop_browser_settings (singleton INTEGER PRIMARY KEY CHECK(singleton=1), enabled INTEGER NOT NULL, origins_json TEXT NOT NULL, revision INTEGER NOT NULL)');
    this.db.prepare("INSERT OR IGNORE INTO desktop_browser_settings VALUES(1,0,'[]',0)").run();
    this.owner = owner;
  }
  private readonly owner: string;
  private async initializePlugin(): Promise<void> {
    if (this.plugin) return;
    let component: typeof import('@zhujun/agentloop-browser');
    try { component = await import('@zhujun/agentloop-browser'); }
    catch { throw new BrowserError('browser_component_unavailable'); }
    this.plugin = new component.BrowserPlugin(this.owner, () => {
      if (!this.dedicated) throw new BrowserError('browser_component_unavailable');
      return this.dedicated;
    }, async (context, input) => {
      if (!context.grant.workspaceRoot) throw new BrowserError('browser_workspace_required');
      return new ComputerExecutor(context.grant.workspaceRoot, { fileRevisionScope: context.grant.runId }).writeBinaryFile(input.path, input.bytes);
    });
    if (this.settings().enabled) this.plugin?.enable();
  }
  private settings(): { enabled: boolean; origins: string[]; revision: number } {
    const row = this.db.prepare('SELECT enabled,origins_json,revision FROM desktop_browser_settings WHERE singleton=1').get()!;
    return { enabled: row.enabled === 1, origins: JSON.parse(row.origins_json as string), revision: row.revision as number };
  }
  /** Prepare an enabled account-owned dedicated resource before Runtime creation. */
  async prepare(): Promise<void> {
    if (!this.settings().enabled) return;
    try {
      await this.initializePlugin();
      if (!this.binding) throw new BrowserError('browser_component_unavailable');
      if (!this.dedicated) await this.connect();
      this.preparationError = undefined;
    } catch (error) {
      this.preparationError = error instanceof Error && 'code' in error && typeof error.code === 'string' && /^browser_[a-z_]+$/.test(error.code)
        ? error.code : 'browser_preparation_failed';
      // Other account capabilities remain available; this is not a successful binding.
    }
  }
  view() { return { ...this.settings(), ...(this.plugin?.status() ?? { connected: false, revision: 0, visualInput: false, screenshotAvailable: true }), componentAvailable: Boolean(this.binding),
    configuredRevision: this.settings().revision, dedicatedBrowserRunning: Boolean(this.dedicated), appliedRuntimes: [...this.applied].map(([runtimeId, revision]) => ({ runtimeId, effective: Boolean(this.plugin?.status().connected && revision === this.plugin?.status().revision) })),
    ...(this.preparationError ? { preparationError: this.preparationError } : {}), provider: 'agent-browser', supportedMode: 'dedicated', dailyChromeAttachmentVerified: false }; }
  async save(input: Record<string, unknown>): Promise<ReturnType<DesktopBrowserHost['view']>> {
    if (this.closed || ((this.operation || this.connecting) && input.enabled !== false)) throw new BrowserError('browser_resource_busy');
    if (Object.keys(input).some(key => !['enabled', 'origins', 'revision'].includes(key)) || typeof input.enabled !== 'boolean' || !Array.isArray(input.origins) || input.origins.length > 30 || input.origins.some(origin => {
      try { const url = new URL(String(origin)); return typeof origin !== 'string' || !['http:', 'https:'].includes(url.protocol) || url.origin !== origin || Boolean(url.username || url.password); } catch { return true; }
    })) throw new BrowserError('browser_settings_invalid');
    const current = this.settings();
    if (input.revision !== current.revision) throw new BrowserError('browser_settings_stale');
    this.operation = true; this.generation++;
    try {
      // Revocation must fence before persistence or asynchronous teardown.
      const teardown = this.plugin?.disable();
      this.db.prepare('UPDATE desktop_browser_settings SET enabled=?,origins_json=?,revision=revision+1 WHERE singleton=1').run(input.enabled ? 1 : 0, JSON.stringify(input.origins));
      await teardown; await this.dedicated?.close(); this.dedicated = undefined;
      if (input.enabled) this.plugin?.enable();
      this.preparationError = undefined;
      return this.view();
    } finally { this.operation = false; }
  }
  async connect(): Promise<ReturnType<DesktopBrowserHost['view']>> {
    if (this.closed || this.operation || this.connecting) throw new BrowserError('browser_resource_busy');
    if (!this.binding) throw new BrowserError('browser_component_unavailable');
    if (!this.settings().enabled) throw new BrowserError('browser_disabled');
    if (this.dedicated) throw new BrowserError('browser_already_connected');
    this.connecting = true; const generation = ++this.generation;
    try {
      await this.initializePlugin();
      const { AgentBrowserClient } = await import('@zhujun/agentloop-browser');
      await mkdir(join(this.root, 'browser'), { mode: 0o700, recursive: true });
      for (const path of [this.binding.chrome]) if (!isAbsolute(path) || !(await realpath(path))) throw new BrowserError('browser_trusted_paths_required');
      if (generation !== this.generation || !this.settings().enabled || this.closed) throw new BrowserError('browser_resource_revoked');
      this.dedicated = await AgentBrowserClient.launch(this.binding, this.settings().origins);
      if (generation !== this.generation || !this.settings().enabled || this.closed) throw new BrowserError('browser_resource_revoked');
      await this.plugin!.connect({ endpoint: this.dedicated.endpoint, mode: 'dedicated', origins: this.settings().origins });
      this.preparationError = undefined;
      return this.view();
    } catch (error) { await this.plugin?.disconnect(); await this.dedicated?.close(); this.dedicated = undefined; throw error; }
    finally { this.connecting = false; }
  }
  async disconnect(): Promise<void> {
    this.generation++;
    await this.plugin?.disconnect();
    await this.dedicated?.close(); this.dedicated = undefined;
  }
  contribution(runtimeId: string): LocalRuntimeToolContribution {
    const tools = this.plugin?.tools() ?? [], revision = this.plugin?.status().revision ?? 0;
    if (tools.length) this.applied.set(runtimeId, revision);
    return { tools, ...(tools.length && this.dedicated ? { skillPackageRoots: [this.dedicated.skillDirectory] } : {}), capabilitySnapshots: () => {
      const loaded = Boolean(tools.length && this.plugin?.status().connected && revision === this.plugin?.status().revision);
      const declared = this.settings().enabled ? this.plugin?.declaredTools() ?? [] : [];
      return [createRuntimeCapabilitySnapshotFromSources({ scope: 'runtime_configured', capturedAt: Date.now(), sources: [{ label: 'Browser control · Vercel agent-browser', transport: 'local',
        state: loaded ? 'loaded_for_runtime' : this.preparationError ? 'load_failed' : 'configured_for_runtime',
        ...(!loaded ? { unavailableReason: this.preparationError ?? 'browser_disconnected_or_revoked' } : {}),
        operations: (loaded ? tools : declared).map(tool => ({ label: tool.name, description: tool.description, capabilities: tool.capabilities })),
      }] })];
    }, close: async () => { this.applied.delete(runtimeId); } };
  }
  async close(): Promise<void> { this.closed = true; try { await this.disconnect(); } finally { this.db.close(); } }
}
/** Convert only bounded, known codes at the HTTP boundary. */
export function browserHostError(error: unknown): never {
  if (error instanceof Error && 'code' in error && typeof error.code === 'string' && /^browser_[a-z_]+$/.test(error.code)) throw new AppError('CONFLICT', error.code, 409);
  throw new AppError('CONFLICT', 'browser_operation_failed', 409);
}
