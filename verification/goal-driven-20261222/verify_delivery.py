"""Local receipt audit. Report only aggregate counts, digests and public route numbers."""
from pathlib import Path
import json, sys, sqlite3, re, hashlib
from xml.etree import ElementTree
from zipfile import ZipFile


def sha(raw):
    return hashlib.sha256(raw).hexdigest()

def verify(folder):
    r = json.loads((folder/'result.json').read_text())
    with sqlite3.connect((folder/'runtime.sqlite').resolve().as_uri()+'?mode=ro&immutable=1', uri=True) as db:
        events = [(t,json.loads(p)) for t,p in db.execute('select type,payload_json from run_events order by seq')]
        state=json.loads(db.execute('select state_json from canonical_run_states where run_id=?',(r['runId'],)).fetchone()[0])
        times=list(db.execute('select type,created_at from run_events order by seq'))
    resolution=state['intent']['turnResolution']
    assert resolution['mode']=='execute' and resolution['taskIntent']['requiresExecution']
    def event(kind):
        return [v.get("data",v) for t,v in events if t==kind]
    calls = event("tool.completed")
    assert not any(c['isError'] for c in calls)
    def results(name):
        return [(c,json.loads(c['result'])) for c in calls if c['toolName'].endswith(name)]
    report = {k:r[k] for k in ['case','runId','status','durationMs','modelRequests','stages','inputTokens','outputTokens','cacheReadInputTokens','usageReports','recoveries','resolverCorrections']}
    report['wireCount']=len(r['wires'])
    report['wireBytes']=[w['bodyBytes'] for w in r['wires']]
    report['toolReads']=len(results('computer_read_file'))
    report['protocols']=sorted(set(w['protocol'] for w in r['wires']))
    report['requestMs']=[item['durationMs'] for item in event('model.request.completed')]
    report['workTransitions']=len(event('work.transition.applied'))
    report['inputUncached']=r['inputTokens']-r['cacheReadInputTokens'] if r['cacheReadInputTokens'] is not None else None
    report['canonicalRevision']=state['revision']
    report['milestonesMs']={kind:next((at-times[0][1] for t,at in times if t==kind),None) for kind in
        ('plan.admitted','tool.dispatched','tool.completed','candidate.approved','terminal.delivery_committed','run.waiting_user')}
    report['sourceResultMs']=[at-times[0][1] for at,c in zip([at for t,at in times if t=='tool.completed'],calls) if c['toolName'].startswith('mcp_')]
    report['requests']=[]
    for wire,item in zip(r['wires'],event('model.request.completed')):
        [attempt]=item['promptDiagnostics']['attempts']
        view=attempt['contextPresentation']
        delivery=attempt['contextTransport']
        assert view['wireVerified'] and not view['counts']['unsatisfied'] and not view['counts']['read_required']
        assert all(delivery[k] is True for k in ('httpAttempted','responseReceived','responseCompleted'))
        assert item['request']['promptLayout']=='history-prefix-v1'
        sizes=view['wireComposition']
        report['requests'].append(dict(stage=item.get('purpose',item['phase']),sources=view['counts']['satisfied'],
            omittedSamples=view['omittedSourceCount'],wireVerified=True,bodySha256=wire['bodySha256'],
            toolCount=sizes['toolCount'],toolBytes=sizes['tools']['bytes'],messageBytes=sizes['messages']['bytes'],
            inputTokens=item['usage']['inputTokens'],outputTokens=item['usage']['outputTokens']))
    assert r['recoveries']==0
    assert report['wireCount']==r['usageReports']==r['modelRequests']
    if r['case']=='account-query':
        [(search,sv)]=results('search_company_accounts')
        [(listing,lv)]=results('list_company_accounts')
        assert len(r['sourceCalls'])==2
        s,l=[v['raw']['structuredContent'] for v in (sv,lv)]
        assert s['status']=='not_found' and not s['matches'] and not s['truncated']
        assert s['period']==l['period']=='202610' and s['source']['version']==l['source']['version']
        assert not l['truncated'] and len(l['matches'])==l['source']['directoryRowCount']==l['matchCount']==l['returnedCount']
        assert not r['files'] and not results('computer_run_command') and not results('register_artifacts')
        if r.get('question'):
            assert event('run.waiting_user') and not event('terminal.delivery_committed')
            assert re.search('确认|全称|代码',r['question']['prompt'])
            disposition='waiting_user'
        else:
            assert r['status']=='completed' and len(event('terminal.delivery_committed'))==1
            assert re.search('未.{0,15}匹配|无法确认|没有匹配',r['output'])
            assert re.search('确认|全称|代码',r['output'])
            disposition='unresolved_reported'
        report.update(sameVersion=True,rows=len(l['matches']),disposition=disposition)
        return report
    assert len(event('terminal.delivery_committed'))==1 and r['status']=='completed'
    [(batch,b)]=results('materialize_result_json')
    bundles = [p for p in (folder/'workspace').rglob('*.json') if '.agentloop' not in p.parts and sha(p.read_bytes())==b['artifact']['sha256']]
    assert len(bundles)==1
    bundle=json.loads(bundles[0].read_text())
    [src]=bundle['sources']
    assert b['sourceResultRefs']==[src['sourceResultRef']]
    verified=[]
    for c,command in results('computer_run_command'):
        if command['skillAction']['actionId'] not in ('generate','summarize'): continue
        w=command['workflowEvidenceReceipt']
        assert w['schema']=='agentloop.skillWorkflowEvidenceReceipt/v1'
        assert command['skillAction']['packageHash'] in [p['sha256'] for p in r['packages'] if p['name']==w['skill']['skillName']]
        assert w['skill']['actionId']==command['skillAction']['actionId']
        assert w['sourceRefs'][0]['sha256']==b['artifact']['sha256']
        assert w['output']['sha256']==sha(command['stdout'].encode())
        assert 'source_summary' in w['evidenceKinds']['satisfied']
        verified.append(json.loads(command['stdout']))
    report.update(workflowReceipts=len(verified),sourceBinding=True)
    if r['case']=='account-export':
        [(listing,lv)]=results('list_company_accounts')
        assert len(r['sourceCalls'])==1 and listing['resultRef']==src['sourceResultRef']
        l=lv['raw']['structuredContent']
        [generated]=verified
        [file]=r['files']
        assert generated['sourceResultRefs']==b['sourceResultRefs']
        assert generated['sha256']==file['sha256']==results('register_artifacts')[0][1]['artifacts'][0]['sha256']
        [path]=[p for p in (folder/'workspace').rglob('*.xlsx') if '.agentloop' not in p.parts and sha(p.read_bytes())==file['sha256']]
        with ZipFile(path) as z:
            assert z.testzip() is None
            for part in z.namelist():
                if part.endswith(('.xml','.rels')): ElementTree.fromstring(z.read(part))
            sheet=ElementTree.fromstring(z.read('xl/worksheets/sheet1.xml'))
            rows=[[c.findtext('{*}is/{*}t','') for c in row.findall('{*}c')] for row in sheet.findall('.//{*}row')]
            assert rows[0]==['期间','账套代码','公司名称','本位币','共享中心']
            assert not sheet.findall('.//{*}f')
            assert not l['truncated'] and len(rows)-1==generated['rowCount']==l['source']['directoryRowCount']==l['returnedCount']
            assert rows[1:]==[['202610',a['accountCode'],a['companyName'],a.get('currency',''),a.get('shareCenter','')] for a in l['matches']]
        report.update(rows=len(rows)-1,cells=(len(rows)-1)*5,sha256=file['sha256'],bytes=file['bytes'])
        return report
    [(source,v)]=results('maps_direction_driving')
    assert source['resultRef']==src['sourceResultRef']
    assert not r['files']
    path=json.loads(v['text'])['paths'][0]
    c=verified[-1]
    assert c['inputSha256']==b['artifact']['sha256'] and c['sourceResultRef']==source['resultRef']
    assert c['sourcePayloadSha256']==src['source']['sha256']
    meters=[int(i['distance']) for i in path['steps']]
    assert c['status']=='consistent' and c['sourceDifferenceMeters']=='0' and int(c['distanceMeters'])==sum(meters)==int(path['distance'])
    assert int(path['duration'])==int(c['durationSeconds'])
    output=re.sub(r'\s+','',r['output'])
    assert str(c['displayTotalKilometers'])+'公里' in output and re.sub(r'\s+','',c['displayTime']) in output
    assert all(road in json.dumps(path['steps'],ensure_ascii=False) for road in re.findall(r'[GS]\d+[\u4e00-\u9fff]{1,8}?高速',output))
    compact=lambda value: re.sub(r'[\s*]', '', value)
    roads=[compact(v) for v in c['roads']]
    assert roads and all(road in compact(json.dumps(path['steps'],ensure_ascii=False)) for road in roads)
    assert all(road in compact(output) for road in roads)
    assert list(dict.fromkeys(re.findall(r'[GS]\d+[一-龥]{1,10}?高速',compact(output))))==roads
    report.update(roads=len(roads),skillHash=next(p['sha256'] for p in r['packages'] if p['name']=='drive-planner'))
    groups=c['groups']
    if r['case']=='route-detail':
        assert c['coverage']=='complete' and groups
        assert [i for g in groups for i in range(g['start'],g['end'])]==list(range(len(meters)))
        for g in groups:
            assert sum(meters[g['start']:g['end']])==int(g['distanceMeters'])
            names=[s['road'].strip() for s in path['steps'][g['start']:g['end']] if s.get('road','').strip()]
            label=names[0] if names[0]==names[-1] else names[0]+' → '+names[-1]
            assert label==g['label']
            assert any(compact(label) in compact(row) and re.search(r'(?<!\d)'+str(g['displayKilometers'])+r'(?!\d)',row) for row in r['output'].splitlines())
        report.update(displayKm=sum(g['displayKilometers'] for g in groups),groupSource=c['selection'].get('groups') if isinstance(c['selection'].get('groups'),str) else 'intervals')
        assert report['displayKm']==c['displayTotalKilometers']
    else:
        assert not groups
    if r['case']=='route-brief-steer':
        [wire]=[w for w in r['wires'] if w['nativeSteer']]
        assert not wire['containsToolHint'] and wire['roles']==['system','user','system']
        assert len(event('run.input.decision_attempt_started'))==1 and event('run.input.decided')[0]['message']['status']=='applied'
        before,after=event('plan.step.started')[-2:]
        assert before['stepId']==after['stepId'] and before['planId']==after['planId']
        assert before['executionBinding']['targetIds']==after['executionBinding']['targetIds']
        assert source['resultRef'] in after['executionBinding']['inputResultRefs']
        report.update(steerAppliedOnce=True,preservedStepAndTarget=True)
    report.update(distanceMeters=sum(meters),durationSeconds=int(path['duration']),steps=len(meters),groups=len(groups))
    return report

if __name__=='__main__':
    for arg in sys.argv[1:]:
        print(json.dumps(verify(Path(arg)),ensure_ascii=False))
