import json,glob,os,sys,re,subprocess
for W in ['attempt1','attempt2','attempt3']:
    print('==',W)
    for l in open(W+'/calls.jsonl'):
        d=json.loads(l); a=d['args']; f=f"{W}/calls/{d['n']}-{d['leg']}.out"
        s=open(f).read() if os.path.exists(f) else ''
        print(' ',d['n'],d['leg'],d['kind'],a[a.index('--model')+1],'served',list(json.loads(s).get('modelUsage',{})) if s else 'no reply','apikey',d['api_key_in_env'])
    J=json.load(open(W+'/journal/W-Q/journal.json'))
    o=[o for o in J['ops'].values() if o['op']=='ci.diagnose'][0]
    c=glob.glob(W+'/calls/*-ci_diagnosis.prompt')[0]
    r=json.loads(json.load(open(c[:-6]+'out'))['result'])
    dv=[x for x in J['ops'].values() if x['op']=='ci.deviate'][0]
    brief=open(dv['brief']).read(); w=open(glob.glob(W+'/calls/*-writer.prompt')[0]).read()
    plan=open(glob.glob(W+'/tmp/run-engine-test-*/repo/.specs/plans/T-1.md')[0]).read()
    print('  diag prompt==supervisor file',open(c,'rb').read()==open(o['files']['prompt'],'rb').read(),
      '| journal diagnosis==reply',all(o['diagnosis'][k]==r[k] for k in ('class','cause','evidence','paths','brief')),
      '| writer prompt carries brief',brief.strip() in w,'| brief carries model text',r['brief'] in brief,'|',dv['paths'])
    print('  authority dir',os.path.exists(W+'/journal/W-Q/authority'),'| RETRY ops',any(x.get('event')=='RETRY' for x in J['ops'].values()),'| RETRY in plan','"RETRY"' in plan, '| blocked',list(J['blocked']))
    live=[x['pgid'] for x in J['ops'].values() if x.get('pgid')]
    ps=subprocess.run(['ps','-axo','pgid='],capture_output=True,text=True).stdout.split()
    print('  leftover journal process groups',[p for p in live if str(p) in ps])
