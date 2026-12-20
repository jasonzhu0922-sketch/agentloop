import pathlib, shutil, subprocess, tempfile, json, difflib, hashlib, tarfile
root=pathlib.Path('/Users/zhujun/coding/agentloop'); out=root/'verification/plan-local-decisions-20261214'
old=pathlib.Path('/var/folders/nx/tkxmmzq11cs1r8tm4j48224r0000gn/T/agentloop-installed-source-baseline-vrth3xtr/kernel')
# This frozen source already rebuilt all 534 installed dist members exactly.
base=pathlib.Path(tempfile.mkdtemp(prefix='agentloop-installed-source-baseline-'))/'kernel'
shutil.copytree(old,base,symlinks=True)
src=root/'packages/agentloop'
iso=src
features=[]
for name in ['src/planning/contracts.ts','src/runtime/runtime-clock.ts','src/runtime/run-service.ts','src/runtime/canonical-run-state.ts','src/runtime/canonical-run-state-repository.ts','src/planning/plan-diagnostics.ts','src/runtime/agent-loop.ts','src/runtime/decision-context-transport.ts']:
 a=(old/name).read_text().splitlines(keepends=True); b=(iso/name).read_text().splitlines(keepends=True)
 features.extend(difflib.unified_diff(a,b,fromfile='a/'+name,tofile='b/'+name,n=3))
feature=''.join(features); (out/'feature.patch').write_text(feature)
def command(args,cwd,log):
 r=subprocess.run(args,cwd=cwd,text=True,stdout=subprocess.PIPE,stderr=subprocess.STDOUT)
 (out/log).write_text(r.stdout)
 if r.returncode:raise RuntimeError(log+' failed: '+r.stdout[-2000:])
command(['npm','run','build'],base,'installed-baseline-build.log')
installed=pathlib.Path('/Users/zhujun/coding/data-agent/node_modules/@zhujun/agentloop')
def hashes(folder):return {str(p.relative_to(folder)):hashlib.sha256(p.read_bytes()).hexdigest() for p in folder.rglob('*') if p.is_file()}
basehash=hashes(base/'dist')
with tarfile.open('/Users/zhujun/coding/data-agent/vendor/zhujun-agentloop-0.1.0-local-a6d476ea75dd.tgz') as tf:
 installedhash={m.name[len('package/dist/'):]:hashlib.sha256(tf.extractfile(m).read()).hexdigest() for m in tf.getmembers() if m.isfile() and m.name.startswith('package/dist/')}
unequal=[x for x in sorted(basehash.keys()|installedhash.keys()) if basehash.get(x)!=installedhash.get(x)]
(out/'installed-baseline-rebuild-comparison.json').write_text(json.dumps({'compared':len(basehash),'differences':unequal},indent=2)+'\n')
if unequal:raise RuntimeError('Rebuilt source is not installed baseline: '+str(unequal))
candidate=pathlib.Path(tempfile.mkdtemp(prefix='agentloop-audited-local-decisions-'))/'kernel'
shutil.copytree(base,candidate,symlinks=True)
shutil.rmtree(candidate/'tests');shutil.copytree(src/'tests',candidate/'tests')
r=subprocess.run(['patch','--batch','--fuzz=0','--forward','-p1','-d',str(candidate)],input=feature,text=True,capture_output=True)
if r.returncode:raise RuntimeError(r.stdout+r.stderr)
command(['npm','run','build'],candidate,'audited-candidate-build.log')
command(['npm','pack','--cache','/tmp/npm-cache-agentloop-local-decisions','--pack-destination',str(out)],candidate,'audited-candidate-pack.log')
newhash=hashes(candidate/'dist'); changed=[x for x in sorted(newhash.keys()|basehash.keys()) if newhash.get(x)!=basehash.get(x)]
for label,folder in [('baseline-source',base),('candidate-source',candidate)]:
 with tarfile.open(out/(label+'.tar.gz'),'w:gz') as tf:
  for name in ['src','scripts','tests','package.json','tsconfig.json','README.md','THIRD_PARTY_NOTICES.md']:
   if (folder/name).exists():tf.add(folder/name,arcname='kernel/'+name)
manifest={'baselinePackage':'/Users/zhujun/coding/data-agent/vendor/zhujun-agentloop-0.1.0-local-a6d476ea75dd.tgz','baselinePackageSha256':hashlib.sha256(pathlib.Path('/Users/zhujun/coding/data-agent/vendor/zhujun-agentloop-0.1.0-local-a6d476ea75dd.tgz').read_bytes()).hexdigest(),'baselineSource':str(base),'candidateSource':str(candidate),'baselineRebuildMatchedMembers':len(basehash),'changedCompiledMembers':changed,'candidatePackageSha256':hashlib.sha256((out/'zhujun-agentloop-0.1.0.tgz').read_bytes()).hexdigest(),'featurePatchSha256':hashlib.sha256(feature.encode()).hexdigest(),'candidateMembers':newhash,'sourceFiles':hashes(candidate/'src')}
(out/'audited-candidate-manifest.json').write_text(json.dumps(manifest,indent=2)+'\n')
print(json.dumps({k:v for k,v in manifest.items() if k not in ['candidateMembers','sourceFiles']},indent=2))
