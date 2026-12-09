import { registerHooks } from 'node:module';
registerHooks({ resolve(specifier, context, nextResolve) {
 if (specifier === '@zhujun/agentloop') return { url: 'file:///Users/zhujun/coding/agentloop/packages/agentloop/dist/index.js', shortCircuit: true };
 const resolved=nextResolve(specifier,context);
 const marker='/node_modules/@zhujun/agentloop/dist/';
 const index=resolved.url.indexOf(marker);
 if(index>=0 && /\/(data-agent|report-agent|hr-agent)\//.test(resolved.url))return {url:'file:///Users/zhujun/coding/agentloop/packages/agentloop/dist/'+resolved.url.slice(index+marker.length),shortCircuit:true};
 return resolved;
} });
