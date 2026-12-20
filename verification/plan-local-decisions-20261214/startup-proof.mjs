import { readFileSync, writeFileSync, realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
if(process.argv.some(arg=>arg.endsWith('/src/main.ts')||arg==='src/main.ts')){
 const root='/Users/zhujun/coding/data-agent';const out='/Users/zhujun/coding/agentloop/verification/plan-local-decisions-20261214/live';
 const pkg=JSON.parse(readFileSync(root+'/package.json','utf8'));const dep=pkg.dependencies['@zhujun/agentloop'];
 const installed=realpathSync(root+'/node_modules/@zhujun/agentloop');const digest=p=>createHash('sha256').update(readFileSync(p)).digest('hex');
 const receipt={recordedAt:new Date().toISOString(),pid:process.pid,ppid:process.ppid,argv:process.argv,
  runtimeId:process.env.DATA_AGENT_RUNTIME_ID,firstPassPlanning:process.env.DATA_AGENT_FIRST_PASS_PLANNING??'0',
  dependency:dep,packageSha256:digest(root+'/'+dep.slice('file:'.length)),installedPath:installed,
  version:JSON.parse(readFileSync(installed+'/package.json','utf8')).version,
  runServiceSha256:digest(installed+'/dist/runtime/run-service.js'),runtimeClockSha256:digest(installed+'/dist/runtime/runtime-clock.js'),
  lockfileSha256:digest(root+'/package-lock.json'),applicationSourceHashes:Object.fromEntries(['src/agent.ts','src/planning-guidance.ts','skills/data-analysis/scripts/query_packet.py','src/mcp/semantic-retrieval/service.ts','skills/data-analysis/scripts/entity_binding.py','skills/data-analysis/scripts/query_constraints.py','skills/data-analysis/scripts/semantic_retrieval.py','skills/data-analysis/scripts/selected_dependencies.py','skills/data-analysis/scripts/temporal_encoding.py'].map(path=>[path,digest(root+'/'+path)]))};
 writeFileSync(out+'/startup-loaded-kernel-'+process.pid+'.json',JSON.stringify(receipt,null,2)+'\n',{mode:0o600});
 console.log('[kernel-load-proof] '+JSON.stringify(receipt));
}
