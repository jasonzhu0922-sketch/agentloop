import fs from 'node:fs/promises';import {join,resolve}from'node:path';import{pathToFileURL}from'node:url';import{parseEnv}from'node:util';
const repo=process.cwd(), candidate=(await fs.readFile('verification/goal-driven-20261222/candidate-path.txt','utf8')).trim();
const {PgConnection}=await import(pathToFileURL(join(candidate,'packages/agentloop/dist/storage/pg-connection.js')));
const {AgentRegistry}=await import(pathToFileURL(join(repo,'apps/agentloop-multi-runtime/src/platform/registry.ts')));
const {ModelCatalogService}=await import(pathToFileURL(join(repo,'apps/agentloop-multi-runtime/src/router/models/model-catalog-service.ts')));
const {IntegrationSettingsService}=await import(pathToFileURL(join(repo,'apps/agentloop-multi-runtime/src/router/settings/integration-settings-service.ts')));
const {loadMcpToolsFromConfig}=await import(pathToFileURL(join(candidate,'packages/agentloop/dist/mcp/mcp-loader.js')));
const environment={...parseEnv(await fs.readFile('apps/agentloop-multi-runtime/.env','utf8')),...process.env};
const sql=await PgConnection.create(environment.AGENTLOOP_ROUTER_STATE_DATABASE_URL);
try{
 const registry=new AgentRegistry(sql),base=join(repo,'apps/agentloop-multi-runtime/data/private');
 const host=await new ModelCatalogService(sql,registry,await fs.readFile(join(base,'model-catalog.key'))).forHost();
 const integration=new IntegrationSettingsService(sql,registry,await fs.readFile(join(base,'integrations.key')));
 const reports=await integration.forHost('report-agent',false,true);const general=await integration.forHost('general-agent',false,true);
 console.log(JSON.stringify({models:Object.entries(host.configuration.models).map(([key,m])=>({key,model:m.providerModel})),reportServers:reports.mcpServers?.map(s=>s.key),generalServers:general.mcpServers?.map(s=>s.key),dynamicServers:[...Object.keys(reports.mcpRequestHeaders??{}),...Object.keys(general.mcpRequestHeaders??{})]}));
 const servers=[...new Map([...(reports.mcpServers??[]),...(general.mcpServers??[])].map(s=>[s.key,s])).values()].filter(s=>['baowu-main-data-mcp','amap-maps','amap','maps'].includes(s.key));
 const loaded=await loadMcpToolsFromConfig({servers});
 console.log(JSON.stringify({failed:loaded.failedServers.map(s=>({key:s.key,message:s.message.slice(0,100)})),tools:loaded.tools.map(t=>({name:t.name,description:t.description.slice(0,150),capabilities:t.capabilities?.map(c=>c.id),inputSchema:t.inputSchema}))}));
}finally{await sql.close();}
