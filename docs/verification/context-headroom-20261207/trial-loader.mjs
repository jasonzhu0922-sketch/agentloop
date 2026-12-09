import { pathToFileURL } from 'node:url';
const root='/Users/zhujun/coding/agentloop/packages/agentloop/dist/index.js';
export async function resolve(specifier, context, nextResolve) {
 if(specifier==='@zhujun/agentloop')return {url:pathToFileURL('/private/tmp/agentloop-headroom-entry.mjs').href,shortCircuit:true};
 return nextResolve(specifier,context);
}
