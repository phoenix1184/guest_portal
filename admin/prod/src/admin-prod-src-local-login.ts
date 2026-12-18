import type { FastifyInstance, FastifyRequest } from 'fastify';
import { randomBytes, createHmac, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { BlockList, isIP } from 'node:net';
import { localActors } from './admin-prod-src-actor.js';
import { runAdminLogoutHooks } from './admin-prod-src-logout-hooks.js';
import { resolveRequestLanguage, tl, type Language } from './admin-prod-src-i18n.js';

function value(name:string) {
  const direct = process.env[name], file = process.env[name+'_FILE'];
  if (!!direct === !!file) throw new Error(`Set exactly one of ${name} or ${name}_FILE`);
  return file ? readFileSync(file,'utf8').replace(/\r?\n$/, '') : direct!;
}
const page = (lang:Language, error='') => `<!doctype html><html lang="${lang}"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Admin · Login</title>
<style>body{background:#edf3f7;color:#152840;font:1rem system-ui;padding:6vh 1rem}main{margin:auto;max-width:22rem;background:white;padding:2rem;border-radius:1rem;box-shadow:0 12px 40px #1231}input,button{box-sizing:border-box;width:100%;padding:.8rem;margin:.4rem 0 1rem;border:1px solid #879baa;border-radius:.5rem;font:inherit}button{background:#105663;color:white;cursor:pointer}p{color:#982521}</style>
<main><h1>Portal · Admin</h1><p role="alert">${error}</p><form method="post" action="/login">
<label>${tl(lang,'login.username')}<input name="username" autocomplete="username" required autofocus></label>
<label>${tl(lang,'login.password')}<input name="password" type="password" autocomplete="current-password" required></label>
<button>${tl(lang,'login.submit')}</button></form></main></html>`;

const langOf=(req:FastifyRequest)=>resolveRequestLanguage({query:(req.query as Record<string,unknown>|undefined)?.lang,cookie:req.headers.cookie,acceptLanguage:req.headers['accept-language']}).language;

export function localLogin(app:FastifyInstance) {
  const origin=process.env.ADMIN_PUBLIC_ORIGIN?.trim();
  if (!origin || !origin.startsWith('https://') || new URL(origin).origin!==origin) throw new Error('ADMIN_PUBLIC_ORIGIN must be a canonical HTTPS origin');
  const username=value('ADMIN_LOGIN_USER'), password=value('ADMIN_LOGIN_PASSWORD');
  if (!/^[a-zA-Z0-9_.@-]{1,96}$/.test(username) || password.trim().length<16 || password.length>256 || /[\r\n\0]/.test(password)) throw new Error('Invalid local admin credentials: require username and 16–256 character password');
  const key=randomBytes(32);
  const digest=(u:string,p:string)=>createHmac('sha256',key).update(JSON.stringify([u,p])).digest();
  const expected=digest(username,password);
  const sessions=new Map<string,number>();
  const cookie='__Host-portal-admin';
  const token=(req:FastifyRequest)=>req.headers.cookie?.split(';').map(x=>x.trim()).find(x=>x.startsWith(cookie+'='))?.slice(cookie.length+1) ?? '';
  const flags='; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=';
  // Failed attempts per client IP (req.ip honours ADMIN_TRUSTED_PROXY_CIDRS). Without trusted-proxy settings
  // behind a reverse proxy every client shares the proxy address and therefore one counter.
  const failures=new Map<string,number[]>();
  // Budget for all clients together: many failures from many IPs slow down every login except those from
  // ADMIN_LOGIN_BUDGET_EXEMPT_CIDRS (e.g. the management network). Exempt clients are neither counted nor blocked
  // by it, so an attacker cannot lock the administrator out. The per-IP limit above still applies to everyone.
  // shortcut: counted per process, not across several admin instances; the shipped compose runs one.
  const exempt=new BlockList();
  for(const cidr of (process.env.ADMIN_LOGIN_BUDGET_EXEMPT_CIDRS??'').split(',').map(x=>x.trim()).filter(Boolean)){
    const [address,bits,...rest]=cidr.split('/'), family=isIP(address??'');
    if(!address||!family||rest.length||!/^(0|[1-9][0-9]*)$/.test(bits??'')||Number(bits)>(family===4?32:128)) throw new Error('Invalid ADMIN_LOGIN_BUDGET_EXEMPT_CIDRS entry');
    exempt.addSubnet(address,Number(bits),family===4?'ipv4':'ipv6');
  }
  const isExempt=(ip:string)=>{ const plain=ip.replace(/^::ffff:/i,''), family=isIP(plain); return !!family&&exempt.check(plain,family===4?'ipv4':'ipv6'); };
  const SHARED_LIMIT=30, SHARED_WINDOW_MS=300000;
  let shared:number[]=[];
  app.register(async scope=>{
    scope.addContentTypeParser('application/x-www-form-urlencoded',{parseAs:'string',bodyLimit:4096},(_req,body,done)=>done(null,new URLSearchParams(String(body))));
    scope.get('/login',async (req,res)=>res.type('text/html').send(page(langOf(req))));
    scope.post('/login',{bodyLimit:4096},async (req,res)=>{
      if (!(req.body instanceof URLSearchParams)) return res.code(415).send();
      const now=Date.now();
      for(const [ip,list] of failures){ const recent=list.filter(t=>now-t<60000); if(recent.length) failures.set(ip,recent); else failures.delete(ip); }
      const mine=failures.get(req.ip)??[];
      const counted=!isExempt(req.ip);
      shared=shared.filter(t=>now-t<SHARED_WINDOW_MS);
      if (counted && shared.length>=SHARED_LIMIT) return res.code(429).header('Retry-After','60').type('text/html').send(page(langOf(req),tl(langOf(req),'login.wait')));
      if (mine.length>=5) return res.code(429).header('Retry-After','60').type('text/html').send(page(langOf(req),tl(langOf(req),'login.wait')));
      if (!timingSafeEqual(expected,digest(req.body.get('username')??'',req.body.get('password')??''))) {
        if(!failures.has(req.ip) && failures.size>=1024) failures.delete(failures.keys().next().value!);
        failures.set(req.ip,[...mine,now]);
        if(counted) shared=[...shared,now].slice(-SHARED_LIMIT);
        return res.code(401).type('text/html').send(page(langOf(req),tl(langOf(req),'login.failed')));
      }
      failures.delete(req.ip);
      sessions.delete(token(req));
      for(const [id,end] of sessions) if(end<=now) sessions.delete(id);
      if(sessions.size>=32) sessions.delete(sessions.keys().next().value!);
      const id=randomBytes(32).toString('hex');
      sessions.set(id,now+3600000);
      return res.header('Set-Cookie',cookie+'='+id+flags+'3600').redirect('/',303);
    });
    scope.post('/logout',async (req,res)=>{
      if ((sessions.get(token(req))??0)>Date.now()) runAdminLogoutHooks(username);
      sessions.delete(token(req));
      return res.header('Set-Cookie',cookie+'='+flags+'0').redirect('/login',303);
    });
  });
  return { origin, authenticate(req:FastifyRequest) {
    if ((sessions.get(token(req))??0)<=Date.now()) return false;
    localActors.set(req.headers,username);
    return true;
  }};
}
