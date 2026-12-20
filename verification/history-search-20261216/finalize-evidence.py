from pathlib import Path
import json,re,difflib,hashlib
v=Path(__file__).parent
files=[
'packages/agentloop/src/runtime/history-search-index.ts','packages/agentloop/src/runtime/runtime-history-search.ts','packages/agentloop/src/storage/history-search-schema.ts','packages/agentloop/src/storage/database.ts','packages/agentloop/src/storage/runtime-record-schema.ts','packages/agentloop/src/planning/contracts.ts','packages/agentloop/src/index.ts','packages/agentloop/src/runtime/conversation-history-discovery.ts','packages/agentloop/src/runtime/run-service.ts','packages/agentloop/src/runtime/runtime-result-repository.ts','apps/agentloop-multi-runtime/src/runtime-host/persistence/state-migrations.ts','packages/agentloop/tests/history-search.test.ts','packages/agentloop/tests/history-search-consumption.test.ts','packages/agentloop/tests/history-search-storage.test.ts','packages/agentloop/tests/history-search-wire.test.ts','apps/agentloop-multi-runtime/tests/history-search-migration.test.ts','docs/history-search-implementation-results-20261216.md']
patch=[];manifest={};filtered={}
for file in files:
 p=Path(file);prior=v/'before'/file;after=p.read_text();before=prior.read_text() if prior.exists() else ''
 if file=='packages/agentloop/src/index.ts':before=after.replace('export { RuntimeHistorySearch } from "./runtime/runtime-history-search.ts";\n','',1)
 lines=list(difflib.unified_diff(before.splitlines(keepends=True),after.splitlines(keepends=True),fromfile='a/'+file if prior.exists() else '/dev/null',tofile='b/'+file))
 if file in ['packages/agentloop/src/runtime/run-service.ts','packages/agentloop/src/planning/contracts.ts']:
  headers=lines[:2];groups=[]
  for line in lines[2:]:
   if line.startswith('@@'):groups.append([])
   groups[-1].append(line)
  keep=[]
  for hunk in groups:
   changes=''.join(line[1:] for line in hunk if line.startswith(('+','-')))
   markers=['RuntimeHistorySearch','HISTORY_SEARCH','historyDiscovery','workspaceSourceCandidates','search_history','producerRunId'] if file.endswith('run-service.ts') else ['workspaceSourceCandidates']
   if any(marker in changes for marker in markers):keep.extend(hunk)
  filtered[file]={'keptHunks':sum(line.startswith('@@') for line in keep),'omittedConcurrentHunks':len(groups)-sum(line.startswith('@@') for line in keep)};lines=headers+keep
 if lines:patch.append(f'diff --git a/{file} b/{file}\n');patch.extend(lines)
 manifest[file]={'sha256':hashlib.sha256(p.read_bytes()).hexdigest(),'capturedBeforeSha256':hashlib.sha256(prior.read_bytes()).hexdigest() if prior.exists() else None}
(v/'source-changes.patch').write_text(''.join(patch))
def summary(name):
 lines=(v/(name+'.log')).read_text().splitlines();head=[]
 for line in lines:
  if line=='✖ failing tests:':break
  head.append(line)
 return {'counts':{key:int(next((l.split()[2] for l in lines if l.startswith('ℹ '+key+' ')),0)) for key in ['tests','pass','fail']},'failed':[re.sub(r' \([0-9.]+ms\)$','',l[2:]) for l in head if l.startswith('✖ ')]}
checks={name:summary(name) for name in ['final-history-tests','context-tests','final-records-tests','host-tests','data-agent-tests','host-migration-test','legacy-reopen-test','baseline-sql-storage-test']}
checks['typechecks']={name:(v/('typecheck-'+name+'.log')).read_text()=='' for name in ['data-agent','desktop','local-runtime','multi-runtime']}
checks['candidateBuildPassed']=(v/'candidate-build.log').read_text()==''
checks['generatedSchemaMatches']=(v/'schema-check.log').read_text()==''
checks['compileIdentity']=json.loads((v/'compile-identity.json').read_text())
checks['benchmark']=json.loads((v/'benchmark.json').read_text())
checks['live']={name:{k:d.get(k) for k in ['passed','firstDecisionPassed','status','requests','rejections','hil']} for name in ['live-1','live-2','live-final','live-final-2','live-index-final','live-acceptance'] if (d:=json.loads((v/name/'summary.json').read_text()))}
old=json.loads(Path('verification/history-source-discovery-20261216/checks.json').read_text());checks['hostFailureNamesMatchPrevious']=set(checks['host-tests']['failed'])==set(old['host-tests']['failed'])
(v/'checks.json').write_text(json.dumps(checks,ensure_ascii=False,indent=2)+'\n')
(v/'final-manifest.json').write_text(json.dumps({'boundary':'Current shared-workspace file hashes. Isolated patch excludes concurrent goal-execution changes in run-service/contracts/index; original snapshots retained. Build repeated after transient concurrent type errors cleared. Compile input identity recorded separately.','filtered':filtered,'files':manifest,'candidateFiles':{str(p.relative_to(v)):hashlib.sha256(p.read_bytes()).hexdigest() for p in (v/'candidate/package/dist').rglob('*') if p.is_file()}},indent=2)+'\n')
print(json.dumps({'files':len(files),'filtered':filtered,'counts':{k:d['counts'] for k,d in checks.items() if isinstance(d,dict) and 'counts' in d},'typechecks':checks['typechecks'],'hostFailureNamesMatchPrevious':checks['hostFailureNamesMatchPrevious']},ensure_ascii=False))
