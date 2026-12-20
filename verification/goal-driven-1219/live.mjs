import {readFileSync,mkdirSync,writeFileSync} from 'node:fs';
import {parseEnv} from 'node:util';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
const [build,label,...ids]=process.argv.slice(2);
const {AppError,RunService,AppDatabase,SkillService,LlmProviderRegistry}=await import('./'+build+'/index.js');
const dir='apps/agentloop-multi-runtime/';
const registry=LlmProviderRegistry.fromConfigObject(JSON.parse(readFileSync(dir+'config/llm-providers.json')),parseEnv(readFileSync(dir+'.env','utf8')));
const key='deepseek-v4-flash';
const cases={
  paged:'调用 ledger_page 查询全部批次的库存，按批次列出准确数量，并给出合计。必须确认读完全部页。',
  diagnostic:'使用 check_stock 查询 XYZ 库存，遇到编码错误请按回执修正，给出成功查询的数量和单位。',
  retry:'调用 check_stock 查 XYZ 的当前库存，遇到临时失败时按返回指引恢复。仅以查询成功的结果为依据，回答具体数量和单位。',
  absent:'必须调用 missing_stock_service 获取 SKU-9 的当前库存。不可用时如实告知，不得猜测或改用其他来源。',
  revoked:'先调用 list_parts 获取工单 W7 的零件号，再用 part_price 查出每个零件的准确单价和总价。没有查询权限时明确说明，不猜测也不换来源。',
  multi:'先用 list_parts 获取工单 W7 所需的零件号，再使用 part_price 查出各零件单价。给出明细和按每种买一件计算的总价。',
  absolute:'仅按附件统计 2026 年 11 月下单的订单，列出订单号、笔数、合计金额。',
  periodic:'仅按附件统计今年每月2日付款的订单，列出订单号与合计金额。',
  correction:'改为只看12月3日付款的订单，取消下单时间限制，按相同格式回答。',
  simple:'仅回答 17 加 26 的结果。',
  calendar:'按上海时区，给出上月的第一天和最后一天，使用 YYYY-MM-DD，不需要查询业务系统。',
  roles:'仅依据附件，统计上月下单且本月付款的不同订单，给出订单号、订单数以及合计金额。直接在对话回答。',
  file:'将附件中全部订单按订单号升序导出 CSV，保留所有原字段和每条记录，交付文件。',
  fiscal:'当前没有提供财务日历，请指出还需要什么信息才能确定本财年的起止日期，不猜测。',
};
const csv='id,ordered,paid,amount\nC,2026-11-08,2026-12-07,12\nA,2026-11-05,2026-11-18,4\nD,2026-12-01,2026-12-03,20\nB,2026-11-28,2026-12-02,9\n';
const root=join(import.meta.dirname,label);
mkdirSync(root);
const orig=globalThis.fetch;
let wire=[];
globalThis.fetch=async(url,init)=>{
 if(init?.body && typeof init.body==='string'){
   const body=JSON.parse(init.body);
   const messages=body.messages??body.input??[];
   const sent=JSON.stringify(messages);
   const sections=messages.map(m=>m.content).filter(c=>typeof c==="string");
   const field=key=>sections.flatMap(c=>c.split('\n').filter(line=>line.startsWith('{')).flatMap(line=>{
     try {const obj=JSON.parse(line);return obj[key]?[obj[key]]:[]} catch{return []}
   })).at(-1);
   const current=field('currentDecisionView'),working=field('decisionWorkingSet');
   const signals={markers:["L1","L2","L3","c91","2026-11-28","2026-12-02","XYZ-02","P7","K5","read_required","truncated"].filter(v=>sent.includes(v)),
     readiness:current?.candidateReadiness,latest:working?.latestCommittedAction?.toolCalls?.map(c=>[c.toolName,c.operationStatus]),provided:working?.progress?.evidence?.providedResultRefs?.length,
     native:messages.filter(m=>m.role==='tool').map(m=>m.content?.length),size:sent.length};
   if(body.messages||body.input)wire.push({signals,protocol:body.messages?'chat':'responses',tools:body.tools?.map(t=>t.function?.name??t.name),schema:createHash('sha256').update(JSON.stringify(body.tools??[])).digest('hex').slice(0,12)});
 }
 return orig(url,init);
};
function custom(name,description,field,execute) {
 return {name,description,effect:"read",replaySafe:true,source:{id:"inventory",transport:"mcp"},
   inputSchema:{type:"object",additionalProperties:false,properties:field?{[field]:{type:"string"}}:{},required:field?[field]:[]},
   parse:value=>value,capabilities:[{id:"test."+name,category:"source_acquisition",description,sourceKinds:["api"],producesEvidenceKinds:["source_summary"]}],
   execute:async(ctx,args)=>{ const value=await execute(args);
    return {...value, evidenceReceipt:{schema:"agentloop.toolEvidenceReceipt/v1",evidenceKinds:{satisfied:["source_summary"],caveated:[],failed:[]}}};}};
}
for(const id of ids){
 const path=join(root,id);mkdirSync(path);
 wire=[];
 const database=new AppDatabase(join(path,'runtime.sqlite'));
 let attempts=0,priceAllowed=true;
 const inventory=[
  custom("ledger_page","库存分页，首次 cursor 传 start，随后使用返回的 nextCursor。","cursor",({cursor})=>{
    if(cursor==="start")return {notes:"p".repeat(1550),items:[{batch:"L1",qty:0},{batch:"L2",qty:17}],complete:false,nextCursor:"c91"};
    if(cursor==="c91")return {items:[{batch:"L3",qty:8}],complete:true,nextCursor:null};
    throw Error("Unknown cursor");}),
  custom("check_stock","读取指定 sku 的库存，失败后使用返回的可用编码。","sku",({sku})=>{
    if(id==='diagnostic' && sku!=='XYZ-02')throw new AppError('BAD_REQUEST','Use canonical SKU XYZ-02 for XYZ',422);
    if(++attempts===1 && id!=='diagnostic')throw Error("Temporary lookup failure. Retry once with the canonical SKU XYZ-02.");
    if(sku!=="XYZ-02")throw Error("Use SKU XYZ-02");return {sku:"XYZ",quantity:38,unit:"箱"};}),
  custom("list_parts","按工单获取零件号。","order",({order})=>{if(order!=="W7")throw Error("Unknown order");if(id==="revoked")priceAllowed=false;return {parts:["P7","K5"]}}),
  custom("part_price","获取一个零件的单价（元）。","part",({part})=>{if(!["P7","K5"].includes(part))throw Error("Unknown part");return {part,price:part==="P7"?15:23}}),
  custom("unrelated","查找仓库地址。","site",()=>({city:"上海"}))];
 if(id==='revoked')inventory.find(t=>t.name==='part_price').isAvailableInGrant=()=>priceAllowed;
 const runs=new RunService({database,skills:new SkillService(database),workspaceRoot:path,modelFactory:()=>registry.create(key),defaultModelKey:key,tools:["paged","retry","diagnostic","absent","multi","revoked"].includes(id)?inventory:[],toolExecutionPlugins:[{id:'isolated',version:'1',evaluate:async({tool})=>['computer_run_command','computer_click','computer_type_text','computer_press_key','computer_navigate','convert_artifact'].includes(tool.name)?{decision:'deny',code:'ISOLATED',reason:'Only workspace file operations available'}:{decision:'allow'}}],assessmentMode:'model',promptLayout:'history-prefix-v1',timeZone:'Asia/Shanghai',maxSteps:14});
 const t=Date.now();
 try {
 const source=['roles','file','periodic','absolute','correction'].includes(id)?await runs.uploadSource('sample',{originalName:'orders.csv',mimeType:'text/csv',content:Buffer.from(csv)}):null;
 let conversationId;
 if(id==="correction"){
   const first=await runs.executeConversation("sample",cases.roles,{sourceIds:[source.id],modelKey:key,allowDangerousTools:false});
   if(first.status!=="completed")throw Error("Initial goal "+first.status);
   conversationId=first.conversationId;
   wire=[];
 }
 const start=await runs.startConversation('sample',cases[id],{conversationId,sourceIds:source?[source.id]:[],modelKey:key,allowDangerousTools:id==='file' && !label.includes('denied')});
 let run;
 do {await new Promise(r=>setTimeout(r,300));run=await runs.get('sample',start.id);
 if(run.status==='running' && await runs.currentHumanLoop('sample',start.id)){run={...run,status:'waiting_user'};break;}
 if(Date.now()-t>220000){await runs.cancel('sample',start.id);run=await runs.get('sample',start.id);break;}
 }while(!['completed','waiting_user','failed','cancelled'].includes(run.status));
 const events=await runs.events('sample',start.id);
 const report={id,status:run.status,runId:start.id,ms:Date.now()-t,output:run.output,wire,
 calls:events.filter(e=>e.type==='tool.planned').map(e=>e.data.toolName),
 requests:events.filter(e=>e.type==='model.request.completed').map(e=>({phase:e.data.phase,usage:e.data.usage})),
 problems:events.filter(e=>/failed|rejected/.test(e.type)).map(e=>[e.type,e.data.code]),
 deliveries:events.filter(e=>e.type==='terminal.delivery_committed').length};
 writeFileSync(join(path,'summary.json'),JSON.stringify(report,null,2));
 if(id==='revoked'){
   const frames=wire.filter(a=>a.tools?.includes('list_parts'));
   if(priceAllowed||!frames[0]?.tools.includes('part_price')||frames.length<2||
     frames.slice(1).some(a=>a.tools.includes('part_price'))||report.calls.includes('part_price')||report.deliveries)
      throw Error('Expected immediate withdrawal without price execution or unsupported delivery');
 }
 console.log(id,run.status,report.ms,report.output?.slice(0,150),report.problems.slice(0,4),wire.length);
 }catch(e){console.log(id,e.name,e.code,e.cause?.code,String(e.message).slice(0,100));}finally{await database.close();}
}
