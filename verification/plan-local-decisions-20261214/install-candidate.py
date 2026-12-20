import pathlib,json,subprocess,hashlib,shutil,tarfile,io,os
root=pathlib.Path('/Users/zhujun/coding/agentloop');app=pathlib.Path('/Users/zhujun/coding/data-agent');out=root/'verification/plan-local-decisions-20261214';m=json.loads((out/'audited-candidate-manifest.json').read_text());tgz=out/'zhujun-agentloop-0.1.0.tgz';sha=hashlib.sha256(tgz.read_bytes()).hexdigest();assert sha==m['candidatePackageSha256'];backup=out/('live/pre-install-'+sha[:12]);backup.mkdir(mode=0o700,exist_ok=True)
for f in ['package.json','package-lock.json']:shutil.copy2(app/f,backup/f)
config=[]
for f in ['.env','config/llm-providers.json','data/files/run-settings.json','data/files/connection-settings.json','data/files/mcp-settings.json']:
 p=app/f
 if p.exists():config.append({'path':f,'sha256':hashlib.sha256(p.read_bytes()).hexdigest(),'bytes':p.stat().st_size})
(out/'live/pre-install/config-manifest.json').write_text(json.dumps(config,indent=2)+'\n')
# Preserve existing service logs if they were written to /tmp; do not archive credentials.
logs=[]
for p in pathlib.Path('/private/tmp').iterdir():
 if p.is_file() and p.suffix=='.log' and ('8810' in p.name or p.name in ['data-agent.log','data-agent-local.log','data-agent-local-8810.log']):
  shutil.copy2(p,backup/p.name);logs.append({'name':p.name,'bytes':p.stat().st_size,'sha256':hashlib.sha256(p.read_bytes()).hexdigest()})
(out/'live/pre-install/previous-service-logs.json').write_text(json.dumps({'found':logs,'note':'No fabricated prior startup proof when no old log exists.'},indent=2)+'\n')
name='zhujun-agentloop-0.1.0-local-decisions-'+sha[:12]+'.tgz';shutil.copy2(tgz,app/'vendor'/name)
r=subprocess.run(['npm','install','--offline','--ignore-scripts','--no-audit','--no-fund','--cache','/tmp/npm-cache-agentloop-local-decisions','./vendor/'+name],cwd=app,text=True,stdout=subprocess.PIPE,stderr=subprocess.STDOUT);(out/'live/install.log').write_text(r.stdout)
if r.returncode:raise RuntimeError(r.stdout[-1600:])
differences=[];count=0
with tarfile.open(tgz) as tf:
 for member in tf.getmembers():
  if not member.isfile():continue
  rel=pathlib.PurePosixPath(member.name).relative_to('package');p=app/'node_modules/@zhujun/agentloop'/rel
  count+=1
  if not p.exists() or hashlib.sha256(p.read_bytes()).digest()!=hashlib.sha256(tf.extractfile(member).read()).digest():differences.append(str(rel))
assert not differences,differences
r=subprocess.run(['npm','run','typecheck'],cwd=app,text=True,stdout=subprocess.PIPE,stderr=subprocess.STDOUT);(out/'live/installed-typecheck.log').write_text(r.stdout)
proof={'candidateSha256':sha,'dependency':json.loads((app/'package.json').read_text())['dependencies']['@zhujun/agentloop'],'lockfileSha256':hashlib.sha256((app/'package-lock.json').read_bytes()).hexdigest(),'installedMembersCompared':count,'differences':differences,'typecheckExitCode':r.returncode}
(out/'live/install-proof.json').write_text(json.dumps(proof,indent=2)+'\n');print(json.dumps(proof,indent=2));assert r.returncode==0
