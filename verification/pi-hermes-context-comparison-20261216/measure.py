"""Static source/fixture comparison. Does not execute upstream code or estimate tokens."""
import ast, hashlib, json, re
from pathlib import Path
root = Path(__file__).resolve().parent
workspace = root.parent.parent
compact = lambda x: json.dumps(x, ensure_ascii=False, separators=(',', ':'))
chars = lambda x: len(x.encode('utf-16-le')) // 2
pi_root = root / 'upstream/pi/packages/coding-agent/src/core/tools'
pi = []
for name, fields in [('read', ['path','offset','limit']), ('bash', ['command','timeout']), ('edit', ['path','edits']), ('write', ['path','content'])]:
    src = (pi_root / (name+'.ts')).read_text()
    pos = src.index('name: config.name' if name == 'bash' else 'name: "'+name+'"')
    match = re.search(r'description:\s*(["`])(.*?)\1', src[pos:], re.S)
    text = match[2]
    if match[1] == '"': text = json.loads('"'+text+'"')
    else:
        for expr, value in [('DEFAULT_MAX_LINES','2000'),('DEFAULT_MAX_BYTES / 1024','50'),('config.shellName','bash')]:
            text = text.replace('${'+expr+'}', value)
        assert '${' not in text
    pi.append({'name':name,'rootFields':fields,'descriptionCharacters':chars(text),'description':text,
               'boundary':'Static description with known constants substituted; fields manually checked against TypeBox source. Not a provider request; no inferred schema byte count.'})
hermes = []
for name in ['read_file','terminal']:
    d=json.loads((root/'upstream/hermes/tests/fixtures/prompt_surface/tools'/f'{name}.json').read_text())
    hermes.append({'name':name,'rootFields':list(d['parameters']['properties']), 'descriptionCharacters':chars(d['description']),
                   'schemaCharacters':chars(compact(d['parameters'])), 'definitionCharacters':chars(compact(d)),
                   'boundary':'Pinned prompt-surface fixture, not a full real request.'})
ours=json.loads((workspace/'verification/tool-context-standardization-20261216/tools-full-final.json').read_text())
agentloop=[]
for d in ours['definitions']:
    if d['name'] in ['computer_read_file','computer_run_command','computer_patch_file','computer_write_file','computer_search_text']:
        agentloop.append({'name':d['name'],'rootFields':list(d['inputSchema'].get('properties',{})),
                          'descriptionCharacters':chars(d['description']),'schemaCharacters':chars(compact(d['inputSchema'])),
                          'descriptionAndSchemaCharacters':chars(d['description'])+chars(compact(d['inputSchema'])),
                          'boundary':'Synthetic native producer definition, not a complete execution request.'})
module=ast.parse((root/'upstream/hermes/tools/toolsets.py').read_text())
core=ast.literal_eval(next(n.value for n in module.body if isinstance(n, ast.Assign) and any(isinstance(t,ast.Name) and t.id=='_HERMES_CORE_TOOLS' for t in n.targets)))
# Re-verify all saved upstream bytes, including the configuration fetched before API rate limiting.
verified=[]
for project in ['pi','hermes']:
    entries={e['path']:e for e in json.loads((root/f'{project}-tree.json').read_text())['tree']}
    for p in (root/'upstream'/project).rglob('*'):
        if not p.is_file(): continue
        path=str(p.relative_to(root/'upstream'/project));data=p.read_bytes()
        digest=hashlib.sha1(b'blob '+str(len(data)).encode()+b'\0'+data).hexdigest()
        assert digest==entries[path]['sha'],path
        verified.append({'project':project,'path':path,'blob':digest,'bytes':len(data)})
(root/'verified-source-manifest.json').write_text(json.dumps(verified,indent=2)+'\n')
report={'boundary':'No upstream code executed. Character counts are not tokens. No identical-task Pi/Hermes model run was performed.',
        'pi':pi,'hermes':hermes,'agentloop':agentloop,'hermesCoreDeclaredCount':len(core),'hermesCoreDeclaredNames':core}
(root/'comparison.json').write_text(json.dumps(report,ensure_ascii=False,indent=2)+'\n')
for group in ['pi','hermes','agentloop']:
    for d in report[group]: print(group,d['name'],len(d['rootFields']),d['descriptionCharacters'],d.get('schemaCharacters','unmeasured'))
print('Hermes declared core tools:',len(core),'Verified upstream files:',len(verified))
