import {registerHooks} from 'node:module';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {existsSync} from 'node:fs';
const source='/Users/zhujun/coding/agentloop/packages/agentloop/src/';
const baseline=fileURLToPath(new URL('./baseline-source/', import.meta.url));
registerHooks({resolve(specifier,context,next){
 if(context.parentURL&&(specifier.startsWith('.')||specifier.startsWith('file:'))){
  let path=fileURLToPath(new URL(specifier,context.parentURL));
  if(path.startsWith(baseline))path=source+path.slice(baseline.length);
  if(path.startsWith(source)){
   const saved=baseline+path.slice(source.length);
   return {url:pathToFileURL(existsSync(saved)?saved:path).href,shortCircuit:true};
  }
 }
 if(context.parentURL?.startsWith(pathToFileURL(baseline).href)) {
   const parentURL=pathToFileURL(source+fileURLToPath(context.parentURL).slice(baseline.length)).href;
   return next(specifier,{...context,parentURL});
 }
 return next(specifier,context);
}});
