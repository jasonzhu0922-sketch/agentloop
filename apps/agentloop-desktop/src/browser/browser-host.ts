import { DatabaseSync } from 'node:sqlite';
import { mkdir, realpath } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AppError, ComputerExecutor, createRuntimeCapabilitySnapshotFromSources } from '@zhujun/agentloop';
import type { LocalRuntimeToolContribution } from '@zhujun/agentloop-local-runtime';
import type { BrowserPlugin, DedicatedBrowser } from '@zhujun/agentloop-browser-use';
class BrowserError extends Error { readonly code: string; constructor(code: string) { super(code); this.code = code; } }
export interface DesktopBrowserBinding { readonly python: string; readonly chrome: string; readonly headless?: boolean }
export class DesktopBrowserHost {
  private readonly db: DatabaseSync;
  private plugin?: BrowserPlugin;
  private generation = 0;
  private dedicated?: DedicatedBrowser;
  private operation = false;
  private connecting = false;
  private closed = false;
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
    let component: typeof import('@zhujun/agentloop-browser-use');
    try { component = await import('@zhujun/agentloop-browser-use'); }
    catch { throw new BrowserError('browser_component_unavailable'); }
    this.plugin = new component.BrowserPlugin(this.owner, () => {
      if (!this.binding) throw new BrowserError('browser_component_unavailable');
      return new component.WorkerClient({ python: this.binding.python, entry: fileURLToPath(component.browserUseWorkerPath), directory: join(this.root, 'browser') });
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
  view() { return { ...this.settings(), ...(this.plugin?.status() ?? { connected: false, revision: 0, visualInput: false, screenshotAvailable: true }), componentAvailable: Boolean(this.binding),
    configuredRevision: this.settings().revision, dedicatedBrowserRunning: Boolean(this.dedicated), appliedRuntimes: [...this.applied].map(([runtimeId, revision]) => ({ runtimeId, effective: Boolean(this.plugin?.status().connected && revision === this.plugin?.status().revision) })),
    supportedMode: 'dedicated', dailyChromeAttachmentVerified: false }; }
  async save(input: Record<string, unknown>): Promise<ReturnType<DesktopBrowserHost['view']>> {
    if (this.closed || ((this.operation || this.connecting) && input.enabled !== false)) throw new BrowserError('browser_resource_busy');
    if (Object.keys(input).some(key => !['enabled', 'origins', 'revision'].includes(key)) || typeof input.enabled !== 'boolean' || !Array.isArray(input.origins) || input.origins.length > 30 || input.origins.some(origin => {
      try { const url = new URL(String(origin)); return typeof origin !== 'string' || !['http:', 'https:'].includes(url.protocol) || url.origin !== origin || Boolean(url.username || url.password); } catch { return true; }
    })) throw new BrowserError('browser_settings_invalid');
    const current = this.settings();
    if (input.revision !== current.revision) throw new BrowserError('browser_settings_stale');
    if (input.enabled && !input.origins.length) throw new BrowserError('browser_origins_required');
    this.operation = true; this.generation++;
    try {
      // Revocation must fence before persistence or asynchronous teardown.
      const teardown = this.plugin?.disable();
      this.db.prepare('UPDATE desktop_browser_settings SET enabled=?,origins_json=?,revision=revision+1 WHERE singleton=1').run(input.enabled ? 1 : 0, JSON.stringify(input.origins));
      await teardown; await this.dedicated?.close(); this.dedicated = undefined;
      if (input.enabled) this.plugin?.enable();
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
      const { launchDedicatedBrowser } = await import('@zhujun/agentloop-browser-use');
      await mkdir(join(this.root, 'browser'), { mode: 0o700, recursive: true });
      for (const path of [this.binding.python, this.binding.chrome]) if (!isAbsolute(path) || !(await realpath(path))) throw new BrowserError('browser_trusted_paths_required');
      if (generation !== this.generation || !this.settings().enabled || this.closed) throw new BrowserError('browser_resource_revoked');
      this.dedicated = await launchDedicatedBrowser({ executable: this.binding.chrome, directory: join(this.root, 'browser'), headless: this.binding.headless });
      if (generation !== this.generation || !this.settings().enabled || this.closed) throw new BrowserError('browser_resource_revoked');
      await this.plugin!.connect({ endpoint: this.dedicated.endpoint, mode: 'dedicated', origins: this.settings().origins });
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
    return { tools, capabilitySnapshots: () => [createRuntimeCapabilitySnapshotFromSources({ scope: 'runtime_configured', capturedAt: Date.now(), sources: [{ label: 'Browser control', transport: 'local',
      state: this.plugin?.status().connected && revision === this.plugin?.status().revision ? 'loaded_for_runtime' : 'configured_for_runtime',
      ...(!this.plugin?.status().connected || revision !== this.plugin?.status().revision ? { unavailableReason: 'browser_disconnected_or_revoked' } : {}),
      operations: tools.filter(tool => this.plugin?.status().connected && revision === this.plugin?.status().revision).map(tool => ({ label: tool.name, description: tool.description, capabilities: tool.capabilities })),
    }] })], close: async () => { this.applied.delete(runtimeId); } };
  }
  async close(): Promise<void> { this.closed = true; try { await this.disconnect(); } finally { this.db.close(); } }
}
/** Convert only bounded, known codes at the HTTP boundary. */
export function browserHostError(error: unknown): never {
  if (error instanceof Error && 'code' in error && typeof error.code === 'string' && /^browser_[a-z_]+$/.test(error.code)) throw new AppError('CONFLICT', error.code, 409);
  throw new AppError('CONFLICT', 'browser_operation_failed', 409);
}
