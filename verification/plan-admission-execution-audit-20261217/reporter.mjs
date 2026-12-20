function brief(error) {
 if (!error) return undefined;
 return { name:error.name,code:error.code,failureType:error.failureType,message:String(error.message??'').slice(0,600),
   stack:String(error.stack??'').split('\n').slice(0,6).join('\n'),cause:error.cause?{name:error.cause.name,code:error.cause.code,message:String(error.cause.message??'').slice(0,600)}:undefined };
}
export default async function* report(source) {
 for await (const event of source) {
  if (event.type==='test:fail') { const {file,line,column,name,nesting,testNumber,details}=event.data;
   yield JSON.stringify({type:event.type,file,line,column,name,nesting,testNumber,details:{type:details?.type,error:brief(details?.error)}})+'\n';
  } else if (event.type==='test:summary') yield JSON.stringify(event)+'\n';
  else if (event.type==='test:stderr') yield JSON.stringify({type:event.type,file:event.data.file,message:String(event.data.message??'').slice(0,1600)})+'\n';
 }
}
