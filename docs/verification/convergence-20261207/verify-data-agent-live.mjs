import fs from 'node:fs';
import {cp,mkdtemp,mkdir,writeFile,readFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {randomUUID} from 'node:crypto';
import {createDataAgent} from '/Users/zhujun/coding/data-agent/src/agent.ts';
import {SqliteConnection,LlmProviderRegistry} from '../../../packages/agentloop/dist/index.js';
process.loadEnvFile('/Users/zhujun/coding/data-agent/.env');
const root=await mkdtemp('/private/tmp/convergence-data-live-');
fs.writeFileSync('/private/tmp/convergence-data-live-directory.txt',root);
  const skillRoot = join(root, 'data-analysis');
  await mkdir(skillRoot);
  await cp(resolve('/Users/zhujun/coding/data-agent/skills/data-analysis/scripts'), join(skillRoot, 'scripts'), {
    recursive: true, filter: path => path.split('/').at(-1) !== '__pycache__',
  });
  const description = 'Fixture bounded query evidence';
  await writeFile(join(skillRoot, 'SKILL.md'), `---\nname: data-analysis\ndescription: ${description}\n---\nRead the fixture through the declared query action. Consume dependency evidence for delivery.\n`);
  await writeFile(join(skillRoot, 'agentloop.skill.json'), JSON.stringify({ schema: 'agentloop.skillDeclaration/v1',
    identity: { name: 'data-analysis', description }, activation: { semanticTags: ['data-query'], intentExamples: ['分析样本'] },
    workflow: { roles: ['primary_builder','source_provider'], sourceKinds: ['database'], artifactKinds: ['none'], qaKinds: [], requiredSkills: [] },
    execution: { manifest: 'agentloop.executors.json' }, compatibility: { executionProfiles: ['local_script'], producesEvidenceKinds: ['source_summary'] } }));
  await writeFile(join(skillRoot, 'agentloop.executors.json'), JSON.stringify({ schema: 'agentloop.skillExecutors/v2', executors: [{
    id: 'probe', description: 'Read recorded evidence', command: 'python3', script: 'scripts/data_client.py', actions: [{ id: 'query', description: 'Read fixture evidence',
      effect: 'write', replayPolicy: 'never', timeoutMs: 5000,
      inputs: [{ name: 'scenario-id', description: 'Trusted scope', required: true, serialization: 'text', schema: { type: 'string' } },
        { name: 'output', description: 'Evidence file', required: true, serialization: 'text', schema: { type: 'string' } }],
      args: ['--scenario-id','{{scenario-id}}','--output','{{output}}'], result: 'Bounded evidence', producesEvidenceKinds: ['source_summary'],
    }] }] }));
  await writeFile(join(skillRoot, 'scripts/data_client.py'), [
    'import json,sys', 'from pathlib import Path', 'def main():',
    " value={'marker':'topology-fixture-42','dataset':{'rows':[{'value':42}],'complete':True,'row_count':1}}",
    " p=Path(sys.argv[sys.argv.index('--output')+1]);p.parent.mkdir(parents=True,exist_ok=True);p.write_text(json.dumps(value))",
    " with (p.parent/'acquisitions.log').open('a') as stream: stream.write('query\\n')",
    " print(json.dumps({**value,'path':str(p),'evidenceReceipt':{'schema':'agentloop.toolEvidenceReceipt/v1','evidenceKinds':{'satisfied':['source_summary'],'caveated':[],'failed':[]}}}))",
    ' return 0', '',
  ].join('\n'));

const config=JSON.parse(await readFile('apps/agentloop-multi-runtime/config/llm-providers.json','utf8'));
process.loadEnvFile('apps/agentloop-multi-runtime/.env');
for(const p of Object.values(config.providers)){p.maxAttempts=1;p.timeoutMs=60000;}
const registry=LlmProviderRegistry.fromConfigObject(config);
const agent=await createDataAgent({connection:new SqliteConnection(join(root,'state.sqlite')),fileDirectory:join(root,'files'),skillRoot,
 python:process.env.DATA_AGENT_PYTHON,assessmentMode:'auto_approve',stepMaxTurns:12,promptLayout:'history-prefix-v1',
 modelFactory:()=>registry.create('deepseek-v4-flash'),modelKeys:['fixture-live'],defaultModelKey:'fixture-live'});
try{
 const user=agent.forUser('analysis-fixture');const start=Date.now();
 const run=await user.start({requestId:randomUUID(),conversationId:randomUUID(),input:'这是合成软件测试。用已配置的 data-analysis 具名 query 动作读取样本，回答样本值。数据源是测试夹具，不需要其他场景或业务定义。',modelKey:'fixture-live'});
 await agent.runs.whenRunIdle(run.id);const record=await agent.runs.get(user.ownerForScenario(),run.id);const events=await agent.runs.events(user.ownerForScenario(),run.id);
 await writeFile(join(root,'events.json'),JSON.stringify(events));const calls=events.filter(e=>e.type==='model.request.completed');
 const acquisitions=fs.existsSync(join(root,'files/workspace/conversations',run.conversationId,'query/acquisitions.log'))?fs.readFileSync(join(root,'files/workspace/conversations',run.conversationId,'query/acquisitions.log'),'utf8'):undefined;
 const summary={runId:run.id,status:record.status,output:record.output,elapsedMs:Date.now()-start,modelRequests:calls.length,inputTokens:calls.reduce((n,e)=>n+(e.data.usage?.inputTokens??0),0),
 loads:events.filter(e=>e.type==='tool.completed'&&e.data.toolName==='load_skill').length,repairs:events.filter(e=>e.type==='run.repairing').length,
 toolCalls:events.filter(e=>e.type==='tool.completed').map(e=>({toolName:e.data.toolName,invokedToolName:e.data.invokedToolName,isError:e.data.isError})),
 failures:events.filter(e=>['run.failed','tool.failed','tool.rejected'].includes(e.type)).map(e=>({type:e.type,error:e.data.error??e.data.message})),acquisitions,
 boundary:'Real DataAgent and provider; synthetic package query writes only marker/value fixture. No production source or semantic database queried. Application auto approval is not independent business assessment.'};
 await writeFile(join(root,'summary.json'),JSON.stringify(summary,null,2));console.log(JSON.stringify({root,...summary}));
}finally{await agent.close();}
