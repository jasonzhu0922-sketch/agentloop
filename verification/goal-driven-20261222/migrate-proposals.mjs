import {parse} from 'acorn';
import {stripTypeScriptTypes} from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
function walk(dir) { return fs.readdirSync(dir, {withFileTypes:true}).flatMap(e => ['node_modules','dist','verification','assets','release','data'].includes(e.name) ? [] : e.isDirectory() ? walk(path.join(dir,e.name)) : /\.(ts|mjs)$/.test(e.name) ? [path.join(dir,e.name)] : []); }
let count=0, skipped=[];
for(const file of [...walk('packages'),...walk('apps')]) {
 const text=fs.readFileSync(file,'utf8');let ast;
 try {ast=parse(file.endsWith('.ts')?stripTypeScriptTypes(text):text,{ecmaVersion:'latest',sourceType:'module'});} catch(e){skipped.push({file,error:e.message});continue;}
 const edits=[];
 function visit(n, parent) {
  if(!n||typeof n!=='object')return;
  if(n.type==='ObjectExpression') {
   const names=n.properties.map(p=>p.key?.name??p.key?.value);
   if(names.includes('deliverables') && (!names.includes('schema') && !names.includes('requiresExecution') && (parent?.type==='Property' && parent.key?.name==='taskIntent' || n.properties.every(p=>p.type==='SpreadElement'?['file','proposal','selection'].includes(p.argument?.name):['deliverables','conversationOutputs','operation'].includes(p.key?.name??p.key?.value))))) {
    const p=n.properties.find(p=>(p.key?.name??p.key?.value)==='deliverables');
    edits.push([p.key.start,p.key.end,p.shorthand?'fileRequests: deliverables':'fileRequests']);
   }
   const kind=n.properties.find(p=>p.key?.name==='kind');
   if(['amend','progress_question','clarify','cancel'].includes(kind?.value?.value)) {
    for(const [i,p] of n.properties.entries()) if(['taskIntent','effectiveGoal','userConstraints'].includes(p.key?.name) && p.value?.type==='Literal' && p.value.value===null) {
     const next=n.properties[i+1];edits.push([p.start,next?next.start:p.end+(text[p.end]===','?1:0),'']);
    }
   }
  }
  for(const value of Object.values(n)) if(Array.isArray(value))value.forEach(child=>visit(child,n));else if(value&&typeof value==='object')visit(value,n);
 }
 visit(ast);
 if(edits.length) {let result=text;for(const [a,b,v] of edits.sort((a,b)=>b[0]-a[0])) result=result.slice(0,a)+v+result.slice(b);fs.writeFileSync(file,result);count++;}
}
console.log(JSON.stringify({migratedFiles:count,skipped}));
