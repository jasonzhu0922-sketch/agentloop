import {writeFile,readFile} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import {join,dirname,resolve,relative} from 'node:path';
const root=resolve(process.env.STANDARD_EXECUTION_VERIFICATION_ROOT ?? new URL('.',import.meta.url).pathname);
const repo='/Users/zhujun/coding/agentloop';
const configs={local:join(repo,'packages/agentloop-local-runtime/tsconfig.json'),desktop:join(repo,'apps/agentloop-desktop/tsconfig.json'),multi:join(repo,'apps/agentloop-multi-runtime/tsconfig.json'),data:'/Users/zhujun/coding/data-agent/tsconfig.json'};
const results={};
for(const[name,path]of Object.entries(configs)){
 const config=join(root,`tsconfig-${name}.json`);
 let projection={};
 if(name==='multi'){
  // The attachment fixture deep-imports the installed dist while its public
  // imports use the candidate. Keep a test-only projection on one identity.
  const fixture=join(repo,'apps/agentloop-multi-runtime/tests/attachment-xlsx.test.ts');
  const projected=join(root,'attachment-xlsx-candidate.test.ts');
  const content=(await readFile(fixture,'utf8')).replace(/from "(\.[^"]+)"/g,(_all,spec)=>{
   const target=resolve(dirname(fixture),spec),dist=join(repo,'packages/agentloop/dist/');
   const selected=target.startsWith(dist)?join(root,'candidate-package/dist',target.slice(dist.length)):target;
   const specifier=relative(root,selected);return `from "${specifier.startsWith('.')?specifier:'./'+specifier}"`;
  });
  await writeFile(projected,content);
  projection={include:['src/**/*.ts','tests/**/*.ts','agents/report-agent/src/**/*.ts'].map(p=>join(dirname(path),p)).concat(projected),exclude:[fixture]};
 }
 await writeFile(config,JSON.stringify({extends:path,compilerOptions:{noEmit:true,paths:{'@zhujun/agentloop':[join(root,'candidate-package/dist/index.d.ts')]}},...projection},null,2));
 const output=[];const code=await new Promise((resolve,reject)=>{const child=spawn(join(repo,'node_modules/.bin/tsc'),['-p',config],{cwd:repo});
 child.stdout.on('data',d=>output.push(d));child.stderr.on('data',d=>output.push(d));child.on('error',reject);child.on('exit',resolve);});
 await writeFile(join(root,`${name}-candidate-typecheck.log`),Buffer.concat(output));results[name]={exitCode:code};
}
await writeFile(join(root,'consumer-typechecks.json'),JSON.stringify(results,null,2));console.log(JSON.stringify(results));
