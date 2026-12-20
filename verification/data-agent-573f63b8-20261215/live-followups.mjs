import{readFile}from'node:fs/promises';import{spawn}from'node:child_process';import{fileURLToPath}from'node:url';
const base=fileURLToPath(new URL('./',import.meta.url));
while(true){try{if(JSON.parse(await readFile(base+'live-full/summary.json','utf8')).length===6)break}catch{}await new Promise(r=>setTimeout(r,1000))}
for(const kind of['correction','countercases','fixed-full'])await new Promise(resolve=>{const p=spawn(process.execPath,[base+'live-driver.mjs',kind],{stdio:'inherit'});p.on('exit',resolve)});
