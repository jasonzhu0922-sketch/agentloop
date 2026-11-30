import { readFile, writeFile, mkdir, cp, readdir, stat, chmod } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { inspectSkillPackage, readSkillExecutionManifest } from '../packages/agentloop/dist/index.js';
import { migrateManifestV2 } from './migrate-skill-executors-v2.mjs';
const output='outputs/desktop-manifest-v2-20261127';
const plan=JSON.parse(await readFile(join(output,'migration-plan.json'),'utf8'));
const records=[];
for(const item of plan){
 const target=join(output,'migrated-skills',`${item.name}-${item.oldHash.slice(0,12)}`);
 try{await stat(target)}catch{await mkdir(target,{recursive:true});await cp(item.source,target,{recursive:true});}
 const original=JSON.parse(await readFile(join(item.source,'agentloop.executors.json'),'utf8'));
 const {manifest,variants}=migrateManifestV2(original);
 await chmod(join(target,'agentloop.executors.json'),0o644);
 await writeFile(join(target,'agentloop.executors.json'),JSON.stringify(manifest,null,2)+String.fromCharCode(10));
 let declarationSource='package';
 if(!item.hasDeclaration){
  const db=new DatabaseSync(join(item.accountDirectory,'supervisor.db'),{readOnly:true});
  try {
   const columns=db.prepare('PRAGMA table_info(local_skill_metadata_revisions)').all().map(x=>x.name);
   const rows=db.prepare("SELECT * FROM local_skill_metadata_revisions WHERE status='active' AND package_id IN (SELECT package_id FROM local_skill_packages WHERE storage_key=?)").all('uploaded-'+item.oldHash);
   if(rows.length!==1)throw new Error('active_declaration_not_unique:'+item.name);
   const key=columns.find(k=>k==='declaration_json');
   if(!key)throw new Error('declaration_column_unknown:'+columns.join(','));
   const declaration=JSON.parse(rows[0][key]);
   await writeFile(join(target,'agentloop.skill.json'),JSON.stringify(declaration,null,2)+String.fromCharCode(10));
   declarationSource='preserved-active-user-metadata';
  }finally{db.close();}
 }
 const inspection=await inspectSkillPackage(target);const executors=await readSkillExecutionManifest(target);
 records.push({...item,target,newHash:inspection.packageHash,declarationSource,variants,actionCount:executors.reduce((n,e)=>n+e.actions.length,0)});
}
await writeFile(join(output,'staged-user-skills.json'),JSON.stringify(records,null,2)+String.fromCharCode(10));
console.log(JSON.stringify(records.map(({channel,name,oldHash,newHash,actionCount,declarationSource})=>({channel,name,oldHash,newHash,actionCount,declarationSource})),null,2));
