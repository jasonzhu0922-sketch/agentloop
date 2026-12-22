from pathlib import Path
import shutil
import subprocess
import json
import os
os.environ["REPORT_MODULE_PYTHON"]=str(Path.cwd()/"apps/agentloop-multi-runtime/data/report-runtime-python/bin/python")
repo=Path.cwd(); evidence=repo/'verification/kernel-consolidation-followup'; candidate=Path((evidence/'candidate-path.txt').read_text().strip())
ignore=shutil.ignore_patterns('node_modules','dist','__pycache__','verification','.DS_Store','*.zip','*.tgz')
for package in (repo/'packages').iterdir():
    if(package/'package.json').exists():shutil.copytree(package,candidate/'packages'/package.name,dirs_exist_ok=True,ignore=ignore)
for app in ['agentloop-multi-runtime','agentloop-desktop']:
    for part in ['src','tests','agents','scripts']:
        source=repo/'apps'/app/part
        if source.exists():shutil.copytree(source,candidate/'apps'/app/part,dirs_exist_ok=True,ignore=ignore)
# Copy only source and the declared test configurations. Never copy runtime
# databases, credentials or environment files into the candidate.
multi=candidate/'apps/agentloop-multi-runtime'
(multi/'.private-agent-modules').mkdir(exist_ok=True)
(multi/'config').mkdir(exist_ok=True)
for part in ['compose.yaml','.env.docker.tidb.example','config/mcp-servers.example.json']:
    shutil.copy2(repo/'apps/agentloop-multi-runtime'/part,multi/part)
for part in ['src','package.json','tsconfig.json']:
    source=repo/'apps/agentloop-account-service'/part
    target=candidate/'apps/agentloop-account-service'/part
    target.parent.mkdir(parents=True,exist_ok=True)
    if source.is_dir():shutil.copytree(source,target,dirs_exist_ok=True,ignore=ignore)
    elif source.exists():shutil.copy2(source,target)
results=[]
def run(name,args,cwd):
    with(evidence/(name+'.log')).open('w')as log:done=subprocess.run(args,cwd=cwd,stdout=log,stderr=subprocess.STDOUT)
    result={'check':name,'exitCode':done.returncode};results.append(result);(evidence/'consumer-results.json').write_text(json.dumps(results,indent=2)+'\n');print(json.dumps(result),flush=True);return done.returncode
for name in ['agentloop','agentloop-resolver-default','agentloop-planner-default','agentloop-local-runtime']:
    if run('final-build-'+name,['npm','run','build'],candidate/'packages'/name):raise SystemExit(1)
for name in ['agentloop-resolver-default','agentloop-planner-default','agentloop-plan-template','agentloop-memory','agentloop-local-runtime']:
    folder=candidate/'packages'/name
    run('tests-'+name,['node','--test','--test-isolation=process',*[str(p)for p in (folder/'tests').glob('*.test.ts')]],folder)
run('types-desktop',['node',str(repo/'node_modules/typescript/bin/tsc'),'--noEmit','-p','tsconfig.json'],candidate/'apps/agentloop-desktop')
folder=candidate/'apps/agentloop-desktop';run('tests-desktop',['node','--test','--test-isolation=process',*[str(p)for p in (folder/'tests').iterdir()if p.name.endswith(('.test.ts','.test.mjs'))]],folder)
run('types-multi',['node',str(repo/'node_modules/typescript/bin/tsc'),'--noEmit','-p','tsconfig.json'],candidate/'apps/agentloop-multi-runtime')
folder=candidate/'apps/agentloop-multi-runtime';names=['account-export-delivery.test.ts','agent-module-contract.test.ts','report-agent-module.test.ts','report-planning-method.test.ts','report-planning-replay.test.ts','report-skill-dependencies.test.ts','report-continuation.test.mjs','report-data-mcp-runtime.test.ts','prompt-prefix-proxy.test.ts','module-package.test.ts','cloud-task-tool-authorization.test.ts']
run('tests-multi-report',['node','--test','--test-isolation=process',*[str(folder/'tests'/name)for name in names]],folder)
run('tests-multi-standard',['npm','run','test:contracts'],folder)
