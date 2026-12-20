import{registerHooks}from'node:module';import{pathToFileURL}from'node:url';
const entry=pathToFileURL(process.env.TEMPORAL_KERNEL_ENTRY).href;
const facade=`export * from ${JSON.stringify(entry)};import{RunService as Base}from ${JSON.stringify(entry)};export class RunService extends Base{constructor(options){super({...options,clock:()=>Date.parse('2026-12-15T02:32:03.075Z'),...(process.env.TEMPORAL_RESOLVER_ONLY==='1'?{plannerFactory:()=>({plan:async()=>{throw new Error('CONTROLLED_RESOLVER_EVALUATION_STOP')}})}:{})})}}`;
registerHooks({resolve(s,c,next){return s==='@zhujun/agentloop'?{url:'temporal-first-choice:kernel',shortCircuit:true}:next(s,c)},load(u,c,next){return u==='temporal-first-choice:kernel'?{format:'module',source:facade,shortCircuit:true}:next(u,c)}});
