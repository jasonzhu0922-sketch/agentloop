import { registerHooks } from 'node:module';
import { existsSync } from 'node:fs';
const root = new URL('../../packages/agentloop/', import.meta.url).href;
const before = new URL('./before/packages/agentloop/', import.meta.url).href;
registerHooks({ resolve(specifier, context, nextResolve) {
 if (context.parentURL?.startsWith(before)) context = { ...context, parentURL: root + context.parentURL.slice(before.length) };
 const result = nextResolve(specifier, context);
 if (result.url.startsWith(root)) {
  const saved = before + result.url.slice(root.length);
  if (existsSync(new URL(saved))) return { ...result, url: saved };
 }
 return result;
} });
