import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import {registerAdminAuthGuard} from '../dist/admin-prod-src-auth-guard.js';
import {getRequestActor} from '../dist/admin-prod-src-actor.js';
const origin='https://admin.example.org', username='manager', password='fixture-only-long-random-231';
Object.assign(process.env,{ADMIN_PUBLIC_ORIGIN:origin,ADMIN_LOGIN_USER:username,ADMIN_LOGIN_PASSWORD:password});
function build(mode){
 if(mode===undefined) delete process.env.ADMIN_AUTH_MODE; else process.env.ADMIN_AUTH_MODE=mode;
 const app=Fastify();registerAdminAuthGuard(app);
 app.get('/',async req=>getRequestActor(req.headers));return app;
}
test('no external provider: require login',async()=>{
 const app=build(undefined);
 assert.equal((await app.inject('/')).headers.location,'/login');await app.close();
});
for(const mode of ['none','local','']) test(`login logout origin and throttle: ${mode}`,async()=>{
 const app=build(mode), headers={origin,'content-type':'application/x-www-form-urlencoded'};
 const login={method:'POST',url:'/login',headers,payload:new URLSearchParams({username,password}).toString()};
 assert.match((await app.inject('/login')).body,/type="password"/);
 assert.equal((await app.inject({...login,headers:{...headers,origin:'https://bad.invalid'}})).statusCode,403);
 const res=await app.inject(login);assert.equal(res.statusCode,303);
 const set=res.headers['set-cookie'];for(const flag of ['Secure','HttpOnly','SameSite=Strict']) assert.ok(set.includes(flag));
 const cookie=set.split(';')[0];const view=await app.inject({url:'/',headers:{cookie,'x-forwarded-user':'other'}});
 assert.equal(view.json().username,username);
 assert.equal((await app.inject({...login,url:'/logout',headers:{...headers,cookie},payload:''})).statusCode,303);
 assert.equal((await app.inject({url:'/',headers:{cookie}})).headers.location,'/login');
 for(let i=0;i<5;i++)assert.equal((await app.inject({...login,payload:'username=x&password=bad'})).statusCode,401);
 assert.equal((await app.inject(login)).statusCode,429);await app.close();
});

test('login throttle is per client IP: one attacker does not lock out the administrator',async()=>{
 const app=build('local'), headers={origin,'content-type':'application/x-www-form-urlencoded'};
 const good={method:'POST',url:'/login',headers,payload:new URLSearchParams({username,password}).toString()};
 const bad=remoteAddress=>({method:'POST',url:'/login',headers,remoteAddress,payload:'username=x&password=bad'});
 for(let i=0;i<5;i++)assert.equal((await app.inject(bad('203.0.113.9'))).statusCode,401);
 assert.equal((await app.inject(bad('203.0.113.9'))).statusCode,429);
 assert.equal((await app.inject({...good,remoteAddress:'203.0.113.9'})).statusCode,429);
 assert.equal((await app.inject({...good,remoteAddress:'198.51.100.7'})).statusCode,303);
 assert.equal((await app.inject(bad('203.0.113.9'))).statusCode,429,'another IP logging in must not reset the attacker counter');
 await app.close();
});

import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
test('credentials fail closed; file login reaches nested routes; proxy never falls back',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'login-'));
 try {
  assert.throws(()=>build('invalid'));
  delete process.env.ADMIN_LOGIN_PASSWORD;assert.throws(()=>build('none'));
  process.env.ADMIN_LOGIN_PASSWORD='short';assert.throws(()=>build('local'));
  for(const [name,v] of Object.entries({ADMIN_LOGIN_USER:username,ADMIN_LOGIN_PASSWORD:password})){
   const path=join(dir,name);writeFileSync(path,v+'\n',{mode:0o600});process.env[name+'_FILE']=path;
   assert.throws(()=>build('local'));delete process.env[name];
  }
  const app=build('local');app.register(async scope=>{registerAdminAuthGuard(scope);scope.post('/api/check',async r=>getRequestActor(r.headers));});
  const res=await app.inject({method:'POST',url:'/login',headers:{origin,'content-type':'application/x-www-form-urlencoded'},payload:new URLSearchParams({username,password}).toString()});
  assert.equal(res.statusCode,303);
  const cookie=res.headers['set-cookie'].split(';')[0];
  const op={method:'POST',url:'/api/check',payload:{},headers:{cookie,origin}};
  assert.equal((await app.inject(op)).json().source,'local');
  assert.equal((await app.inject({...op,headers:{cookie}})).statusCode,403);
  await app.close();const fresh=build('local');assert.equal((await fresh.inject({url:'/',headers:{cookie}})).headers.location,'/login');await fresh.close();
  process.env.ADMIN_TRUSTED_PROXY_CIDRS='127.0.0.1/32';const proxy=build('trusted-proxy');
  assert.equal((await proxy.inject({url:'/login',headers:{cookie}})).statusCode,401);await proxy.close();
 }finally{rmSync(dir,{recursive:true,force:true});}
});
