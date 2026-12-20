import{spawn}from'node:child_process';
const r=new URL('.',import.meta.url).pathname;
const rep=process.argv[3]??'validated';
const jobs=process.argv[2]==='general'?[['verify-general.mts','goal','merge',rep],['verify-general.mts','goal','split',rep],['verify-general.mts','goal','summary',rep],['verify-general.mts','goal','home',rep]]:[['verify-work.mts','replan',rep],['verify-work.mts','recovery',rep],['data-run.mts','Q1-demo','candidate',rep]];
for(const[file,...args]of jobs){const code=await new Promise((resolve,reject)=>{const p=spawn(process.execPath,['--import',r+'loader.mjs',r+file,...args],{cwd:'/tmp',env:process.env,stdio:'inherit'});p.on('error',reject);p.on('exit',resolve);});if(code)throw Error('validation worker failed: '+file+':'+code);}
