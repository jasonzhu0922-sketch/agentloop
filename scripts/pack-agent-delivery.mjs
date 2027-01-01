import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname,'..');
if (!process.argv[2]) throw Error('Specify an unused destination directory');
const dest = resolve(process.argv[2]);
const run = (file,args) => execFileSync(file,args,{cwd:root,encoding:'utf8'}).trim();
const sourceCommit = run('git',['rev-parse','HEAD']);
const packages = [];
const names = ['agentloop','agentloop-resolver-default','agentloop-planner-default','agentloop-skills','agentloop-agent'];
if (run('git',['status','--porcelain','--',...names.map(name=>'packages/'+name),'package-lock.json','package.json']))
  throw Error('Commit package sources before producing a versioned delivery');
await mkdir(dest,{mode:0o700});
for (const name of names) {
  run('npm',['run','build','--workspace','@zhujun/'+name]);
  const [tar] = JSON.parse(run('npm',['pack','./packages/'+name,'--json','--ignore-scripts','--pack-destination',dest]));
  const sha256 = createHash('sha256').update(await readFile(join(dest,tar.filename))).digest('hex');
  packages.push({name:tar.name,version:tar.version,file:tar.filename,sha256,sourceCommit});
}
await writeFile(join(dest,'delivery.json'),JSON.stringify({schema:'data-agent.agentloop-delivery/v1',sourceCommit,packages},null,2)+'\n',{flag:'wx'});
console.log(sourceCommit,dest);
