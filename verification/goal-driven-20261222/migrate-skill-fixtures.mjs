import {parse} from 'acorn';import{stripTypeScriptTypes}from'node:module';import fs from'node:fs';import path from'node:path';
const root='packages/agentloop/tests';let count=0;
for(const file of fs.readdirSync(root).filter(f=>f.endsWith('.ts')).map(f=>path.join(root,f))){
 const text=fs.readFileSync(file,'utf8');let ast;try{ast=parse(stripTypeScriptTypes(text),{ecmaVersion:'latest',sourceType:'module'});}catch{continue;}const edits=[];
 function visit(n){if(!n||typeof n!=='object')return;if(n.type==='ObjectExpression'){
 const meta=n.properties.find(p=>p.key?.name==='agentLoop'&&p.value?.type==='ObjectExpression');
 const evidence=meta?.value.properties.find(p=>p.key?.name==='producesEvidenceKinds');
 if(evidence&&!n.properties.some(p=>p.key?.name==='executionEntrypoints')){
  const source=meta.value.properties.find(p=>p.key?.name==='sourceKinds'), evidenceText=text.slice(evidence.value.start,evidence.value.end), sourceText=source?text.slice(source.value.start,source.value.end):'[]';
  edits.push([meta.start,meta.start,`executionEntrypoints: [{ schemaVersion: "agentloop.skillExecutors/v2", id: "source", description: "Fixture acquisition operation", command: "node", script: "read.mjs", actions: [{ id: "read", description: "Read the fixture source", inputs: [], args: ["read"], result: "Source evidence", effect: "read", replayPolicy: "safe", sourceKinds: ${sourceText}, producesEvidenceKinds: ${evidenceText} }] }],\n    `]);
  const end=evidence.end+(text[evidence.end]===','?1:0);edits.push([evidence.start,end,'']);
 }
 }for(const value of Object.values(n))if(Array.isArray(value))value.forEach(visit);else if(value&&typeof value==='object')visit(value);}
 visit(ast);if(edits.length){let s=text;for(const[a,b,v]of edits.sort((a,b)=>b[0]-a[0]))s=s.slice(0,a)+v+s.slice(b);fs.writeFileSync(file,s);count++;}
}
console.log({migratedSkillFixtures:count});
