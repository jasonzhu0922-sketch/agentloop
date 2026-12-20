import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ComputerExecutor } from '../../packages/agentloop/src/computer/computer-executor.ts';
import { AppDatabase } from '../../packages/agentloop/src/storage/database.ts';
import { SourceRepository } from '../../packages/agentloop/src/storage/repositories/source-repository.ts';
import { RuntimeResultRepository } from '../../packages/agentloop/src/runtime/runtime-result-repository.ts';
import { createCoreTools } from '../../packages/agentloop/src/tools/compose.ts';
import { createWebTools } from '../../packages/agentloop/src/tools/web-tools.ts';
import { createVisibleDirectoryTools } from '../../packages/agentloop/src/tools/visible-directory-tools.ts';
import { createSourceTools } from '../../packages/agentloop/src/tools/source-tools.ts';
import { createSkillLoader } from '../../packages/agentloop/src/tools/skill-loader.ts';
import { createMemoryRecallTool } from '../../packages/agentloop/src/tools/memory-recall-tool.ts';
import { ConversationHistoryDiscovery } from '../../packages/agentloop/src/runtime/conversation-history-discovery.ts';
import { PLANNING_INPUT_TOOL, INTENT_INPUT_TOOL } from '../../packages/agentloop/src/planning/planning-input.ts';
import { RESOLVER_CORRECTION_TOOL } from '../../packages/agentloop/src/runtime/resolver-repair.ts';
const root = await mkdtemp(join(tmpdir(), 'tool-contract-inventory-')), db = new AppDatabase(':memory:');
try {
 const discovery = new ConversationHistoryDiscovery({runId:'consumer',conversationId:'conversation',runIds:['previous'],workset:{schema:'conversation.workset/v1',conversationId:'conversation',runCount:1,priorRuns:[{runId:'previous',input:'previous work',status:'completed'}],planCursors:[],failedBoundaries:[],reusableArtifacts:[],resultCards:[],recommendedCapabilities:{skillIds:[],capabilityIds:[]}},assertScope:async()=>{},updated:async()=>{},load:async()=>undefined,read:async()=>undefined,search:{search:async()=>({hits:[],queryTerms:1,coverage:{},unavailable:0,totalIndexedMatches:0,nextSearch:null})}});
 const driver = process.argv.includes('--extended') ? Object.fromEntries(['snapshot','click','typeText','pressKey','navigate'].map(name=>[name,async()=>{throw Error('Inventory never executes the GUI driver');}])) : undefined;
 const tools=[...createCoreTools({executor:new ComputerExecutor(root),driver,results:new RuntimeResultRepository(db),executionInsights:true}),...(process.argv.includes('--extended') ? createWebTools() : []),...createVisibleDirectoryTools(),...createSourceTools(new SourceRepository(db)),createSkillLoader([]),createMemoryRecallTool({},async()=>{}),discovery.tool(),discovery.searchTool(),PLANNING_INPUT_TOOL,INTENT_INPUT_TOOL,RESOLVER_CORRECTION_TOOL];
 const definitions=tools.map((t,index)=>({name:t.name,instance:index,description:t.description,inputSchema:t.inputSchema,...(t.strict===undefined?{}:{strict:t.strict})}));
 const schemas=definitions.map(t=>({name:t.name,instance:t.instance,inputSchema:t.inputSchema}));
 const report={boundary:'Synthetic producer inventory, not a real per-request tool set. MCP schemas are not synthesized.',count:definitions.length,descriptionCharacters:definitions.reduce((n,t)=>n+t.description.length,0),schemaCharacters:schemas.reduce((n,t)=>n+JSON.stringify(t.inputSchema).length,0),totalCharacters:JSON.stringify(definitions).length,definitions};
 await writeFile(process.argv[2],JSON.stringify(report,null,2)); console.log(JSON.stringify({count:report.count,descriptionCharacters:report.descriptionCharacters,schemaCharacters:report.schemaCharacters,totalCharacters:report.totalCharacters}));
} finally {db.close();await rm(root,{recursive:true,force:true});}
