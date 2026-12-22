
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
repo=Path.cwd()
evidence=repo/'verification/kernel-architecture-consolidation'
candidate=Path((evidence/'candidate-path.txt').read_text().strip())
source=repo.parent/'data-agent'
results=[]
with tempfile.TemporaryDirectory(prefix='agentloop-data-agent-consumer-') as temp:
    copy=Path(temp)
    modules=copy/'node_modules'
    modules.mkdir()
    (modules/'@zhujun').mkdir()
    for part in ('src','tests'):
        shutil.copytree(source/part,copy/part,ignore=shutil.ignore_patterns('node_modules','.env','*.sqlite','__pycache__'))
    for part in ('package.json','tsconfig.json'):
        shutil.copy2(source/part,copy/part)
    for entry in (source/'node_modules').iterdir():
        if entry.name!='@zhujun':
            (modules/entry.name).symlink_to(entry, target_is_directory=entry.is_dir())
    for package in (source/'node_modules/@zhujun').iterdir():
        if package.name != 'agentloop':
            (modules/'@zhujun'/package.name).symlink_to(package,target_is_directory=True)
    link=modules/'@zhujun'/'agentloop'
    for label, package in [('pinned',source/'node_modules/@zhujun/agentloop'),('candidate',candidate/'packages/agentloop')]:
        link.symlink_to(package,target_is_directory=True)
        log=evidence/f'data-agent-{label}.log'
        with log.open('w') as handle:
            result=subprocess.run(['node',str(repo/'node_modules/typescript/bin/tsc'),'--noEmit','-p','tsconfig.json'],cwd=copy,stdout=handle,stderr=subprocess.STDOUT)
        results.append({'build':label,'exitCode':result.returncode,'diagnostics':sum('error TS' in line for line in log.read_text().splitlines())})
        link.unlink()
(evidence/'data-agent-results.json').write_text(json.dumps(results,indent=2)+'\n')
print(json.dumps(results))
