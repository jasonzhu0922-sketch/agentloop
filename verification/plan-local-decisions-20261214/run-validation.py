import pathlib,subprocess,json,os,sys
root=pathlib.Path('/Users/zhujun/coding/agentloop'); out=root/'verification/plan-local-decisions-20261214'
m=json.loads((out/'audited-candidate-manifest.json').read_text()); candidate=pathlib.Path(m['candidateSource']); app=pathlib.Path('/Users/zhujun/coding/data-agent')
loader=out/'candidate-loader.mjs';loader.write_text("import { registerHooks } from 'node:module';\nregisterHooks({resolve(s,c,next){return s==='@zhujun/agentloop'?{url:"+json.dumps((candidate/'dist/index.js').as_uri())+",shortCircuit:true}:next(s,c);}});\n")
checks=[('kernel-regression',candidate,['node','--test','tests/local-decision-diagnostics.test.ts','tests/pending-temporal-scope.test.ts','tests/pending-temporal-wire.test.ts','tests/rolling-temporal-contract.test.ts','tests/runtime-clock.test.ts','tests/resolver-field-continuity.test.ts','tests/prefix-cache-contract.test.ts','tests/history-prefix-contract.test.ts','tests/planning-prerequisites.test.ts','tests/plan-draft-continuity.test.ts','tests/run-input.test.ts']),
('app-candidate-mcp',app,['node','--import',str(loader),'--env-file-if-exists=.env','scripts/run-test-suite.mjs','node','tests/semantic-retrieval-mcp.test.ts','tests/pending-temporal-integration.test.ts','tests/first-pass-planning.test.ts','tests/fixed-planner.test.ts','tests/result-reuse.test.ts','tests/phase-context.test.ts','tests/run-settings-integration.test.ts']),
('python-preflight',app,['node','--env-file-if-exists=.env','scripts/run-test-suite.mjs','python','skills/data-analysis/scripts'])]
summary=[]
for name,cwd,args in checks:
 if len(sys.argv)>1 and name not in sys.argv[1:]:continue
 print('Starting '+name,flush=True)
 with (out/(name+'.log')).open('w') as f:r=subprocess.run(args,cwd=cwd,stdout=f,stderr=subprocess.STDOUT,env={**os.environ, **({'NODE_OPTIONS':'--import='+str(loader)} if name=='app-candidate-mcp' else {})})
 summary.append({'name':name,'exitCode':r.returncode,'log':name+'.log'});(out/'validation-summary.json').write_text(json.dumps(summary,indent=2)+'\n')
 lines=(out/(name+'.log')).read_text().splitlines();print(name+' exit='+str(r.returncode)+'\n'+'\n'.join(line[:180] for line in lines if line.startswith(('ℹ','Ran ','OK','FAILED','FAIL:'))),flush=True)
