import { registerHooks } from 'node:module';
const root = new URL('../../', import.meta.url).href, dist = new URL('./candidate-expression-only/package/dist/', import.meta.url).href;
registerHooks({resolve(s,c,next){if(s==='@zhujun/agentloop')return {url:dist+'index.js',shortCircuit:true};const r=next(s,c);return r.url.startsWith(root+'packages/agentloop/src/')?{url:r.url.replace(root+'packages/agentloop/src/',dist).replace(/\.ts$/,'.js'),shortCircuit:true}:r;}});
