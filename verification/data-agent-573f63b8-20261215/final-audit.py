from pathlib import Path
import hashlib,json,tarfile,shutil,difflib
p=Path(__file__).resolve().parent
h=lambda b:hashlib.sha256(b).hexdigest()
manifest=json.loads((p/'candidate-v3-manifest.json').read_text())
base=p/'baseline/package';candidate=p/'candidate-v3/package'
files=lambda root:{str(f.relative_to(root)):h(f.read_bytes()) for f in root.rglob('*') if f.is_file()}
b,c=files(base),files(candidate)
changed=sorted(k for k in b.keys()|c.keys() if b.get(k)!=c.get(k))
assert changed==sorted(manifest['changedMembers']) and c==manifest['memberHashes']
tgz=p/'candidate-v3/zhujun-agentloop-0.1.0.tgz';sha=h(tgz.read_bytes())
with tarfile.open(tgz) as t: members={x.name.removeprefix('package/'):h(t.extractfile(x).read()) for x in t.getmembers() if x.isfile()}
assert members==c
friendly=p/'candidate-v3'/f'zhujun-agentloop-0.1.0-temporal-first-choice-{sha[:12]}.tgz'
shutil.copyfile(tgz,friendly)
source={};before={};patch=[];baseline_rebuild={}
for name,expected in manifest['sourceHashes'].items():
 final=(p/f'build-v3/src/runtime/{name}.ts').read_bytes();assert h(final)==expected
 initial=(p/f'{name}.before.ts').read_bytes();source[name]=h(final);before[name]=h(initial)
 finaldir=p/'final-source';finaldir.mkdir(exist_ok=True);(finaldir/f'{name}.ts').write_bytes(final)
 patch.extend(difflib.unified_diff(initial.decode().splitlines(True),final.decode().splitlines(True),fromfile=f'a/packages/agentloop/src/runtime/{name}.ts',tofile=f'b/packages/agentloop/src/runtime/{name}.ts'))
 for ext in ['js','d.ts']:
  key=f'dist/runtime/{name}.{ext}'
  baseline_rebuild[key]=h((p/f'build-before/{key}').read_bytes())==b[key]
(p/'source-increment.patch').write_text(''.join(patch))
assert all(baseline_rebuild.values())
workspace={name:h((p.parent.parent/f'packages/agentloop/src/runtime/{name}.ts').read_bytes()) for name in source}
installed=Path('/Users/zhujun/coding/data-agent/node_modules/@zhujun/agentloop/dist/runtime/runtime-clock.js')
out={'status':'candidate-not-accepted','package':str(friendly),'sha256':sha,'memberCount':len(c),'baselineMemberCount':len(b),'changedMembers':changed,'unchangedMembers':len(c)-len(changed),'tarMatchesCandidateTree':True,'candidateMatchesManifest':True,'baselineRebuildMatches':baseline_rebuild,'frozenSourceHashes':source,'initialSourceHashes':before,'currentWorkspaceHashes':workspace,'workspaceMatchesFrozenSource':{n:workspace[n]==source[n] for n in source},'installedClockObservedNowSha256':h(installed.read_bytes()),'installedClockEqualsFrozenBaseline':h(installed.read_bytes())==b['dist/runtime/runtime-clock.js'],'installedByThisTask':False,'serviceRestartedByThisTask':False,'publishedByThisTask':False}
(p/'delivery-manifest.json').write_text(json.dumps(out,ensure_ascii=False,indent=2))
print(json.dumps({k:v for k,v in out.items() if k not in ['baselineRebuildMatches','frozenSourceHashes','initialSourceHashes','currentWorkspaceHashes']},ensure_ascii=False))
