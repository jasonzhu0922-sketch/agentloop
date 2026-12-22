import fs from 'node:fs/promises';import{join}from'node:path';import{pathToFileURL}from'node:url';import{parseEnv}from'node:util';
export async function loadLiveContext({inspectModelOnly=false,sourceSet}={}){
 const repo=process.cwd(),candidate=(await fs.readFile('verification/goal-driven-20261222/candidate-path.txt','utf8')).trim();
 const load=p=>import(pathToFileURL(join(candidate,p)));
 const kernel=await load('packages/agentloop/dist/index.js');
 const {PgConnection}=await load('packages/agentloop/dist/storage/pg-connection.js');
 const {RouterIntegrations}=await load('apps/agentloop-multi-runtime/src/runtime-host/service/router-integrations.ts');
 const {AgentRegistry}=await import(pathToFileURL(join(repo,'apps/agentloop-multi-runtime/src/platform/registry.ts')));
 const {ModelCatalogService}=await import(pathToFileURL(join(repo,'apps/agentloop-multi-runtime/src/router/models/model-catalog-service.ts')));
 const {IntegrationSettingsService}=await import(pathToFileURL(join(repo,'apps/agentloop-multi-runtime/src/router/settings/integration-settings-service.ts')));
 const env={...parseEnv(await fs.readFile('apps/agentloop-multi-runtime/.env','utf8')),...process.env};
 const sql=await PgConnection.create(env.AGENTLOOP_ROUTER_STATE_DATABASE_URL);
 try{
  const registry=new AgentRegistry(sql),base=join(repo,'apps/agentloop-multi-runtime/data/private');
  const host=await new ModelCatalogService(sql,registry,await fs.readFile(join(base,'model-catalog.key'))).forHost(undefined,['model-74da0574']);
  const model=host.configuration.models['model-74da0574'];
  const provider=host.configuration.providers[model.providerKey];
  const endpoint=new URL(provider.baseUrl);
  if(inspectModelOnly)return{origin:endpoint.origin,providerKind:provider.kind,model:model.providerModel};
  const approvedOrigin=process.env.AGENTLOOP_ACCEPTANCE_MODEL_ORIGIN;
  if(endpoint.username||endpoint.password||!['http:','https:'].includes(endpoint.protocol))
    throw Error('Unexpected model endpoint configuration');
  endpoint.protocol='https:';
  if(!approvedOrigin||endpoint.origin!==approvedOrigin)
    throw Error('Actual model endpoint does not match the verified HTTPS origin');
  if(!['public-route','accounts'].includes(sourceSet))throw Error('Select a single verified acceptance source');
  if(sourceSet==='accounts'&&(endpoint.origin!=='https://aigw.baocloud.cn'||model.providerModel!=='DeepSeek-V4-flash-GC'))throw Error('Unapproved account destination');
  const integration=new IntegrationSettingsService(sql,registry,await fs.readFile(join(base,'integrations.key')));
  const agentId=sourceSet==='accounts'?'report-agent':'general-agent';
  const sourceKey=sourceSet==='accounts'?'baowu-main-data-mcp':'amap-mcp';
  const source=await integration.forHost(agentId,false,true);
  const dynamic=new Set([...Object.keys(source.mcpRequestHeaders??{})]);
  const servers=(source.mcpServers??[]).filter(s=>s.key===sourceKey);
  if(servers.some(server=>dynamic.has(server.key)))throw Error('Selected sources require a current dispatch header binding');
  const config=structuredClone(host.configuration);for(const p of Object.values(config.providers))Object.assign(p,{maxAttempts:1,timeoutMs:60000});
  config.providers[model.providerKey].baseUrl=endpoint.href;
  const models=kernel.LlmProviderRegistry.fromConfigObject(config,{...env,...host.credentials});
  const {loadMcpToolsFromConfig}=await load('packages/agentloop/dist/mcp/mcp-loader.js');
  const scopedHost=new RouterIntegrations({routerUrl:'http://127.0.0.1',runtimeId:'isolated-verification',token:''});
  const loaded=await loadMcpToolsFromConfig({servers},{resolveExecutionHeaders:(server,context)=>
    scopedHost.scopedHeaders(server.key,context,source)});if(loaded.failedServers.length)throw Error('Selected MCP discovery failed: '+loaded.failedServers.map(s=>s.key).join(','));
  return{repo,candidate,kernel,models,tools:loaded.tools,load,modelKey:'model-74da0574',close:()=>loaded.close?.()};
 }finally{await sql.close();}
}
