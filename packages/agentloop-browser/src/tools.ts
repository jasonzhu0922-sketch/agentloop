import { AppError,type RuntimeTool } from '@zhujun/agentloop';
import { BrowserError } from './contracts.ts';
import { COMMANDS,parseBrowserCommand } from './command-contract.ts';
import type { BrowserPlugin } from './plugin.ts';
export function createBrowserTools(plugin:BrowserPlugin,revision:number,screenshots:boolean):RuntimeTool<unknown>[] {
  const command:RuntimeTool<unknown>={name:'browser_command',description:'Run an operation of the Runtime-bound Vercel agent-browser session using its official Skill.',
    inputSchema:{type:'object',additionalProperties:false,required:['command','args'],properties:{command:{type:'string',enum:COMMANDS},args:{type:'array',maxItems:48,items:{type:'string',maxLength:16000},description:'Official CLI arguments after the command, without executable, session, connection or global configuration. Load version-matched guidance with command=skills, args=["get","core"]. Use full HTTP(S) URLs for open/new tabs. Captures use browser_screenshot.'}}},
    capabilities:[{id:'browser_interact',category:'browser',label:'操作网页'},{id:'browser_observe',category:'browser',label:'观察网页'}],
    source:{id:'desktop-browser',displayName:'Browser control · Vercel agent-browser',transport:'local'},effect:'write',replaySafe:false,executionMode:'exclusive',
    parse:parseBrowserCommand,isAvailableInGrant:g=>plugin.available(g,revision),async execute(context,value){try{return await plugin.invoke('command',value as Record<string,unknown>,context,revision,'browser_command');}catch(e){throw asToolError(e,'command');}}};
  const capture:RuntimeTool<unknown>={name:'browser_screenshot',description:'Save the bound browser page as a PNG in the current authorized workspace.',
    inputSchema:{type:'object',additionalProperties:false,required:['path'],properties:{path:{type:'string',maxLength:240,description:'Create-only relative workspace PNG path.'},fullPage:{type:'boolean',description:'False by default for viewport; true captures the full page.'}}},
    capabilities:[{id:'browser_screenshot',category:'browser',label:'网页 PNG 截图'}],source:command.source,effect:'write',replaySafe:false,executionMode:'exclusive',workspaceOutput:'workspace_write',createsArtifactsFromContent:true,
    isAvailableInGrant:g=>plugin.available(g,revision),parse(value){
      const v=value as Record<string,unknown>;
      if(!v||typeof v!=='object'||Array.isArray(v)||Object.keys(v).some(k=>!['path','fullPage'].includes(k))||typeof v.path!=='string'||v.path.length>240||!v.path.endsWith('.png')||v.path.startsWith('/')||v.path.includes('\\')||v.path.split('/').some(s=>!s||s==='..'||s==='.')||(v.fullPage!==undefined&&typeof v.fullPage!=='boolean'))throw new AppError('BAD_REQUEST','browser_artifact_path_invalid',400,{path:'/path'});
      return{path:v.path,fullPage:v.fullPage===true};
    },async execute(context,value){try{return await plugin.invoke('screenshot',value as Record<string,unknown>,context,revision,'browser_screenshot');}catch(e){throw asToolError(e,'screenshot');}}};
  return screenshots?[command,capture]:[command];
}
function asToolError(error:unknown,operation:string):unknown {
  return error instanceof BrowserError?new AppError('TOOL_EXECUTION_ERROR',error.diagnostic?`${error.code}: ${error.diagnostic}`:error.code,502,{code:error.code,operation,actionOutcome:error.actionOutcome,...(error.diagnostic?{diagnostic:error.diagnostic}:{})}):error;
}
