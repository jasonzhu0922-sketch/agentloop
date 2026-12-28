import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { isAbsolute } from 'node:path';
export class BrowserError extends Error {
  readonly code: string;
  readonly actionOutcome: 'not_started' | 'unknown';
  constructor(code: string, actionOutcome: 'not_started' | 'unknown' = 'not_started') { super(code); this.code = code; this.actionOutcome = actionOutcome; }
}
export interface BrowserTransport {
  request(operation: string, parameters: Record<string, unknown>, signal?: AbortSignal, execution?: { actionId: string; attempt: number; fence: number }): Promise<Record<string, unknown>>;
  readonly alive?: boolean;
  close(): Promise<void>;
}
export class WorkerClient implements BrowserTransport {
  private readonly child: ChildProcessWithoutNullStreams;
  private pending?: { id: string; resolve(value: Record<string, unknown>): void; reject(reason: unknown): void };
  private buffer = Buffer.alloc(0);
  private closed = false;
  constructor(options: { python: string; entry: string; directory: string }) {
    if (![options.python, options.entry, options.directory].every(isAbsolute)) throw new BrowserError('browser_trusted_paths_required');
    this.child = spawn(options.python, ['-I', '-B', options.entry], { cwd: options.directory, env: {
      ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {}),
      PATH: '', PYTHON_DOTENV_DISABLED: '1', ANONYMIZED_TELEMETRY: 'false', BROWSER_USE_CLOUD_SYNC: 'false',
      BROWSER_USE_SETUP_LOGGING: 'false', BH_TELEMETRY: '0', XDG_CONFIG_HOME: options.directory,
      BROWSER_USE_CONFIG_DIR: options.directory, PYTHONDONTWRITEBYTECODE: '1',
    }, stdio: ['pipe', 'pipe', 'pipe'] });
    // Arbitrary third-party diagnostics never reach Run logs or the renderer.
    this.child.stderr.resume();
    this.child.on('error', () => this.fail());
    this.child.on('exit', () => this.fail());
    this.child.stdin.on('error', () => this.fail());
    this.child.stdout.on('data', (chunk: Buffer) => {
      if (this.buffer.length + chunk.length > 16 * 1024 * 1024) { this.fail(); return; }
      this.buffer = Buffer.concat([this.buffer, chunk]);
      let newline: number;
      while ((newline = this.buffer.indexOf(10)) >= 0) {
        const line = this.buffer.subarray(0, newline); this.buffer = this.buffer.subarray(newline + 1);
        try {
          const frame = JSON.parse(line.toString('utf8'));
          const pending = this.pending;
          if (!pending || frame.version !== 1 || frame.id !== pending.id || typeof frame.ok !== 'boolean') throw new Error();
          this.pending = undefined;
          if (frame.ok && frame.result && typeof frame.result === 'object') pending.resolve(frame.result);
          else pending.reject(new BrowserError(/^browser_[a-z_]+$/.test(frame.error?.code) ? frame.error.code : 'browser_worker_operation_failed', 'unknown'));
        } catch { this.fail(); }
      }
    });
  }
  private fail() {
    this.closed = true; this.child.kill();
    this.pending?.reject(new BrowserError('browser_worker_disconnected', 'unknown')); this.pending = undefined;
  }
  async request(operation: string, parameters: Record<string, unknown>, signal?: AbortSignal, execution?: { actionId: string; attempt: number; fence: number }): Promise<Record<string, unknown>> {
    if (signal?.aborted) throw new BrowserError('browser_cancelled');
    if (this.closed) throw new BrowserError('browser_worker_disconnected');
    if (this.pending) throw new BrowserError('browser_resource_busy');
    const id = execution ? `${execution.actionId}:${execution.attempt}:${execution.fence}` : `ipc-${++this.sequence}`;
    const frame = JSON.stringify({ version: 1, id, operation, parameters }) + '\n';
    if (Buffer.byteLength(frame) > 1024 * 1024) throw new BrowserError('browser_request_too_large');
    return new Promise((resolve, reject) => {
      const cancel = () => this.fail();
      const timer = setTimeout(cancel, 35_000); timer.unref();
      const finish = () => { clearTimeout(timer); signal?.removeEventListener('abort', cancel); };
      this.pending = { id, resolve: value => { finish(); resolve(value); }, reject: error => { finish(); reject(error); } };
      signal?.addEventListener('abort', cancel, { once: true });
      this.child.stdin.write(frame, error => { if (error) this.fail(); });
    });
  }
  get alive() { return !this.closed; }
  private sequence = 0;
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.pending?.reject(new BrowserError('browser_cancelled', 'unknown')); this.pending = undefined;
    this.child.stdin.end();
    await new Promise<void>(resolve => {
      const timer = setTimeout(() => { this.child.kill('SIGKILL'); resolve(); }, 1500); timer.unref();
      this.child.once('exit', () => { clearTimeout(timer); resolve(); });
    });
  }
}
