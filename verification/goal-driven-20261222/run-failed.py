from pathlib import Path
import subprocess
import re
import json
root=Path('verification/goal-driven-20261222')
files=sorted(set(re.findall(r'^test at (packages/agentloop/tests/[^:]+):', (root/'kernel-all-first.log').read_text(), re.M)))
results=[]
for file in files:
    target=root/('retry-'+Path(file).stem+'.log')
    with target.open('w') as log:
        done=subprocess.run(['node','--test',file],stdout=log,stderr=subprocess.STDOUT)
    text=target.read_text()
    results.append({'file':file,'exitCode':done.returncode,'failed':re.findall(r'^✖ (.+)',text,re.M)[:12]})
    (root/'retry-results.json').write_text(json.dumps(results,ensure_ascii=False,indent=2)+'\n')
    print(json.dumps(results[-1],ensure_ascii=False),flush=True)
