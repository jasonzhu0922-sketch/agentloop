import { createRequire } from 'node:module';
import { dirname, join, isAbsolute } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { access, realpath, readFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { BrowserError } from './contracts.ts';
export const AGENT_BROWSER_VERSION = '0.45.1';
const require = createRequire(import.meta.url);
export async function agentBrowserInstallation() {
  const root = dirname(require.resolve('agent-browser/package.json'));
  const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  if (manifest.version !== AGENT_BROWSER_VERSION) throw new BrowserError('browser_component_version_mismatch');
  const native = await import(pathToFileURL(join(root, 'scripts/native.js')).href);
  const target = native.nativeTarget();
  const executable = target && native.findNativeBinary(root, target);
  if (!executable || !isAbsolute(executable)) throw new BrowserError('browser_component_unavailable');
  await access(executable, constants.X_OK);
  return { executable: await realpath(executable), packageRoot: await realpath(root), skillDirectory: await realpath(fileURLToPath(new URL('../skills/agent-browser', import.meta.url))), version: manifest.version as string };
}
export async function defaultDesktopBrowserBinding(environment: Readonly<Record<string, string | undefined>> = process.env): Promise<{ chrome: string; headless?: boolean } | undefined> {
  const candidates = environment.AGENTLOOP_BROWSER_CHROME ? [environment.AGENTLOOP_BROWSER_CHROME] : [
    ...(process.platform === 'darwin' ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Chromium.app/Contents/MacOS/Chromium'] :
      process.platform === 'win32' ? [join(environment.PROGRAMFILES || 'C:\\Program Files', 'Google/Chrome/Application/chrome.exe')] : ['/usr/bin/google-chrome', '/usr/bin/chromium'])].filter((x): x is string => Boolean(x));
  for (const path of candidates) if (isAbsolute(path)) try { await access(path, constants.X_OK); await agentBrowserInstallation(); return { chrome: await realpath(path) }; } catch { /* Optional component remains unavailable. */ }
  return undefined;
}
