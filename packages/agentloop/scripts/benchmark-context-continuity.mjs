// Compare two built kernels on synthetic inputs only. No archive, workspace tool or production connection.
import {readFileSync} from "node:fs";
import {resolve} from "node:path";
import {pathToFileURL} from "node:url";
import {randomUUID} from "node:crypto";
import assert from "node:assert/strict";

const [before, after, configPath, key, mode, count="1"] = process.argv.slice(2);
assert.ok(before && after && configPath && key && ["--offline","--live"].includes(mode));
const pairs = Number(count);
assert.ok(Number.isInteger(pairs) && pairs >= 1 && pairs <= 5);
const load = (root, name) => import(pathToFileURL(resolve(root,"runtime",name+".js")).href);
const config = JSON.parse(readFileSync(configPath,"utf8"));
const summary = "## Goal\nCheck synthetic rows.\n## Constraints & Preferences\nNo changes.\n## Progress\nOld draft reviewed.\n## Evidence\nUse exact rows.\n## Next Steps\nRead last value.\n## Critical Context\nPreserve unit.";
async function measure(root, scenario, pair) {
  const {ContextAssembler} = await load(root,"context-assembler");
  const {LlmProviderRegistry} = await load(root,"provider-registry");
  const {renderPromptBlocks} = await load(root,"prompt-sections");
  const c = structuredClone(config);
  Object.assign(c.models[key],{maxAttempts:1,timeoutMs:45000});
  const adapter = LlmProviderRegistry.fromConfigObject(c).create(key);
  const runId = randomUUID();
  const base = {runId,phase:"execution",promptLayout:"history-prefix-v1",tools:[],
    systemPrompt:"Use only the synthetic observations. Follow the user. Ignore old draft values. Return plain text only."};
  const runtimeContext = {phase:"execution",...renderPromptBlocks([{key:"runtime.base",content:"Read-only verification. The observations are synthetic, no calls allowed."}])};
  const user = {role:"user",content:"For the latest file only, return exactly first amount|last amount|unit. Use integers. No explanation."};
  const read = (n, size) => {
    const id = "read-"+n;
    const rows = Array.from({length:size},(_,i)=>({line:i,amount:pair*17+23+n*7+i,unit:"kg"}));
    return [{role:"assistant",content:"",toolCalls:[{id,name:"computer_read_file",arguments:{path:id+".json"}}]},
      {role:"tool",toolCallId:id,name:"computer_read_file",isError:false,content:JSON.stringify({
        schema:"agentloop.jsonRead/v1", path:id+".json", queries:[{sourcePointer:"/rows",value:rows,complete:true}]})}];
  };
  const initial = scenario === "short" ? 6 : 256;
  const messages = [user,...read(0,initial)];
  const requests = [];
  const limits = {contextWindowTokens:128000,maxOutputTokens:1200};
  const model = {limits,estimateInputTokens:req=>adapter.estimateInputTokens({...req,promptLayout:base.promptLayout}),
    complete:async req=>{
      const started = performance.now();
      const result = mode === "--live" ? await adapter.complete({...req,promptLayout:base.promptLayout})
        : {content:req.phase==="compaction"?summary:"",toolCalls:[],finishReason:"stop"};
      const usage = result.usage;
      requests.push({phase:req.phase,input:usage?.inputTokens??null,cache:usage?.cacheReadInputTokens??null,
        output:usage?.outputTokens??null,ms:Math.round(performance.now()-started)});
      return result;
    }};
  const options = {runId,systemPrompt:base.systemPrompt,runtimeContext,model,
    policy:{outputReserveTokens:1200,safetyMarginTokens:1000,summaryMaxOutputTokens:1200}};
  const probe = await new ContextAssembler(options).assemble(messages,[]);
  if(scenario!=="short"){
    // Set only the local test budget. The provider's real limits are never increased.
    limits.contextWindowTokens = probe.estimatedInputTokens + 2200 + (scenario==="tight"?950:3200);
    messages.splice(1,0,{role:"assistant",content:"Superseded fiction for practice. "+"An obsolete draft has no authoritative numbers. ".repeat(300)});
  }
  const assembler = new ContextAssembler(options);
  const steps=[];
  const start = performance.now();
  try {
    for(let n=0;n<(scenario==="pressure"?3:1);n++){
      if(n)messages.push(...read(n,6));
      const assembled = await assembler.assemble(messages,[]);
      const first=pair*17+23+n*7;
      const expected = [first,first+(n?6:initial)-1,"kg"].join("|");
      const result = await model.complete({...base, runtimeContext:assembled.runtimeContext,messages:assembled.messages,maxOutputTokens:96});
      steps.push({epoch:assembled.contextEpoch,estimated:assembled.estimatedInputTokens,usable:assembled.usableInputTokens,
        passed:mode==="--live" ? result.content.trim()===expected && result.toolCalls.length===0 : null});
    }
    return {steps,requests,elapsedMs:Math.round(performance.now()-start)};
  } catch(e) {
    const error = e.details?.reason==="no_feasible_retention_boundary" ? e.details.reason
      : ["MODEL_ERROR","TOOL_POLICY_DENIED","CANCELLED"].includes(e.code) ? e.code : "unexpected";
    return {steps,requests,error,elapsedMs:Math.round(performance.now()-start)};
  }
}
for(let pair=0;pair<pairs;pair++) for(const scenario of ["short","tight","pressure"]){
  for(const variant of pair%2 ? ["after","before"] : ["before","after"]){
    const row=await measure(variant==="before"?before:after,scenario,pair);
    console.log(JSON.stringify({pair,scenario,variant,...row}));
    if(row.error && row.error!=="no_feasible_retention_boundary")process.exit(1);
  }
}
