import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const exec = promisify(execFile);

test('container deployment isolates file mounts, environment, network and resource limits', { skip: process.env.AGENT_PLATFORM_CONTAINER_TEST !== '1' }, async () => {
  const parent = process.env.AGENT_PLATFORM_CONTAINER_ROOT || tmpdir(); await mkdir(parent,{recursive:true});
  const root = await mkdtemp(join(parent, 'platform-container-'));
  const image = process.env.AGENT_PLATFORM_TEST_IMAGE || 'node:26-bookworm';
  try {
    for (const agent of ['report','hr']) { await mkdir(join(root,agent)); await writeFile(join(root,agent,'synthetic-scope.txt'),agent); }
    const results = await Promise.all(['report','hr'].map(async agent => {
      const code = `const fs=require('fs'),net=require('net');if(fs.readFileSync('/state/synthetic-scope.txt','utf8')!==${JSON.stringify(agent)})process.exit(1);if(process.env.OTHER_AGENT_CREDENTIAL||fs.existsSync('/other-state'))process.exit(2);try{fs.writeFileSync('/forbidden','x');process.exit(3)}catch{};const s=net.connect({host:'1.1.1.1',port:443});s.on('connect',()=>process.exit(4));s.on('error',()=>{console.log(JSON.stringify({agent:${JSON.stringify(agent)},uid:process.getuid(),rootReadOnly:true,otherMountAbsent:true,networkDenied:true,memory:fs.readFileSync('/sys/fs/cgroup/memory.max','utf8').trim(),pids:fs.readFileSync('/sys/fs/cgroup/pids.max','utf8').trim()}));});s.setTimeout(1000,()=>s.destroy(new Error('denied')));`;
      const result = await exec('docker',['run','--rm','--network','none','--read-only','--user','65534:65534','--cap-drop','ALL','--security-opt','no-new-privileges:true','--pids-limit','64','--memory','128m','--cpus','0.5','--mount',`type=bind,src=${join(root,agent)},dst=/state,readonly`,'--tmpfs','/tmp:rw,noexec,nosuid,size=16m',image,'node','-e',code],{timeout:30000});
      const observed=JSON.parse(result.stdout); assert.equal(observed.uid,65534);assert.equal(observed.memory,'134217728');assert.equal(observed.pids,'64');return observed;
    }));
    assert.equal(results.length,2);
  } finally { await rm(root,{recursive:true,force:true}); }
});
