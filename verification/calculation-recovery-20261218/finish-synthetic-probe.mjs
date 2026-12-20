import {readFile,writeFile} from 'node:fs/promises';
import {AppDatabase,RunService,SkillService} from './business-candidate/dist/index.js';
const directory=new URL('./live-synthetic-business/',import.meta.url),database=new AppDatabase(new URL('runtime.sqlite',directory).pathname);
const runs=new RunService({database,skills:new SkillService(database),workspaceRoot:directory.pathname,tools:[]});
const id='8a592fec-def5-4625-80e0-aa6ec670e995',events=await runs.events('synthetic-business',id);
const report={runId:id,verification:'not_passed',stoppedAt:'conversation resolution; waiting for user clarification before execution',
 resolverRejections:events.filter(event=>event.type==='conversation.turn.resolution_rejected').map(event=>({seq:event.seq,feedback:event.data.feedback})),
 waitingQuestion:events.findLast(event=>event.type==='run.waiting_user')?.data,
 toolCalls:events.filter(event=>event.type==='tool.planned').map(event=>event.data.toolName),
 assessmentCalls:events.filter(event=>event.type==='model.request.completed'&&event.data.phase==='assessment').length,
 cleanup:'Cancel isolated synthetic probe after recording the blocked state; original historical Runs untouched.'};
await writeFile(new URL('entry-results.json',directory),JSON.stringify(report,null,2));
await runs.cancel('synthetic-business',id);await database.close();
