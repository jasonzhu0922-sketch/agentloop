import { registerHooks } from 'node:module';
const root = new URL('../../', import.meta.url).href;
const base = new URL('./before/packages/agentloop/src/', import.meta.url).href;
registerHooks({resolve(s,c,next){const r=next(s,c);return r.url.startsWith(root+'packages/agentloop/src/')?{url:r.url.replace(root+'packages/agentloop/src/',base),shortCircuit:true}:r;}});
