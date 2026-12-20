import { registerHooks } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
const projectRoot=fileURLToPath(new URL('../../',import.meta.url));
const candidate=pathToFileURL(resolve(projectRoot,process.env.AGENTLOOP_VALIDATION_VARIANT==='before'?'verification/prompt-tool-optimization-20261215/before/packages/agentloop/dist':'verification/prompt-tool-optimization-20261215/candidate/package/dist')+'/').href;
const installed=pathToFileURL(resolve(projectRoot,'packages/agentloop/dist')+'/').href;
registerHooks({resolve(specifier,context,nextResolve){
 if(specifier==='@zhujun/agentloop')return nextResolve(candidate+'index.js',context);
 const result=nextResolve(specifier,context);
 return result.url.startsWith(installed)?{...result,url:candidate+result.url.slice(installed.length)}:result;
}});
