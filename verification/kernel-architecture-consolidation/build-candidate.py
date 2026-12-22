from pathlib import Path
import tempfile
import shutil
import subprocess
import json
repo=Path.cwd(); evidence=repo/'verification/kernel-architecture-consolidation'; candidate=Path(tempfile.mkdtemp(prefix='agentloop-architecture-candidate-'))
(evidence/'candidate-path.txt').write_text(str(candidate)+'\n')
ignore=shutil.ignore_patterns('node_modules','dist','__pycache__','verification','.DS_Store','*.zip','*.tgz')
for folder in ['packages']:
    shutil.copytree(repo/folder,candidate/folder,ignore=ignore)
for name in ['agentloop-multi-runtime','agentloop-desktop']:
    source=repo/'apps'/name; target=candidate/'apps'/name; target.mkdir(parents=True)
    for part in ['src','tests','agents','web','scripts','distribution','package.json','tsconfig.json','tsconfig.test.json','tsconfig.build.json','requirements.txt']:
        item=source/part
        if item.is_dir():shutil.copytree(item,target/part,ignore=ignore)
        elif item.exists():shutil.copy2(item,target/part)
for part in ['package.json','package-lock.json','tsconfig.json']:
    if(repo/part).exists():shutil.copy2(repo/part,candidate/part)
modules=candidate/'node_modules';modules.mkdir()
for item in (repo/'node_modules').iterdir():
    if item.name not in ['@zhujun','agentloop-multi-runtime','agentloop-desktop']:(modules/item.name).symlink_to(item,target_is_directory=item.is_dir())
(modules/'@zhujun').mkdir()
for item in (candidate/'packages').iterdir():
    if not(item/'package.json').exists():continue
    name=json.loads((item/'package.json').read_text())['name']
    link=modules/name;link.parent.mkdir(exist_ok=True,parents=True)
    if link.is_symlink():link.unlink()
    if not link.exists():link.symlink_to(item,target_is_directory=True)
for name in ['agentloop-multi-runtime','agentloop-desktop']:(modules/name).symlink_to(candidate/'apps'/name,target_is_directory=True)
results=[]
order=['agentloop','agentloop-resolver-default','agentloop-planner-default','agentloop-identity','agentloop-artifact-preview','agentloop-skills','agentloop-plan-template','agentloop-memory','connector-sdk','connector-feishu','connector-126-mail','connector-wps','agentloop-local-runtime']
for name in order:
    with(evidence/f'build-{name}.log').open('w')as log:
        done=subprocess.run(['npm','run','build'],cwd=candidate/'packages'/name,stdout=log,stderr=subprocess.STDOUT)
    results.append({'check':'build-'+name,'exitCode':done.returncode})
    (evidence/'build-results.json').write_text(json.dumps(results,indent=2)+'\n');print(json.dumps(results[-1]),flush=True)
    if done.returncode:break
print(str(candidate),flush=True)
