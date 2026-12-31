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
  private closed = false;
  private preparationError?: string;
  private readonly applied = new Map<string, symbol>();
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
  /** Only an enabled, signed-in account may recover its dedicated browser. */
  private paused = false;
  private signedOut = false;
  private pending?: Promise<void>;
  private timer?: ReturnType<typeof setTimeout>;
  private retryMs = 1000;

  private cancelTimer(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }
  private schedule(delay: number): void {
    this.cancelTimer();
    if (this.closed || this.paused || this.signedOut || !this.binding) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      // Local transport state only. Never send a page command as a health check.
      if (this.dedicated?.alive && this.plugin?.status().connected) this.schedule(2000);
      else void this.prepare();
    }, delay);
    this.timer.unref();
  }
  async resumeAccount(): Promise<void> {
    if (!this.signedOut) return;
    this.signedOut = false;
    await this.prepare();
  }
  async prepare(): Promise<void> {
    if (this.closed || this.operation || this.paused || this.signedOut || !this.settings().enabled) return;
    if (this.plugin?.status().connected || (this.preparationError && (this.timer || !this.binding))) return;
    try { await this.ensureConnected(); } catch { /* view and capability snapshot expose the bounded failure. */ }
  }
  private ensureConnected(): Promise<void> {
    if (this.pending) return this.pending;
    this.cancelTimer();
    const generation = ++this.generation;
    this.pending = this.launch(generation).then(() => {
      if (generation !== this.generation) return;
      this.preparationError = undefined;
      this.retryMs = 1000;
      this.schedule(2000);
    }, error => {
      if (generation === this.generation) {
        this.preparationError = error instanceof Error && 'code' in error && typeof error.code === 'string' && /^browser_[a-z_]+$/.test(error.code)
          ? error.code : 'browser_preparation_failed';
        this.schedule(this.retryMs);
        this.retryMs = Math.min(60000, this.retryMs * 2);
      }
      throw error;
    }).finally(() => { this.pending = undefined; });
    return this.pending;
  }
  private async launch(generation: number): Promise<void> {
    const check = () => {
      if (generation !== this.generation || this.closed || this.paused || this.signedOut || !this.settings().enabled)
        throw new BrowserError('browser_resource_revoked');
    };
    await this.initializePlugin();
    check();
    if (!this.binding) throw new BrowserError('browser_component_unavailable');
    if (this.dedicated) await this.release();
    check();
    const { AgentBrowserClient } = await import('@zhujun/agentloop-browser');
    await mkdir(join(this.root, 'browser'), { mode: 0o700, recursive: true });
    if (!isAbsolute(this.binding.chrome) || !(await realpath(this.binding.chrome))) throw new BrowserError('browser_trusted_paths_required');
    check();
    const { origins } = this.settings();
    const client = await AgentBrowserClient.launch(this.binding, origins);
    try {
      check();
      this.dedicated = client;
      await this.plugin!.connect({ endpoint: client.endpoint, mode: 'dedicated', origins });
      check();
      if (!client.alive) throw new BrowserError('browser_worker_disconnected');
    } catch (error) {
      if (this.dedicated === client) await this.release();
      else await client.close();
      throw error;
    }
  }
  private async release(disable = false): Promise<void> {
    const client = this.dedicated;
    this.dedicated = undefined;
    try { await (disable ? this.plugin?.disable() : this.plugin?.disconnect()); }
    finally { await client?.close(); }
  }
  private async revoke(disable = false): Promise<void> {
    this.generation++;
    this.cancelTimer();
    this.retryMs = 1000;
    this.preparationError = undefined;
    const pending = this.pending;
    try { await this.release(disable); }
    finally { await pending?.catch(() => {}); }
  }
  view() {
    const settings = this.settings();
    const status = this.plugin?.status() ?? { connected: false, revision: 0, visualInput: false, screenshotAvailable: true };
    return { ...status, ...settings, revision: status.revision, componentAvailable: Boolean(this.binding),
      configuredRevision: settings.revision, dedicatedBrowserRunning: Boolean(this.dedicated?.alive),
      paused: this.paused, connecting: Boolean(this.pending),
      appliedRuntimes: [...this.applied.keys()].map(runtimeId => ({ runtimeId, effective: status.connected })),
      ...(this.preparationError ? { preparationError: this.preparationError } : {}), provider: 'agent-browser', supportedMode: 'dedicated', dailyChromeAttachmentVerified: false };
  }
  async save(input: Record<string, unknown>): Promise<ReturnType<DesktopBrowserHost['view']>> {
    if (this.closed || this.operation || this.signedOut) throw new BrowserError('browser_resource_busy');
    if (Object.keys(input).some(key => !['enabled', 'origins', 'revision'].includes(key)) || typeof input.enabled !== 'boolean' || !Array.isArray(input.origins) || input.origins.length > 30 || input.origins.some(origin => {
      try { const url = new URL(String(origin)); return typeof origin !== 'string' || !['http:', 'https:'].includes(url.protocol) || url.origin !== origin || Boolean(url.username || url.password); } catch { return true; }
    })) throw new BrowserError('browser_settings_invalid');
    const current = this.settings();
    if (input.revision !== current.revision) throw new BrowserError('browser_settings_stale');
    this.operation = true;
    try {
      const teardown = this.revoke(true);
      this.db.prepare('UPDATE desktop_browser_settings SET enabled=?,origins_json=?,revision=revision+1 WHERE singleton=1').run(input.enabled ? 1 : 0, JSON.stringify(input.origins));
      await teardown;
      if (input.enabled) this.plugin?.enable();
      if (!current.enabled || !input.enabled) this.paused = false;
    } finally { this.operation = false; }
    if (input.enabled) await this.prepare();
    return this.view();
  }
  async connect(): Promise<ReturnType<DesktopBrowserHost['view']>> {
    if (this.closed || this.operation || this.signedOut) throw new BrowserError('browser_resource_busy');
    if (!this.settings().enabled) throw new BrowserError('browser_disabled');
    this.paused = false;
    if (!this.plugin?.status().connected) await this.ensureConnected();
    return this.view();
  }
  async disconnect(): Promise<void> {
    this.paused = true;
    await this.revoke();
  }
  async signOut(): Promise<void> {
    this.signedOut = true;
    await this.revoke();
  }
  contribution(runtimeId: string, results?: Pick<import('@zhujun/agentloop').RuntimeResultRepository,'readAuthorized'>): LocalRuntimeToolContribution {
    const host = this;
    const token = Symbol(runtimeId);
    this.applied.set(runtimeId, token);
    const active = () => this.applied.get(runtimeId) === token;
    return {
      prepare: async () => { if (active()) await this.prepare(); },
      get tools() { return active() ? host.plugin?.tools(results) ?? [] : []; },
      get skillPackageRoots() { return active() && host.dedicated?.alive && host.plugin?.status().connected ? [host.dedicated.skillDirectory] : []; },
      capabilitySnapshots: () => {
        const tools = active() ? this.plugin?.tools(results) ?? [] : [];
        const declared = this.settings().enabled ? this.plugin?.declaredTools(results) ?? [] : [];
        return [createRuntimeCapabilitySnapshotFromSources({ scope: 'runtime_configured', capturedAt: Date.now(), sources: [{ label: 'Browser control · Vercel agent-browser', transport: 'local',
          state: tools.length ? 'loaded_for_runtime' : this.preparationError ? 'load_failed' : 'configured_for_runtime',
          ...(!tools.length ? { unavailableReason: this.preparationError ?? 'browser_disconnected_or_revoked' } : {}),
          operations: (tools.length ? tools : declared).map(tool => ({ label: tool.name, description: tool.description, capabilities: tool.capabilities })),
        }] })];
      },
      close: async () => { if (active()) this.applied.delete(runtimeId); },
    };
  }
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try { await this.revoke(); } finally { this.db.close(); }
  }
}
/** Convert only bounded, known codes at the HTTP boundary. */
export function browserHostError(error: unknown): never {
  if (error instanceof Error && 'code' in error && typeof error.code === 'string' && /^browser_[a-z_]+$/.test(error.code)) throw new AppError('CONFLICT', error.code, 409);
  throw new AppError('CONFLICT', 'browser_operation_failed', 409);
}
