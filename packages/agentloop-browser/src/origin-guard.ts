import { BrowserError } from './contracts.ts';
export function permittedDocument(value:string, origins:readonly string[]):boolean {
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && (!origins.length || origins.includes(url.origin));
  } catch { return false; }
}
/** Execution policy only: exact-origin Document navigation, never business automation. */
export class OriginGuard {
  private sequence = 0;
  private readonly pending = new Map<number, { resolve(value: any): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }>();
  private readonly targets = new Map<string, string>();
  private readonly sessions = new Set<string>();
  private readonly jobs = new Set<Promise<void>>();
  private closed = false;
  private ws?: WebSocket;
  private readonly origins: readonly string[];
  private readonly fatal: () => void;
  constructor(origins: readonly string[], fatal: () => void) { this.origins=origins;this.fatal=fatal; }
  permitted(value: string): boolean {
    if (value === 'about:blank' || value === '') return true;
    return permittedDocument(value, this.origins);
  }
  get alive() { return !this.closed && this.ws?.readyState === WebSocket.OPEN; }
  async connect(endpoint: string): Promise<Record<string, unknown>> {
    this.ws = new WebSocket(endpoint);
    this.ws.addEventListener('message', event => {
      let frame: any;
      try { frame = JSON.parse(String(event.data)); } catch { this.fail(); return; }
      if (frame.id) {
        const pending = this.pending.get(frame.id); if (!pending) return;
        this.pending.delete(frame.id); clearTimeout(pending.timer);
        if (frame.error) pending.reject(new BrowserError('browser_navigation_guard_failed', 'unknown'));
        else pending.resolve(frame.result ?? {});
        return;
      }
      if (frame.method === 'Target.detachedFromTarget') { this.sessions.delete(frame.params.sessionId); return; }
      if (frame.method === 'Target.attachedToTarget') {
        const { sessionId, targetInfo } = frame.params;
        this.sessions.add(sessionId); this.targets.set(targetInfo.targetId, sessionId);
        const job = this.protect(sessionId).catch(() => { if (this.sessions.has(sessionId) && !this.closed) this.fail(); });
        this.jobs.add(job); void job.finally(() => this.jobs.delete(job));
      }
      if (frame.method === 'Fetch.requestPaused') {
        const params = this.permitted(frame.params.request.url)
          ? { requestId: frame.params.requestId }
          : { requestId: frame.params.requestId, errorReason: 'BlockedByClient' };
        void this.send(this.permitted(frame.params.request.url) ? 'Fetch.continueRequest' : 'Fetch.failRequest', params, frame.sessionId)
          .catch(() => { if (this.sessions.has(frame.sessionId) && !this.closed) this.fail(); });
      }
    });
    this.ws.addEventListener('close', () => this.fail()); this.ws.addEventListener('error', () => this.fail());
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new BrowserError('browser_connection_timeout')), 10000); timer.unref();
      this.ws!.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      this.ws!.addEventListener('error', () => { clearTimeout(timer); reject(new BrowserError('browser_connection_failed')); }, { once: true });
    });
    await this.send('Target.setDiscoverTargets', { discover: true });
    await this.autoAttach();
    const { targetInfos } = await this.send('Target.getTargets');
    for (const target of targetInfos) if (target.type === 'page' && !this.targets.has(target.targetId)) {
      await this.send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
    }
    while (this.jobs.size) await Promise.all([...this.jobs]);
    if (!this.alive) throw new BrowserError('browser_navigation_guard_failed');
    return await this.send('Browser.getVersion');
  }
  private autoAttach(sessionId?: string) {
    return this.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true,
      filter: [{ type: 'page', exclude: false }, { type: 'iframe', exclude: false }, { exclude: true }] }, sessionId);
  }
  private async protect(sessionId: string) {
    await this.send('Fetch.enable', { patterns: [{ urlPattern: '*', resourceType: 'Document', requestStage: 'Request' }] }, sessionId);
    await this.autoAttach(sessionId);
    await this.send('Runtime.runIfWaitingForDebugger', {}, sessionId);
  }
  private send(method: string, params: object = {}, sessionId?: string): Promise<any> {
    if (!this.alive) return Promise.reject(new BrowserError('browser_navigation_guard_failed'));
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new BrowserError('browser_navigation_guard_timeout', 'unknown')); }, 10000); timer.unref();
      this.pending.set(id, { resolve, reject, timer });
      this.ws!.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }
  private fail() {
    if (this.closed) return;
    this.closed = true;
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(new BrowserError('browser_navigation_guard_failed', 'unknown')); }
    this.pending.clear(); this.ws?.close(); this.fatal();
  }
  close() { this.closed = true; for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(new BrowserError('browser_cancelled')); } this.pending.clear(); this.ws?.close(); }
}
