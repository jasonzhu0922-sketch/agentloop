import {createHash} from 'node:crypto';
import { AppError,type RuntimeTool } from '@zhujun/agentloop';
import { AGENT_BROWSER_VERSION } from './installation.ts';
import { BrowserError } from './contracts.ts';
import { COMMANDS,parseBrowserCommand } from './command-contract.ts';
import type { BrowserPlugin } from './plugin.ts';
import { htmlLocator } from './html-locator.ts';
export function createBrowserTools(plugin:BrowserPlugin,revision:number,screenshots:boolean,
  results?: Pick<import('@zhujun/agentloop').RuntimeResultRepository,'readAuthorized'>):RuntimeTool<unknown>[] {
  const command:RuntimeTool<unknown>={name:'browser_command',description:'Run an operation of the Runtime-bound Vercel agent-browser session using its official Skill.',
    inputSchema:{type:'object',additionalProperties:false,required:['command','args'],properties:{command:{type:'string',enum:COMMANDS},args:{type:'array',maxItems:48,items:{type:'string',maxLength:16000},description:'Official CLI arguments after the command, without executable, session, connection or global configuration. Load version-matched guidance with command=skills, args=["get","core"]. Use full HTTP(S) URLs for open/new tabs. Captures use browser_screenshot.'}}},
    capabilities:[{id:'browser_interact',category:'browser',label:'操作网页',producesEvidenceKinds:[]},{id:'browser_observe',category:'browser',label:'观察网页',sourceKinds:['web'],producesEvidenceKinds:['source_summary','source_urls','explicit_caveats']}],
    source:{id:'desktop-browser',displayName:'Browser control · Vercel agent-browser',transport:'local'},effect:'write',replaySafe:false,executionMode:'exclusive',
    observation:{
      async capture(_context,value) {
        const {command,args}=value as ReturnType<typeof parseBrowserCommand>;
        const observes=command==='snapshot'||command==='get';
        return {capability:observes?'browser_observe':'browser_interact',recipeVersion:'1',
          implementationVersion:AGENT_BROWSER_VERSION,arguments:{command,argsSha256:createHash('sha256').update(JSON.stringify(args)).digest('hex')},
          dependencies:[],sourceScope:{revision}};
      },
      selections(_input,value) {
        const receipt=(value as {evidenceReceipt?:{facts:{contentPointer:string}[]}}).evidenceReceipt;
        if(!receipt)return [];
        return [{role:'value',pointer:receipt.facts[0].contentPointer},
          {role:'scope',pointer:'/evidenceReceipt/sourceRefs/0/url'},
          {role:'scope',pointer:'/evidenceReceipt/sourceRefs/0/scope'},
          {role:'completeness',pointer:'/evidenceReceipt/facts/0/limited'}];
      },
      acquisition:{kind:{pointer:'/evidenceReceipt/acquisition'},origin:{pointer:'/evidenceReceipt/receiptId'},
        collectedAt:{pointer:'/evidenceReceipt/sourceRefs/0/observedAt'}},
    },
    parse:parseBrowserCommand,isAvailableInGrant:g=>plugin.available(g,revision),async execute(context,value){try{return await plugin.invoke('command',value as Record<string,unknown>,context,revision,'browser_command');}catch(e){throw asToolError(e,'command');}}};
  const capture:RuntimeTool<unknown>={name:'browser_screenshot',description:'Save the bound browser page as a PNG in the current authorized workspace.',
    inputSchema:{type:'object',additionalProperties:false,required:['path'],properties:{path:{type:'string',maxLength:240,description:'Create-only relative workspace PNG path.'},fullPage:{type:'boolean',description:'False by default for viewport; true captures the full page.'}}},
    capabilities:[{id:'browser_screenshot',category:'browser',label:'网页 PNG 截图',producesEvidenceKinds:['artifact_path','artifact_non_empty']}],source:command.source,effect:'write',replaySafe:false,executionMode:'exclusive',workspaceOutput:'workspace_write',createsArtifactsFromContent:true,
    isAvailableInGrant:g=>plugin.available(g,revision),parse(value){
      const v=value as Record<string,unknown>;
      if(!v||typeof v!=='object'||Array.isArray(v)||Object.keys(v).some(k=>!['path','fullPage'].includes(k))||typeof v.path!=='string'||v.path.length>240||!v.path.endsWith('.png')||v.path.startsWith('/')||v.path.includes('\\')||v.path.split('/').some(s=>!s||s==='..'||s==='.')||(v.fullPage!==undefined&&typeof v.fullPage!=='boolean'))throw new AppError('BAD_REQUEST','browser_artifact_path_invalid',400,{path:'/path'});
      return{path:v.path,fullPage:v.fullPage===true};
    },async execute(context,value){try{return await plugin.invoke('screenshot',value as Record<string,unknown>,context,revision,'browser_screenshot');}catch(e){throw asToolError(e,'screenshot');}}};
  const tools = screenshots?[command,capture]:[command];
  if (results) tools.push(htmlLocator(results, command, grant => plugin.available(grant,revision),
    url => plugin.permitsDocument(url)) as RuntimeTool<unknown>);
  return tools;
}
function asToolError(error:unknown,operation:string):unknown {
  return error instanceof BrowserError?new AppError('TOOL_EXECUTION_ERROR',error.diagnostic?`${error.code}: ${error.diagnostic}`:error.code,502,{code:error.code,operation,actionOutcome:error.actionOutcome,...(error.diagnostic?{diagnostic:error.diagnostic}:{})}):error;
}
