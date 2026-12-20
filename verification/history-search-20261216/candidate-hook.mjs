import { registerHooks } from 'node:module';
const candidate = new URL('./candidate/package/dist/', import.meta.url).href;
const installed = new URL('../../packages/agentloop/dist/', import.meta.url).href;
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === '@zhujun/agentloop') return nextResolve(candidate + 'index.js', context);
  const found = nextResolve(specifier, context);
  return found.url.startsWith(installed) ? { ...found, url: candidate + found.url.slice(installed.length) } : found;
} });
