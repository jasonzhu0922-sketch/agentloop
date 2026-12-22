import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { SettingsService } from '/Users/zhujun/coding/data-agent/src/settings.ts';
import { ModelSettings } from '/Users/zhujun/coding/data-agent/src/model-settings.ts';
import { SharedPython } from '/Users/zhujun/coding/data-agent/src/shared-python.ts';
const app='/Users/zhujun/coding/data-agent';
const models=await new ModelSettings(resolve(app,'config/llm-providers.json')).load();
const python=new SharedPython(process.env.DATA_AGENT_PYTHON??'python3');
const result=await new SettingsService(models,{python,skillRoot:resolve('/Users/zhujun/coding/agentloop/verification/goal-execution-live-paired-20261216/frozen/data-skill'),connectionFile:resolve(app,'data/files/connection-settings.json')}).scenarios();
console.log(JSON.stringify({modelKey:models.defaultModelKey,model:models.publicConfig().models.find(m=>m.key===models.defaultModelKey)?.providerModel,scenarios:result.map(s=>({id:s.id,name:s.name}))}));

await python.close();
