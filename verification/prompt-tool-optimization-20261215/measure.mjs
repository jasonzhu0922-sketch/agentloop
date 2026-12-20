import { writeFile, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const dir=resolve('verification/prompt-tool-optimization-20261215'), rows=[];
for(const variant of ['before','after']) {
 const root=variant==='before'?`${dir}/before/packages/agentloop/src`:resolve('packages/agentloop/src');
 const load=file=>import(pathToFileURL(`${root}/${file}.ts`));
 const [{ComputerExecutor},{createComputerTools},{createArtifactConverterTools},{createWebTools},{createSourceTools},{createVisibleDirectoryTools},{createResultTool},{createMemoryRecallTool},{createExecutionInsightTool}]=await Promise.all([
 load('computer/computer-executor'),load('tools/computer-tools'),load('tools/artifact-converter'),load('tools/web-tools'),load('tools/source-tools'),load('tools/visible-directory-tools'),load('tools/result-tool'),load('tools/memory-recall-tool'),load('tools/execution-insight-tool')]);
 const executor=new ComputerExecutor(dir);
 const tools=[...createComputerTools(executor),...createArtifactConverterTools(executor),...createWebTools(),...createSourceTools({}),...createVisibleDirectoryTools(),createResultTool({}),createMemoryRecallTool({},async()=>{}),createExecutionInsightTool({})];
 for(const tool of tools) rows.push({variant,name:tool.name,descriptionCharacters:tool.description.length,schemaCharacters:JSON.stringify(tool.inputSchema).length,definitionCharacters:JSON.stringify({name:tool.name,description:tool.description,inputSchema:tool.inputSchema}).length,catalogCharacters:(tool.catalogSummary?.trim()?tool.catalogSummary:tool.description).length,explicitSummary:Boolean(tool.catalogSummary?.trim())});
}
const totals=Object.fromEntries(['before','after'].map(variant=>{const subset=rows.filter(r=>r.variant===variant);return [variant,{count:subset.length,explicitSummaries:subset.filter(r=>r.explicitSummary).length,descriptionCharacters:subset.reduce((n,r)=>n+r.descriptionCharacters,0),definitionCharacters:subset.reduce((n,r)=>n+r.definitionCharacters,0),catalogCharacters:subset.reduce((n,r)=>n+r.catalogCharacters,0)}]}));
const aggregate=(report)=>Object.entries(Object.groupBy(report.rows,r=>r.variant+':'+r.scenario)).map(([key,rs])=>({key,samples:rs.length,passed:rs.filter(r=>r.passed).length,calls:rs.reduce((n,r)=>n+(r.calls?.length??r.calls??0),0),inputTokens:rs.reduce((n,r)=>n+(Array.isArray(r.calls)?r.calls.reduce((a,c)=>a+(c.usage?.inputTokens??0),0):r.usage?.inputTokens??0),0),outputTokens:rs.reduce((n,r)=>n+(Array.isArray(r.calls)?r.calls.reduce((a,c)=>a+(c.usage?.outputTokens??0),0):r.usage?.outputTokens??0),0)}));
const paired={};for(const name of ['paired-stage1','paired-tools','paired-resolver','paired-resolver-stage4','paired-resolver-stage4-missing'])paired[name]=aggregate(JSON.parse(await readFile(`${dir}/${name}.json`,'utf8')));
await writeFile(`${dir}/metrics.json`,JSON.stringify({boundary:'Static producer subset, not a production request or historical growth; counts are characters, not tokens. Paired usage is adapter-reported; raw cache coverage not retained, no cache-benefit claim.',totals,rows,paired},null,2));
console.log(JSON.stringify(totals));
