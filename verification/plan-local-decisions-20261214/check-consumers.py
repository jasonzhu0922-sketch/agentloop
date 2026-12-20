import pathlib,json,subprocess,os
root=pathlib.Path('/Users/zhujun/coding/agentloop');out=root/'verification/plan-local-decisions-20261214';m=json.loads((out/'audited-candidate-manifest.json').read_text());candidate=pathlib.Path(m['candidateSource']);summary=[]
for name in ['local-candidate','desktop-candidate','cloud-source-candidate']:
 cfg=json.loads((root/'verification/first-pass-planning-20261214'/(name+'-tsconfig.json')).read_text());cfg['compilerOptions']['paths']['@zhujun/agentloop']=[str(candidate/'dist/index.d.ts')];path=out/(name+'-tsconfig.json');path.write_text(json.dumps(cfg,indent=2)+'\n')
 r=subprocess.run([str(root/'node_modules/.bin/tsc'),'-p',str(path)],cwd=root,text=True,stdout=subprocess.PIPE,stderr=subprocess.STDOUT);(out/(name+'-types.log')).write_text(r.stdout);summary.append({'check':name+' types','exitCode':r.returncode});print(summary[-1],r.stdout[:500],flush=True)
checks=[('context-regression',candidate,['node','--test','tests/context-projection.test.ts','tests/context-presentation.test.ts','tests/local-decision-diagnostics.test.ts']),('local-settings',root,['node','--import',str(out/'candidate-loader.mjs'),'--test','packages/agentloop-local-runtime/tests/model-settings.test.ts']),('proxy-compatibility',root,['node','--import',str(out/'candidate-loader.mjs'),'--test','apps/agentloop-multi-runtime/tests/prompt-prefix-proxy.test.ts'])]
for name,cwd,args in checks:
 r=subprocess.run(args,cwd=cwd,text=True,stdout=subprocess.PIPE,stderr=subprocess.STDOUT);(out/(name+'.log')).write_text(r.stdout);summary.append({'check':name,'exitCode':r.returncode});print(summary[-1],'\n'.join(l for l in r.stdout.splitlines() if l.startswith('ℹ')),flush=True)
(out/'consumer-validation.json').write_text(json.dumps(summary,indent=2)+'\n')
