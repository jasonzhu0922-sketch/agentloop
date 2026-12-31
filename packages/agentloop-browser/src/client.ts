import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir,mkdtemp,realpath,readFile,rm } from 'node:fs/promises';
import { dirname,join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { randomUUID,createHash } from 'node:crypto';
import { ComputerExecutor,prepareRuntimeExecutor,runtimeExecutorOptions,verifyRuntimeExecutor } from '@zhujun/agentloop';
import { agentBrowserInstallation,AGENT_BROWSER_VERSION } from './installation.ts';
import { OriginGuard } from './origin-guard.ts';
import { BrowserError,type BrowserTransport } from './contracts.ts';
import { parseBrowserCommand, type BrowserCommand } from './command-contract.ts';
import { desktopBrowserGuide } from './host-guide.ts';
const execute=promisify(execFile);
const componentRoot=fileURLToPath(new URL('..',import.meta.url));
export interface AgentBrowserBinding { readonly chrome:string; readonly headless?:boolean }
export class AgentBrowserClient implements BrowserTransport {
  readonly endpoint: string;
  readonly product: string;
  readonly skillDirectory:string;
  readonly executorVerification: Awaited<ReturnType<typeof verifyRuntimeExecutor>>;
  private closed=false;
  private readonly root:string; private readonly binary:string; private readonly environment:Record<string,string>; private readonly executor:ComputerExecutor;
  private readonly guard:OriginGuard; private readonly origins:readonly string[];
  private constructor(root:string,binary:string,environment:Record<string,string>,executor:ComputerExecutor,
    guard:OriginGuard,endpoint:string,product:string,skillDirectory:string,check:Awaited<ReturnType<typeof verifyRuntimeExecutor>>,origins:readonly string[]) {
    this.root=root;this.binary=binary;this.environment=environment;this.executor=executor;this.guard=guard;this.origins=origins;
    this.endpoint=endpoint;this.product=product;this.skillDirectory=skillDirectory;this.executorVerification=check;
  }
  static async launch(binding:AgentBrowserBinding,origins:readonly string[]):Promise<AgentBrowserClient>{
    const installation=await agentBrowserInstallation();
    const root=await realpath(await mkdtemp(join(process.platform==='darwin'?'/private/tmp':tmpdir(),'agentloop-ab-')));
    await mkdir(join(root,'home'),{mode:0o700});await mkdir(join(root,'capture'),{mode:0o700});
    const environment:Record<string,string>={PATH:dirname(process.execPath),HOME:join(root,'home'),TMPDIR:root,XDG_CONFIG_HOME:join(root,'home'),
      AGENT_BROWSER_SOCKET_DIR:root,AGENT_BROWSER_SESSION:'desktop',AGENT_BROWSER_EXECUTABLE_PATH:await realpath(binding.chrome),AGENT_BROWSER_FLOW_AUTO:'0',AGENT_BROWSER_NO_VERSION_CHECK:'1',
      AGENT_BROWSER_SKILLS_DIR:join(installation.packageRoot,'skill-data'),AGENT_BROWSER_NO_WEBMCP:'1',AGENT_BROWSER_NO_AUTO_DIALOG:'1',AGENTLOOP_AGENT_BROWSER_BINARY:installation.executable};
    const prefix=['--session','desktop','--json'];
    const raw=async(args:string[])=>await execute(installation.executable,[...prefix,...args],{cwd:root,env:environment,timeout:30000,maxBuffer:4*1024*1024});
    let guard:OriginGuard|undefined,client:AgentBrowserClient|undefined;
    try{
      const version=await execute(installation.executable,['--version'],{cwd:root,env:environment,timeout:10000});
      if(version.stdout.trim()!==`agent-browser ${AGENT_BROWSER_VERSION}`)throw new BrowserError('browser_component_version_mismatch');
      await raw([...(binding.headless?[]:['--headed']),'open','about:blank']);
      await raw(['set','viewport','1440','913']);
      const response=JSON.parse((await raw(['get','cdp-url'])).stdout);
      const urls:string[]=[];const walk=(v:unknown):void=>{if(typeof v==='string'&&v.startsWith('ws://'))urls.push(v);else if(v&&typeof v==='object')for(const child of Object.values(v))walk(child);};walk(response.data);
      const endpoint=[...new Set(urls)][0];if(!endpoint||new URL(endpoint).hostname!=='127.0.0.1')throw new BrowserError('browser_local_endpoint_invalid');
      guard=new OriginGuard(origins,()=>{void client?.close();});
      const info=await guard.connect(endpoint);
      const configuration=await prepareRuntimeExecutor({id:`desktop-agent-browser-${createHash('sha256').update(root).digest('hex').slice(0,16)}`,environment,
        readOnlyRoots:[componentRoot,installation.packageRoot,installation.executable],sandbox:{mode:'required'}});
      const check=await verifyRuntimeExecutor(configuration,{workspaceRoot:root});
      const executor=new ComputerExecutor(root,{...runtimeExecutorOptions(configuration),commandRoots:[{id:'@visible/browser-component',path:componentRoot}]});
      client=new AgentBrowserClient(root,installation.executable,environment,executor,guard,endpoint,String(info.product),installation.skillDirectory,check,[...origins]);
      await client.call(['get','url']);
      return client;
    }catch(error){guard?.close();try{await raw(['close']);}catch{/* Own process may already have exited. */}await rm(root,{recursive:true,force:true,maxRetries:5,retryDelay:100});throw error;}
  }
  get alive(){return !this.closed&&this.guard.alive;}
  private async call(args:string[],signal?:AbortSignal):Promise<any>{
    if(!this.alive)throw new BrowserError('browser_worker_disconnected');
    const path=`request-${randomUUID()}.json`,request={args:['--session','desktop','--json',...args]};
    const written=await this.executor.writeFile(path,JSON.stringify(request),'create');
    try{
      const result=await this.executor.runCommand({command:'node',args:[join(componentRoot,'scripts/cli-bridge.mjs'),path,written.sha256],cwd:'.',timeoutMs:35000,signal});
      if(result.cancelled||signal?.aborted)throw new BrowserError('browser_cancelled','unknown');
      if(result.timedOut)throw new BrowserError('browser_command_timeout','unknown');
      let stdout=result.stdout;
      if(result.stdoutRef && result.stdoutRef.bytes>Buffer.byteLength(stdout)) {
        if(result.stdoutRef.bytes>4*1024*1024)throw new BrowserError('browser_output_too_large','unknown');
        const exact=await this.executor.readFile(result.stdoutRef.path,4*1024*1024);
        if(exact.truncated||exact.sha256!==result.stdoutRef.sha256)throw new BrowserError('browser_output_version_changed','unknown');
        stdout=exact.content;
      }
      let response:any;try{response=JSON.parse(stdout);}catch{if(result.exitCode===0)return{content:stdout};throw new BrowserError('browser_command_failed','unknown');}
      if(result.exitCode!==0||response.success!==true){
        const error=new BrowserError('browser_command_failed','unknown');
        const message=typeof response.error==='string'?response.error:response.error?.message;
        if(typeof message==='string')error.diagnostic=message.replaceAll(this.root,'[browser]').replace(/ws:\/\/[^\s"']+/g,'[browser endpoint]').slice(0,600);
        throw error;
      }
      const data=response.data;
      if(data&&typeof data==='object'&&!Array.isArray(data)){const {lifecycle,...business}=data;return business;}
      return data;
    }finally{await rm(join(this.root,path),{force:true});}
  }
  async request(operation:string,parameters:Record<string,unknown>,signal?:AbortSignal):Promise<Record<string,unknown>>{
    if(!this.alive)throw new BrowserError('browser_worker_disconnected');
    if(operation==='connect'){
      if(parameters.endpoint!==this.endpoint||JSON.stringify(parameters.origins)!==JSON.stringify(this.origins))throw new BrowserError('browser_resource_revoked');
      return{product:this.product,provider:'agent-browser',version:AGENT_BROWSER_VERSION};
    }
    if(operation==='command'){
      const input=parseBrowserCommand(parameters);
      if(input.command==='skills')return{binding:{provider:'agent-browser',version:AGENT_BROWSER_VERSION,guideKind:'desktop-adaptation',sessionManagedByRuntime:true,commandTool:'browser_command',captureTool:'browser_screenshot'},guide:[{content:desktopBrowserGuide(AGENT_BROWSER_VERSION)}]};
      const url=input.command==='open'?input.args[0]:input.command==='tab'&&input.args[0]==='new'?input.args[1]:undefined;
      if(url!==undefined&&!this.guard.permitted(url))throw new BrowserError('browser_origin_not_authorized');
      let beforeUrl: string | undefined;
      if(!['open','tab'].includes(input.command)) {
        const current=await this.call(['get','url'],signal);
        if(!this.guard.permitted(current.url))throw new BrowserError('browser_origin_not_authorized');
        beforeUrl=current.url;
      }
      const data=await this.call([input.command,...input.args],signal);
      const observedAt = new Date().toISOString();
      let evidenceReceipt;
      if(!(input.command==='tab' && input.args[0]==='close')) {
        const current=await this.call(['get','url'],signal);
        if(!this.guard.permitted(current.url))throw new BrowserError('browser_origin_not_authorized','unknown');
        if(beforeUrl && beforeUrl===current.url) evidenceReceipt=pageObservation(input,data,beforeUrl,observedAt);
      }
      if(input.command==='tab'&&data?.tabs) data.tabs=data.tabs.filter((tab:any)=>this.guard.permitted(tab.url));
      return{data,untrustedPageContent:true,...(evidenceReceipt && {evidenceReceipt})};
    }
    if(operation==='screenshot'){
      const file=join(this.root,'capture',`${randomUUID()}.png`);
      try{
        const before=await this.call(['get','url'],signal);
        if(!this.guard.permitted(before.url))throw new BrowserError('browser_origin_not_authorized');
        await this.call(['screenshot',...(parameters.fullPage===true?['--full']:[]),file],signal);
        const after=await this.call(['get','url'],signal);
        if(before.url!==after.url)throw new BrowserError('browser_observation_stale','unknown');
        const bytes=await readFile(file);if(bytes.length>10*1024*1024)throw new BrowserError('browser_image_too_large','unknown');
        return{imageBase64:bytes.toString('base64'),url:before.url,captureScope:parameters.fullPage===true?'full-page':'viewport',documentVersionVerified:false};
      }finally{await rm(file,{force:true});}
    }
    throw new BrowserError('browser_operation_not_available');
  }
  async close():Promise<void>{
    if(this.closed)return;this.closed=true;
    // Close only this account-owned CLI session; no discovery or close-all.
    try{await execute(this.binary,['--session','desktop','--json','close'],{cwd:this.root,env:this.environment,timeout:15000,maxBuffer:65536});}catch{/* Chrome/daemon may have already disconnected. */}
    this.guard.close();await rm(this.root,{recursive:true,force:true,maxRetries:10,retryDelay:100});
  }
}

// The transport owns the observation. Page bytes never supply receipt fields.
export function pageObservation(input: BrowserCommand, data: Record<string, unknown> | null, url: string, observedAt: string) {
  const {command, args} = input;
  if (!data || args.some(arg => arg === '-h' || arg.startsWith('--help'))) return;
  const snapshot = command === 'snapshot';
  const field = snapshot ? 'snapshot' : command === 'get' && ['text','html','url'].includes(args[0]) ? args[0] : undefined;
  if (!field) return;
  const value = data[field];
  if (typeof value !== 'string' || !value.trim() || (field === 'url' && value !== url)) return;
  const limited = data.truncated === true || data.isTruncated === true || (snapshot && args.length > 0);
  const scope = { field, ...(snapshot ? { options: args } : field === 'url' ? {} : { selector: args[1] }) };
  const sha256 = createHash('sha256').update(value).digest('hex');
  const summary = field !== 'url' && !limited;
  return {
    schema: 'agentloop.toolEvidenceReceipt/v1', sourceType: 'web_page', acquisition: 'fresh',
    receiptId: createHash('sha256').update(JSON.stringify([url, observedAt, scope, sha256])).digest('hex'),
    sourceRefs: [{url, observedAt, scope, sha256, characters: value.length, documentVersionVerified: false}],
    facts: [{ kind: summary ? 'source_summary' : 'source_urls', limited, contentPointer: '/data/' + field }],
    caveats: ['Only the returned observation is attested. Page relevance, completeness and publication time are unverified.'],
    evidenceKinds: { satisfied: summary ? ['source_summary','source_urls'] : ['source_urls'], caveated: ['explicit_caveats'], failed: [] },
  };
}
