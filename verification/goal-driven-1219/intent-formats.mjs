import {readFileSync,mkdirSync,writeFileSync} from 'node:fs';
import {parseEnv} from 'node:util';
import {join} from 'node:path';
const [build,label]=process.argv.slice(2);
const {AppError,RunService,AppDatabase,SkillService,LlmProviderRegistry}=await import('./'+build+'/index.js');
const dir='apps/agentloop-multi-runtime/';
const registry=LlmProviderRegistry.fromConfigObject(JSON.parse(readFileSync(dir+'config/llm-providers.json')),parseEnv(readFileSync(dir+'.env','utf8')));
const key='deepseek-v4-flash',root=join(import.meta.dirname,label);
mkdirSync(root);
const cases=process.argv[4]==='controls'?[
 ['literal','请把我给出的以下三个编号作为唯一一列数据，表头为编号，原样保存为一个 Excel 工作簿：A1，A2，A3。'],
 ['pair','请将以下内容原样各保存为独立文件。PDF 内容为「活动通知：读书会周五十点开始」。DOCX 内容为「报名表：姓名、电话」。'],
 ['missing-list','请将我给出的编号 甲、乙、丙 逐行原样写入一个 XLSX 文件，单列，表头为编号。'],
 ['wrong-count','请把文字“读书会活动”原样保存成一份 PDF，不需要其他内容。'],
]:[
 ['chat','请解释一下什么叫中位数。'],
 ['query','以下三个数字 18、13、27 中，最小的是多少？只需要回复数字。'],
 ['xlsx','将以下编号全部导出到一个 Excel 工作簿：A1，A2，A3。'],
 ['docx','帮我写一份有关环境保护的短文，生成一个 DOCX 文件。'],
 ['pdf','请制作一份 PDF 文件，内容为今天下午三点开会。'],
 ['html','请把今天的午餐菜单做成一个可下载的 HTML 页面。菜单包括清汤、米饭。'],
 ['multiple','请分别交付两个独立文件，一份 PDF 活动通知和一份 DOCX 报名表。活动周五十点开始。'],
 ['convert','请把上传的材料转换成一个 PDF 文件。','activity.md','# 读书会\n周五上午十点开始。'],
 ['modify','请修改我上传的 HTML 页面，把原来的标题改为读书会，交付修改后的 HTML 文件。','activity.html','<!doctype html><title>活动</title><h1>活动</h1>'],
];
const results=[];
for(const [name,goal,file,body] of cases){
 const path=join(root,name);mkdirSync(path);
 const db=new AppDatabase(join(path,'probe.db'));
 // A first-decision probe only. Stop at planning and never grant writes.
 const provider=registry.create(key);
 let injected=false;
 const adapter={limits:provider.limits,complete:async(view,signal)=>{
  const response=await provider.complete(view,signal);
  const args=response.toolCalls[0]?.arguments;
  if(!injected && response.toolCalls[0]?.name==='resolve_conversation_turn' && args?.taskIntent?.deliverables?.length){
    if(name==='missing-list'){delete args.taskIntent.deliverables;injected=true}
    if(name==='wrong-count'){args.taskIntent.deliverables[0].expectedArtifactCount="one";injected=true}
  }
  return response;
 }};
 const runs=new RunService({database:db,skills:new SkillService(db),workspaceRoot:path,modelFactory:()=>adapter,
 defaultModelKey:key,tools:[],promptLayout:'history-prefix-v1',plannerFactory:()=>({plan:async()=>{throw new AppError('PLANNING_ERROR','probe ends at planner',422,{initialPlanningTechnicalFailure:true})}})});
 try{
  const source=file?await runs.uploadSource('fixture',{originalName:file,content:Buffer.from(body)}):null;
  const run=await runs.executeConversation('fixture',goal,{modelKey:key,sourceIds:source?[source.id]:[],allowDangerousTools:false}).catch(e=>runs.get('fixture',e.details.runId));
  const events=await runs.events('fixture',run.id);
  const value=events.find(e=>e.type==='conversation.turn.resolved')?.data;
  const summary={name,id:run.id,injected,waiting:!!(await runs.currentHumanLoop('fixture',run.id)),mode:value?.mode,operation:value?.taskIntent.operation,
    outputs:value?.taskIntent.deliverables.map(({action,kind,format,expectedArtifactCount})=>[action,kind,format,expectedArtifactCount]),
    boundUpload:source?value?.requiredUploadedSourceIds?.includes(source.id):undefined,
    rejections:events.filter(e=>e.type==='conversation.turn.resolution_rejected').map(e=>e.data.category)};
  results.push(summary);console.log(JSON.stringify(summary));
  writeFileSync(join(root,'probes.json'),JSON.stringify(results,null,2));
 }finally{await runs.closeRunEvents();await db.close()}
}
