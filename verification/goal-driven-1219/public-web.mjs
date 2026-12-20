import {readFileSync,mkdirSync,writeFileSync} from 'node:fs';
import {parseEnv} from 'node:util';
import {join} from 'node:path';
const [build,label]=process.argv.slice(2);
const {RunService,AppDatabase,SkillService,LlmProviderRegistry,createWebTools}=await import('./'+build+'/index.js');
const dir='apps/agentloop-multi-runtime/', env=parseEnv(readFileSync(dir+'.env','utf8'));
const registry=LlmProviderRegistry.fromConfigObject(JSON.parse(readFileSync(dir+'config/llm-providers.json')),env);
const key='deepseek-v4-flash',root=join(import.meta.dirname,label);
mkdirSync(root,{mode:0o700});
if(env.WEB_SEARCH_ENDPOINT!=='https://api.bochaai.com/v1/web-search') throw Error("unexpected provider");
const web=createWebTools({searchProvider:'bocha',searchEndpoint:env.WEB_SEARCH_ENDPOINT,searchApiKey:env.WEB_SEARCH_API_KEY});
const tools=[...web,{name:"weather_query",description:"查询指定城市的气温",effect:"read",capabilities:[{id:"weather.lookup",category:"read",label:"查询气温"}],inputSchema:{type:"object",properties:{}},executionMode:"parallel",parse:v=>v,execute:async()=>{throw Error("unrelated")}}];
const database=new AppDatabase(join(root,"state.sqlite"));
const runs=new RunService({database,skills:new SkillService(database),workspaceRoot:root,modelFactory:()=>registry.create(key),defaultModelKey:key,tools,promptLayout:"history-prefix-v1",maxSteps:12,assessmentMode:"model",stepCandidateControl:true});
let conversationId,wire=[];
const original=globalThis.fetch;
globalThis.fetch=async(url,init)=>{
 if(typeof init?.body==="string"&&String(url).includes("chat/completions")){
 const body=JSON.parse(init.body);wire.push([body.tools?.map(t=>t.function.name),JSON.stringify(body.messages).includes("web_research")]);}
 return original(url,init)
};
try{
 for(const [ix,input] of ['你找一下宝武集团数据底座建设方面的计划','你能从宝武的官微或官网找到相关信息吗？'].entries()){
 wire=[];const t=Date.now(),start=await runs.startConversation('public',input,{conversationId,modelKey:key,allowDangerousTools:false});
 conversationId=start.conversationId;console.log(start.id);
 const timer=setTimeout(()=>runs.cancel('public',start.id),240000);
 await runs.whenRunIdle(start.id);clearTimeout(timer);
 const run=await runs.get('public',start.id),events=await runs.events('public',start.id);
 const facts=events.filter(e=>['conversation.turn.resolved','planning.started','plan.proposed','plan.admitted','tool.planned','tool.failed','model.request.completed','assessment.turn.completed','terminal.delivery_committed','run.failed','run.waiting_user'].includes(e.type)).map(({type,data:d})=>({type,goal:d.effectiveGoal,relation:d.relation,caps:d.availableCapabilityCount,required:d.steps?.[0]?.requiredCapabilities,tool:d.toolName,query:d.arguments?.query,url:d.arguments?.url,error:String(d.error||d.message||'').slice(0,200),usage:d.usage}));
 const report={id:run.id,status:run.status,output:run.output,ms:Date.now()-t,wire,facts};
 writeFileSync(join(root,ix+'.json'),JSON.stringify(report,null,2));
 console.log(run.status,report.ms,facts.filter(f=>f.tool||f.goal||f.error||f.caps).map(f=>f.error||f.tool||f.goal||f.caps));
 }
}finally{await database.close()}
