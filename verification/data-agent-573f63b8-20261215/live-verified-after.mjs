import{readFile}from'node:fs/promises';import{spawn}from'node:child_process';import{fileURLToPath}from'node:url';const base=fileURLToPath(new URL('./',import.meta.url));
for(const[kind,count]of[['full',6],['correction',6],['countercases',10]])while(true){try{if(JSON.parse(await readFile(base+'live-'+kind+'/summary.json')).length===count)break}catch{}await new Promise(r=>setTimeout(r,1000))}
for(const kind of['full-verified','fixed-full'])await new Promise(resolve=>{const p=spawn(process.execPath,[base+'live-driver.mjs',kind],{stdio:'inherit'});p.on('exit',resolve)});
