from pathlib import Path
import json, difflib, hashlib, re
v=Path(__file__).resolve().parent; root=v.parent.parent
before=json.loads((v/'tools-full-before.json').read_text());after=json.loads((v/'tools-full-final.json').read_text())
def schema(x):
    if isinstance(x,list):return [schema(a) for a in x]
    if not isinstance(x,dict):return x
    out={}
    for k,value in x.items():
        if k=='description' and isinstance(value,str):continue
        if k=='type' and value=='string' and isinstance(x.get('enum'),list) and x['enum'] and all(isinstance(a,str) for a in x['enum']):continue
        if k in ['const','enum','default','examples']:out[k]=value
        elif k in ['properties','$defs','definitions','patternProperties']:out[k]={name:schema(s) for name,s in value.items()}
        else:out[k]=schema(value)
    return out
assert len(before['definitions'])==len(after['definitions'])
for b,a in zip(before['definitions'],after['definitions']):
    assert b['name']==a['name']
    assert schema(b['inputSchema'])==schema(a['inputSchema']),a['name']
    assert b.get('strict')==a.get('strict')
wire_before=json.loads((v/'wire-before.json').read_text());wire_after=json.loads((v/'wire-final.json').read_text())
wire=[]
for b,a in zip(wire_before,wire_after):
    assert (b['protocol'],b['layout'],b['history'])==(a['protocol'],a['layout'],a['history'])
    assert a['roles']==b['roles'] and a['toolSchemaHash']==b['toolSchemaHash']
    assert not a['runtimeLayoutLeaked']
    wire.append({k:a[k] for k in ['protocol','layout','history']}|{'characterDelta':a['requestCharacters']-b['requestCharacters'],'rolesAndSchemaPreserved':True})
def tests(file):
    s=(v/file).read_text();head=s.split('✖ failing tests:')[0]
    return {'counts':{k:int(re.search(r'^ℹ '+k+r' (\d+)',s,re.M)[1]) for k in ['tests','pass','fail']},
            'failures':[re.sub(r' \([0-9.]+ms\)$','',l[2:]) for l in head.splitlines() if l.startswith('✖ ')]}
baseline=tests('baseline-reviewed.log');current=tests('tool-regression-reviewed.log')
patch=[];files={};filters={}
for saved in sorted((v/'before').rglob('*')):
    if not saved.is_file():continue
    rel=saved.relative_to(v/'before');p=root/rel
    lines=list(difflib.unified_diff(saved.read_text().splitlines(keepends=True),p.read_text().splitlines(keepends=True),fromfile='a/'+str(rel),tofile='b/'+str(rel),n=3))
    groups=[]
    for l in lines[2:]:
        if l.startswith('@@'):groups.append([])
        groups[-1].append(l)
    keep=groups
    if str(rel).endswith('runtime/run-service.ts'):
        keep=[g for g in groups if any(s in ''.join(g) for s in ['resolver.history','For a request using historical work'])]
    elif str(rel).endswith('tools/tool-registry.ts'):
        keep=[g for g in groups if any(s in ''.join(l for l in g if l.startswith(('+','-'))) for s in ['JsonSchema','extends Pick<ModelToolDefinition','readonly name: string','readonly description: string'])]
    if len(keep)!=len(groups):filters[str(rel)]={'keptHunks':len(keep),'omittedConcurrentHunks':len(groups)-len(keep)}
    if keep:patch.append('diff --git a/'+str(rel)+' b/'+str(rel)+'\n');patch.extend(lines[:2]);patch.extend(l for g in keep for l in g)
    files[str(rel)]={'beforeSha256':hashlib.sha256(saved.read_bytes()).hexdigest(),'currentSharedWorkspaceSha256':hashlib.sha256(p.read_bytes()).hexdigest()}
(v/'source-changes.patch').write_text(''.join(patch))
report={'inventory':{k:{'before':before[k],'after':after[k],'delta':after[k]-before[k]} for k in ['count','descriptionCharacters','schemaCharacters','totalCharacters']},
        'schemaSemanticsPreserved':True,'schemaNormalization':'Ignore schema description annotations and redundant string type on already string-only enum, retaining property names and literal data.',
        'wire':wire,'baseline':baseline,'current':current,'newFailureNames':sorted(set(current['failures'])-set(baseline['failures'])),
        'contextLayout':tests('final-context-layout.log'),'candidateBuild':{'passed':not (v/'candidate-build.log').read_text(),'diagnostic':(v/'candidate-build.log').read_text()},
        'liveBoundary':'Earlier isolated real-model source run; not installation or business acceptance. Latest shared-workspace build is separately recorded.'}
(v/'checks-final.json').write_text(json.dumps(report,ensure_ascii=False,indent=2)+'\n')
(v/'final-manifest.json').write_text(json.dumps({'boundary':'Shared workspace hashes are not an isolated checkout. Patch filters out concurrent work-transition changes; snapshots retained. No commit, installation or release.','filtered':filters,'files':files},indent=2)+'\n')
print(json.dumps({'inventory':report['inventory'],'contextLayout':report['contextLayout']['counts'],'toolTests':current['counts'],'newFailureNames':report['newFailureNames'],'candidateBuildPassed':report['candidateBuild']['passed'],'filtered':filters}))
