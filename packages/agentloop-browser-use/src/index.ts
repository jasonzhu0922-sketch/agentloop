export { BrowserPlugin, validateBrowserResource } from './plugin.ts';
export type { BrowserResource, BrowserArtifactWriter } from './plugin.ts';
export { WorkerClient, BrowserError } from './worker-client.ts';
export type { BrowserTransport } from './worker-client.ts';
export { launchDedicatedBrowser } from './dedicated-browser.ts';
export type { DedicatedBrowser } from './dedicated-browser.ts';
export const browserUseWorkerPath = new URL('../python/worker.py', import.meta.url);
