import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { BrowserError } from './worker-client.ts';
export interface DedicatedBrowser { readonly endpoint: string; close(): Promise<void> }
/** Host-only entry; the executable and data directory never come from model arguments. */
export async function launchDedicatedBrowser(options: { executable: string; directory: string; headless?: boolean }): Promise<DedicatedBrowser> {
  if (!isAbsolute(options.executable) || !isAbsolute(options.directory)) throw new BrowserError('browser_trusted_paths_required');
  const profile = await mkdtemp(join(options.directory, 'chrome-'));
  const child: ChildProcess = spawn(options.executable, [
    ...(options.headless ? ['--headless=new'] : []), '--remote-debugging-port=0', `--user-data-dir=${profile}`,
    '--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--disable-sync',
    '--window-size=1440,1000', '--mute-audio', '--autoplay-policy=user-gesture-required',
    '--disable-extensions', '--disable-component-update', '--disable-default-apps', 'about:blank',
  ], { stdio: 'ignore', env: { ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot, LOCALAPPDATA: options.directory } : {}), PATH: '' } });
  let failed = false; child.on('error', () => { failed = true; });
  const close = async () => {
    if (child.exitCode === null && child.signalCode === null && !failed) {
      await new Promise<void>(resolve => {
        const timer = setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 2000); timer.unref();
        child.once('exit', () => { clearTimeout(timer); resolve(); }); child.kill('SIGTERM');
      });
    }
    await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  };
  try {
    for (let attempt = 0; attempt < 150; attempt++) {
      if (failed || child.exitCode !== null) throw new BrowserError('browser_launch_failed');
      try {
        const [port, path] = (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).trim().split('\n');
        if (!/^\d{1,5}$/.test(port!) || !/^\/devtools\/browser\/[a-zA-Z0-9-]+$/.test(path!)) throw new BrowserError('browser_endpoint_invalid');
        return { endpoint: `ws://127.0.0.1:${port}${path}`, close };
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new BrowserError('browser_launch_timeout');
  } catch (error) { await close(); throw error; }
}
