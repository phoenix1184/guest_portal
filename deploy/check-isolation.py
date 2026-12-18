"""Run from the checkout. Never read deployment .env or start services."""
from pathlib import Path
import subprocess as sp, tempfile, json, os
root = Path(__file__).resolve().parents[1]
def require(ok, label):
    if not ok: raise SystemExit('FAIL: '+label)
for folder,audit in [('app','npm audit --omit=dev --audit-level=low'),('admin','npm run audit:production')]:
    text=(root/folder/'Dockerfile').read_text()
    runtime=text.split('FROM ${ALPINE_IMAGE} AS runtime_root')[-1]
    for rule in ['RUN apk upgrade --no-cache','RUN apk del --no-cache apk-tools','/bin/busybox rm -f /bin/busybox','FROM scratch AS runtime','COPY --from=runtime_root / /','USER node']:
        require(rule in runtime,folder+' '+rule)
    require('RUN '+audit in text.split(' AS bundle\n')[-1],folder+' audit')
    require(runtime.split('FROM scratch AS runtime')[-1].split('USER ')[-1].startswith('node\n'),folder+' user')
# The audit log stays append-only: runtime roles get column-level UPDATE and never DELETE or table-wide UPDATE.
grants=(root/'deploy/postgres/initdb/runtime-grants.inc').read_text()
for line in grants.splitlines():
    if 'admin_audit_log' in line and line.startswith('GRANT'):
        privileges=line.split(' ON ',1)[0].replace('GRANT','').strip()
        require('DELETE' not in privileges and not privileges.endswith('UPDATE') and ',UPDATE' not in privileges.replace(' ',''),'audit log grant: '+line)
# Portal-only secrets: the admin container must never receive them from the shared .env.
portal_only=['SMTP_PASS','SMTP_USER','SMS_API_KEY','SMS_API_SECRET','SMS_WEBHOOK_SECRET','SMS_ENABLED','HOTSPOT_CREDENTIAL_ENCRYPTION_KEY','GUEST_PORTAL_DB_PASSWORD','POSTGRES_SUPERUSER_PASSWORD']
keys=['HA_QR_ISSUE_TOKEN','ADMIN_LOGIN_USER','ADMIN_LOGIN_PASSWORD','ADMIN_READ_TOKEN','GUESTPORTAL_GODMODE_PASSWORD','POSTGRES_SUPERUSER_PASSWORD','ADMIN_DB_PASSWORD']
keys += [k+'_FILE' for k in keys]
with tempfile.TemporaryDirectory() as tmp:
    path=Path(tmp)
    (path/'compose.yaml').write_bytes((root/'compose.yaml').read_bytes())
    (path/'.env').write_text('GUEST_PORTAL_DB_PASSWORD=test-only\n'+''.join(k+'=canary-'+k+'\n' for k in keys))
    with (path/'.env').open('a') as f: f.write(''.join(k+'=canary-'+k+'\n' for k in portal_only if k not in keys and k!='GUEST_PORTAL_DB_PASSWORD'))
    for admin in (False,True):
        cmd=['docker','compose']+(['--profile','admin'] if admin else [])+['config','--format','json']
        services=json.loads(sp.check_output(cmd,cwd=tmp,env={'PATH':os.environ['PATH'],'HOME':os.environ['HOME']}))['services']
        require(set(services)==({'guest-portal','db','admin'} if admin else {'guest-portal','db'}),'profiles')
        for name in set(services)-{'db'}:
            svc=services[name]
            require(svc['read_only'] and 'ALL' in svc['cap_drop'] and 'no-new-privileges:true' in svc['security_opt'],name+' isolation')
            require('build' not in svc and svc['image']==('guest-portal' if name=='guest-portal' else 'guest-portal-admin')+':5.9.10' and svc['pull_policy']=='never',name+' gated image')
            env=svc['environment']
            is_app=name=='guest-portal'
            require(env['POSTGRES_USER']=='guest_portal_'+('app' if is_app else 'admin')+'_runtime',name+' DB identity')
            require(env['POSTGRES_PASSWORD']==('test-only' if is_app else 'canary-ADMIN_DB_PASSWORD'),name+' DB password')
            if not is_app:
                require(not any('canary-'+k in json.dumps(env) for k in portal_only),'admin portal-secret isolation')
                require('test-only' not in json.dumps(env) and 'canary-POSTGRES_SUPERUSER_PASSWORD' not in json.dumps(env),'admin secret isolation')
            deps=svc['depends_on']
            require(set(deps)==({'db'} if name=='guest-portal' else {'db','guest-portal'}) and all(d['condition']=='service_healthy' and d.get('required',True) for d in deps.values()),name+' dependencies')
        guest=services['guest-portal']
        require(not any('canary-'+k in json.dumps(guest) for k in keys) and not guest.get('secrets'),'guest secret isolation')
        print('Compose OK:',sorted(services))
sp.run(['node','--test','admin/inte/shared-modules.test.mjs'],cwd=root,check=True)

# Test real default builds without the sibling's build context. No service is started.
import sys
if '--images' in sys.argv:
    for folder in ('app','admin'):
        image=sp.check_output(['docker','build','-q',str(root/folder)],text=True).strip().splitlines()[-1]
        cfg=json.loads(sp.check_output(['docker','image','inspect',image]))[0]['Config']
        require(cfg['User']=='node' and not any(e.split('=',1)[0] in keys for e in cfg['Env']),folder+' image config')
        js="""const fs=require('node:fs');
        if(process.getuid()===0) throw Error('root');
        for(const p of ['/bin/sh','/bin/busybox','/sbin/apk','/usr/local/bin/npm','/app/node_modules','/app/inte','/app/.env','/run/secrets']) if(fs.existsSync(p)) throw Error(p);
        for(const f of fs.readdirSync('/app/public')) fs.accessSync('/app/public/'+f,fs.constants.R_OK);
        if(process.argv[1]==='app') for(const f of fs.readdirSync('/app',{recursive:true})) {
          if(/admin|\\.env|\\.pem$|\\.key$/i.test(f)) throw Error(f);
          if(f.endsWith('.js') && /ADMIN_LOGIN_PASSWORD|admin-prod-src-|ADMIN_READ_TOKEN/.test(fs.readFileSync('/app/'+f,'utf8'))) throw Error('admin marker: '+f);
        }"""
        sp.run(['docker','run','--rm','--network=none','--read-only','--cap-drop=ALL','--security-opt=no-new-privileges','--entrypoint=node',image,'-e',js,folder],check=True)
        print(folder,image,'isolation OK')
