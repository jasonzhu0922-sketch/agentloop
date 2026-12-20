import ts from "typescript";
import fs from "node:fs";
const files = ["runtime-clock","rolling-temporal-contract","temporal-first-choice","resolver-field-continuity","conversation-reconstruction","resolver-decision-replacement","temporal-expression-repair","literal-temporal-replan"].map(n=>"packages/agentloop/tests/"+n+".test.ts");
for (const path of files) {
 const text=fs.readFileSync(path,"utf8"), ast=ts.createSourceFile(path,text,ts.ScriptTarget.Latest,true); const edits=[];
 function visit(node) {
  if(ts.isPropertyAssignment(node) && node.name.getText(ast)==="temporalScope") {
   let p=node.parent, model=false;
   while(p) { if(ts.isPropertyAssignment(p) && p.name.getText(ast)==="modelFactory") model=true; p=p.parent; }
   if(model) {
    const expr=ts.isObjectLiteralExpression(node.initializer)?node.initializer.properties.find(p=>ts.isPropertyAssignment(p)&&p.name.getText(ast)==="expression")?.initializer.getText(ast):undefined;
    const q=expr??"("+node.initializer.getText(ast)+").expression";
    edits.push({start:node.getStart(ast),end:node.getEnd(),text:"timeRequirements: [{ kind: 'interval', expression: "+q+" }]"});
   }
  }
  ts.forEachChild(node,visit);
 } visit(ast);
 let next=text;for(const e of edits.sort((a,b)=>b.start-a.start))next=next.slice(0,e.start)+e.text+next.slice(e.end);
 fs.writeFileSync(path,next);process.stdout.write(path+" "+edits.length+"\n");
}
