import{readFile}from'node:fs/promises';import{spawn}from'node:child_process';import{fileURLToPath}from'node:url';const base=fileURLToPath(new URL('./',import.meta.url));
for(const[kind,count]of[['final-B',6],['final-A',2],['final-counter',4]])while(true){try{if(JSON.parse(await readFile(base+'live-'+kind+'/summary.json')).length===count)break}catch{}await new Promise(r=>setTimeout(r,1000))}
for(const kind of['v3-B','v3-A'])await new Promise(resolve=>{const p=spawn(process.execPath,[base+'live-v3-driver.mjs',kind],{stdio:'inherit'});p.on('exit',resolve)});
