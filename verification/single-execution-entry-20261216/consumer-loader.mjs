import { registerHooks } from 'node:module';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const kernel='/Users/zhujun/coding/agentloop/packages/agentloop/src/';
registerHooks({resolve(s,c,next){
 if(s==='@zhujun/agentloop-local-runtime')return {url:pathToFileURL('/Users/zhujun/coding/agentloop/verification/single-execution-entry-20261216/candidate-local/index.js').href,shortCircuit:true};
 if(s==='@zhujun/agentloop')return {url:pathToFileURL(kernel+'index.ts').href,shortCircuit:true};
 const target=s.startsWith('.')&&c.parentURL?.startsWith('file:')?resolve(fileURLToPath(new URL('.',c.parentURL)),s):s;
 const match=target.match(/(?:packages\/agentloop|node_modules\/@zhujun\/agentloop)\/dist\/(.+)\.js$/);
 if(match&&existsSync(kernel+match[1]+'.ts'))return {url:pathToFileURL(kernel+match[1]+'.ts').href,shortCircuit:true};
 return next(s,c);
}});
