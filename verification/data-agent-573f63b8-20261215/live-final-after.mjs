import{readFile}from'node:fs/promises';import{spawn}from'node:child_process';import{fileURLToPath}from'node:url';const base=fileURLToPath(new URL('./',import.meta.url));
for(const[kind,count]of[['full-verified',6],['fixed-full',2]])while(true){try{if(JSON.parse(await readFile(base+'live-'+kind+'/summary.json')).length===count)break}catch{}await new Promise(r=>setTimeout(r,1000))}
for(const kind of['final-B','final-A','final-counter'])await new Promise(resolve=>{const p=spawn(process.execPath,[base+'live-final-driver.mjs',kind],{stdio:'inherit'});p.on('exit',resolve)});
