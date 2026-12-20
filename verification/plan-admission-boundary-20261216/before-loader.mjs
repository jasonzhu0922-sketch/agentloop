import {registerHooks} from 'node:module';
import {readFileSync} from 'node:fs';
const original = new URL('./before/step-execution-binding.ts', import.meta.url);
const target = new URL('../../packages/agentloop/src/planning/step-execution-binding.ts', import.meta.url).href;
registerHooks({load(url, context, next) { const loaded = next(url, context); return url === target ? {...loaded, source:readFileSync(original,'utf8')} : loaded; }});
