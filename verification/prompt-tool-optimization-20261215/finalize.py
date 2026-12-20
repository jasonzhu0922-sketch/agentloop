from pathlib import Path
import json,hashlib,difflib,re
root=Path.cwd();out=root/'verification/prompt-tool-optimization-20261215';before=out/'before/packages/agentloop';current=root/'packages/agentloop'
owned=['planning/assessor.ts','planning/contracts.ts','planning/planning-input.ts','runtime/dynamic-prompt.ts','runtime/execution-context-policy.ts','runtime/run-service.ts','tools/tool-registry.ts','tools/computer-tools.ts','tools/artifact-converter.ts','tools/web-tools.ts','tools/source-tools.ts','tools/visible-directory-tools.ts','tools/result-tool.ts','tools/memory-recall-tool.ts','tools/execution-insight-tool.ts']
patch=[];manifest={}
for name in owned:
 a=(before/'src'/name).read_text();b=(current/'src'/name).read_text();assert a!=b,name
 label='packages/agentloop/src/'+name;patch.extend(difflib.unified_diff(a.splitlines(True),b.splitlines(True),fromfile='a/'+label,tofile='b/'+label))
 manifest[label]={'before':hashlib.sha256(a.encode()).hexdigest(),'after':hashlib.sha256(b.encode()).hexdigest()}
# Recover the original tests by undoing only this task's stage-1 assertions in the later test snapshot.
originals=out/'baseline-original-tests';originals.mkdir(exist_ok=True)
for name in ['result-context-assessment.test.ts','execution-context-policy.test.ts','computer-tools.test.ts','conversation-capability-catalog.test.ts']:
 a=(before/'tests'/name).read_text()
 if name=='result-context-assessment.test.ts':
  a=a.replace(', RESULT_CONTEXT_ASSESSMENT_INSTRUCTION }',' }')
  start=a.index('    const encodedInstruction = JSON.stringify(RESULT_CONTEXT_ASSESSMENT_INSTRUCTION).slice(1, -1);')
  end=a.index('    const schema: any = request.tools[0]!.inputSchema;',start);a=a[:start]+a[end:]
  block='''    for (const body of sent) {
      assert.equal(JSON.stringify(body).split(JSON.stringify(RESULT_CONTEXT_ASSESSMENT_INSTRUCTION).slice(1, -1)).length - 1, 1,
        'one semantic instruction at the final HTTP boundary');
    }
''';assert block in a;a=a.replace(block,'')
 if name=='execution-context-policy.test.ts':
  a=a.replace('import { buildStepSystemPrompt } from "../src/runtime/run-service.ts";\n','').replace('import { promptContentDigest } from "../src/runtime/prompt-sections.ts";\n','')
  start=a.index('\n\ntest("paired operation guidance is visible once');a=a[:start]
 (originals/name).write_text(a)
 b=(current/'tests'/name).read_text();label='packages/agentloop/tests/'+name
 patch.extend(difflib.unified_diff(a.splitlines(True),b.splitlines(True),fromfile='a/'+label,tofile='b/'+label))
 manifest[label]={'before':hashlib.sha256(a.encode()).hexdigest(),'after':hashlib.sha256(b.encode()).hexdigest()}
(out/'source-changes.patch').write_text(''.join(patch))
pack=json.loads((out/'candidate-pack.json').read_text())[0]
(out/'final-manifest.json').write_text(json.dumps({'baseline':json.loads((out/'baseline.json').read_text()),'files':manifest,'package':{k:pack[k] for k in ['filename','shasum','integrity','size']},'packageSha256':hashlib.sha256((out/'candidate'/pack['filename']).read_bytes()).hexdigest(),'release':'blocked; no install/restart/deploy'},indent=2)+'\n')
def failures(name):
 text=(out/(name+'.log')).read_text().split('ℹ tests')[0]
 return [re.sub(r' \([^\n]*ms\)$','',line[2:]) for line in text.splitlines() if line.startswith('✖ ')]
comparison={}
for candidate,baseline in [('stage2-tests','baseline-computer-tests'),('final-catalog-tests','baseline-stage3-tests'),('stage4-tests','baseline-stage4-tests'),('final-consumer-host-tests','baseline-consumer-host-tests'),('consumer-data-agent-tests','baseline-consumer-data-agent-tests')]:
 a,b=failures(candidate),failures(baseline);comparison[candidate]={'candidateFailures':a,'baselineFailures':b,'candidateOnlyFailures':sorted(set(a)-set(b)),'baselineOnlyFailures':sorted(set(b)-set(a))}
(out/'failure-comparison.json').write_text(json.dumps(comparison,ensure_ascii=False,indent=2)+'\n')
print(json.dumps({'sourceFiles':len(owned),'testFiles':4,'candidateOnlyFailures':{k:v['candidateOnlyFailures'] for k,v in comparison.items()},'packageSha256':hashlib.sha256((out/'candidate'/pack['filename']).read_bytes()).hexdigest()},ensure_ascii=False))
