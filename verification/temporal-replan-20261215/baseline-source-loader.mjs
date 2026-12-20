import { registerHooks } from 'node:module';
const root = new URL('../../', import.meta.url).href;
registerHooks({ resolve(s, c, next) { const r = next(s,c); return r.url.startsWith(root+'packages/agentloop/src/')
  ? { url: r.url.replace(root+'packages/agentloop/src/',new URL('./build-before/src/',import.meta.url).href),shortCircuit:true } : r; } });
