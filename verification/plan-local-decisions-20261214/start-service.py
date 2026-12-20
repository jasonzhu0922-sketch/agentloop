import pathlib,subprocess,os,json,socket
root=pathlib.Path('/Users/zhujun/coding/agentloop');app=pathlib.Path('/Users/zhujun/coding/data-agent');out=root/'verification/plan-local-decisions-20261214/live';sock=socket.socket();sock.settimeout(1);occupied=sock.connect_ex(('127.0.0.1',8810))==0;sock.close();assert not occupied,'8810 is occupied; will not start a duplicate'
env={**os.environ,'DATA_AGENT_FIRST_PASS_PLANNING':'1','NODE_OPTIONS':'--import='+str(out.parent/'startup-proof.mjs')}
with (out/'service-startup.log').open('a') as f:
 p=subprocess.Popen(['npm','start'],cwd=app,env=env,stdout=f,stderr=subprocess.STDOUT,start_new_session=True)
receipt={'launcherPid':p.pid,'command':['npm','start'],'cwd':str(app),'trialOverride':{'DATA_AGENT_FIRST_PASS_PLANNING':'1'},'log':str(out/'service-startup.log'),'defaultConfigChanged':False};(out/'launch.json').write_text(json.dumps(receipt,indent=2)+'\n');print(json.dumps(receipt,indent=2))
