import pathlib,json,subprocess
root=pathlib.Path('/Users/zhujun/coding/agentloop');out=root/'verification/plan-local-decisions-20261214';m=json.loads((out/'audited-candidate-manifest.json').read_text());base=pathlib.Path(m['baselineSource']);candidate=pathlib.Path(m['candidateSource']);app=pathlib.Path('/Users/zhujun/coding/data-agent')
for name,args,cwd in [('baseline-plan-draft',['node','--test','tests/plan-draft-continuity.test.ts'],base)]:
 r=subprocess.run(args,cwd=cwd,text=True,stdout=subprocess.PIPE,stderr=subprocess.STDOUT);(out/(name+'.log')).write_text(r.stdout);print(name,r.returncode,'\n'.join(l for l in r.stdout.splitlines() if l.startswith('ℹ')))
cfg=out/'data-agent-candidate-types.json';cfg.write_text(json.dumps({'extends':str(app/'tsconfig.json'),'compilerOptions':{'paths':{'@zhujun/agentloop':[str(candidate/'dist/index.d.ts')]}}},indent=2)+'\n')
r=subprocess.run([str(app/'node_modules/.bin/tsc'),'-p',str(cfg)],cwd=app,text=True,stdout=subprocess.PIPE,stderr=subprocess.STDOUT);(out/'data-agent-candidate-types.log').write_text(r.stdout);print('data-agent types',r.returncode,r.stdout[:1500])
