from pathlib import Path
import json,hashlib
from xml.etree import ElementTree
e=Path('verification/goal-driven-20261222')
root=Path((e/'candidate-path.txt').read_text().strip())
svg=ElementTree.parse(e/'demo-verified.svg')
text=''.join(svg.getroot().itertext())
assert '48 公里' in text and '0 小时 47 分钟' in text and text.count('17 km')==text.count('31 km')==2
# Compare presentation modes on identical bytes from the installed package.
from importlib.util import module_from_spec, spec_from_file_location
from zipfile import ZipFile
with ZipFile(e/'drive-planner.zip') as z:
    assert z.testzip() is None
    for item in z.namelist():
        if not item.endswith('/'):
            assert z.read(item)==(Path('apps/agentloop-multi-runtime/custom-skills')/item).read_bytes()
checks={}
for folder in ['packages/'+name+'/src' for name in ['agentloop','agentloop-local-runtime','agentloop-planner-default','agentloop-resolver-default']]+['apps/agentloop-multi-runtime/src','apps/agentloop-desktop/src','apps/agentloop-multi-runtime/agents/report-agent']:
    digest=hashlib.sha256()
    files=[p for p in sorted(Path(folder).rglob('*')) if p.is_file() and p.suffix in {'.ts','.mts','.js','.mjs','.json','.md','.py','.tsx'} and not {'node_modules','dist'} & set(p.parts)]
    for p in files:
        assert p.read_bytes()==(root/p).read_bytes(),p
        digest.update(str(p).encode()+b'\0'+hashlib.sha256(p.read_bytes()).digest())
    checks[folder]=dict(files=len(files),sha256=digest.hexdigest())
runs=[json.loads(line) for line in (e/'audit.jsonl').read_text().splitlines()]
reopened=[json.loads(line) for line in (e/'reopened.jsonl').read_text().splitlines()]
assert len(runs)==len(reopened)==6
for run,again in zip(runs,reopened):
    assert run['runId']==again['runId']
    if run['case'].startswith('route'):
        assert run['skillHash']==(e/'drive-planner-package-sha256.txt').read_text().strip()
        assert run['workflowReceipts']==1 and not run['toolReads']
        log={'route-detail':'road-detail','route-brief':'road-brief','route-brief-steer':'road-steer'}[run['case']]
        runpath=Path(json.loads((e/(log+'.log')).read_text().splitlines()[0])['outputRoot'])/run['case']
        assert runpath.resolve().is_relative_to(e.resolve())
        assert json.loads((runpath/'result.json').read_text())['runId']==run['runId']
        script=Path('apps/agentloop-multi-runtime/custom-skills/drive-planner/scripts/calculate_route.py')
        assert script.read_bytes()==(runpath/'package/drive-planner/scripts/calculate_route.py').read_bytes()
        spec=spec_from_file_location('route_calculation',script)
        module=module_from_spec(spec)
        spec.loader.exec_module(module)
        [bundle]=[p for p in (runpath/'workspace').rglob('*.json') if '.agentloop' not in p.parts and
                  json.loads(p.read_bytes()).get('schema')=='agentloop.runtimeResultEvidenceBundle/v1']
        source=bundle.read_bytes()
        brief=module.calculate(source,{})
        detailed=module.calculate(source,{'groups':'by_road'})
        for field in ('sourceResultRef','sourcePayloadSha256','inputSha256','distanceMeters','durationSeconds',
                      'displayTotalKilometers','displayTime','roads','sourceDifferenceMeters'):
            assert brief[field]==detailed[field]
        assert not brief['groups'] and detailed['groups'] and detailed['coverage']=='complete'
        run['sameSourceModesVerified']=True
    print(run['case'],run['modelRequests'],run['inputTokens'],run['outputTokens'],run['cacheReadInputTokens'],run.get('durationSeconds'),run['milestonesMs'])
print('source files',sum(v['files'] for v in checks.values()))
(e/'acceptance-summary.json').write_text(json.dumps({'source':checks,'drivePlannerZipSha256':hashlib.sha256((e/'drive-planner.zip').read_bytes()).hexdigest(),'runs':runs,'reopened':reopened},ensure_ascii=False,indent=2)+'\n')
