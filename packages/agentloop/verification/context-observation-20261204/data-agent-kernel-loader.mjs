import {registerHooks} from 'node:module';
const installed='file:///Users/zhujun/coding/data-agent/node_modules/@zhujun/agentloop/dist/';
const updated='file:///Users/zhujun/coding/agentloop/packages/agentloop/dist/';
registerHooks({resolve(specifier,context,nextResolve){
 if(specifier==='@zhujun/agentloop')return {url:updated+'index.js',shortCircuit:true};
 const result=nextResolve(specifier,context);
 return result.url.startsWith(installed)?{...result,url:updated+result.url.slice(installed.length)}:result;
}});
