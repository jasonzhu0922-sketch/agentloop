import { registerHooks } from 'node:module';
import { existsSync } from 'node:fs';
const root = new URL('../../packages/agentloop/', import.meta.url).href;
const before = new URL('./before/packages/agentloop/', import.meta.url).href;
registerHooks({ resolve(specifier, context, nextResolve) {
  if (context.parentURL?.startsWith(before)) context = { ...context, parentURL: root + context.parentURL.slice(before.length) };
  const found = nextResolve(specifier, context);
  if (found.url.startsWith(root + 'src/')) {
    const baseline = before + found.url.slice(root.length);
    if (existsSync(new URL(baseline))) return { ...found, url: baseline };
  }
  return found;
} });
