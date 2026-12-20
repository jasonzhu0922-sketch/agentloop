import {spawn} from 'node:child_process';
const root=new URL('.',import.meta.url).pathname;
const cases=process.argv.slice(2).map(value=>value.split(':'));
for(const [arm,id,rep='after'] of cases){
 const exit=await new Promise((resolve,reject)=>{const child=spawn(process.execPath,['--import',root+'loader.mjs',root+'verify.mts',arm,id,rep],
  {cwd:'/tmp',env:{...process.env,VALIDATION_SNAPSHOT:process.env.VALIDATION_SNAPSHOT??'after'},stdio:'inherit'});child.on('error',reject);child.on('exit',resolve);});
 if(exit!==0)throw Error(`Runner failed: ${arm}/${id}/${rep} (${exit})`);
}
