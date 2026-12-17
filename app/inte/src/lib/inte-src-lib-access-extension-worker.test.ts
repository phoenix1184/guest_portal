import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { Script } from 'node:vm';
import ts from 'typescript';
import type { startAccessExtensionWorker, ExtensionRouter } from '../../../prod/src/lib/prod-src-lib-access-extension-worker.js';

const source=readFileSync('prod/src/lib/prod-src-lib-access-extension-worker.ts','utf8');
const tree=ts.createSourceFile('worker.ts',source,ts.ScriptTarget.ES2022,true);
const body=tree.statements.filter(node=>!ts.isImportDeclaration(node)).map(node=>node.getFullText(tree)).join('');
const js=ts.transpileModule(body,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText;

async function runFixture(limit:number,reason:string|null) {
  const previous=new Date(Date.now()+3600000),next=new Date(previous.getTime()+86400000);
  const username='guest-1-2-abcdef12';
  const target={hotspot_login_id:3,device_id:2,mikrotik_username:username,mikrotik_user_id:'*A1',previous_ends_at:previous,new_ends_at:next,desired_limit_seconds:null,router_confirmed_at:null};
  const state={limit,sets:0,checks:0,releases:0,status:'pending',error:null as unknown,review:false,events:[] as string[],unexpected:[] as string[]};
  const result=(rows:unknown[]=[])=>({rows,rowCount:rows.length});
  async function query(sql:string,values:unknown[]=[]) {
    if(sql==='SELECT id,status FROM public.guest_access_extensions LIMIT 0') return result();
    if(sql.startsWith('SELECT id,registration_id FROM public.guest_access_extensions')) return result([{id:'extension-1',registration_id:1}]);
    if(sql.includes('pg_try_advisory_lock')) return result([{locked:true}]);
    if(sql.includes('pg_advisory_unlock')) {state.events.push('unlock');return result();}
    if(sql.startsWith('SELECT e.*')) return result([{registration_status:'verified',access_revoked_at:null,current_deadline:previous,previous_expires_at:previous,registration_expires_at:previous,new_expires_at:next,duration_hours:24,requested_by:'test-admin'}]);
    if(sql.startsWith('SELECT id FROM public.guest_activation_operations')) return result();
    if(sql.startsWith('SELECT * FROM public.guest_access_extension_targets')) return result([target]);
    if(sql.startsWith('SELECT id,device_id')) return result([{id:3,device_id:2,mikrotik_username:username,mikrotik_user_id:'*A1',ends_at:previous}]);
    if(sql.startsWith('UPDATE public.guest_access_extensions SET attempt_count')) return result();
    if(sql.startsWith('UPDATE public.guest_access_extension_targets SET desired_limit_seconds')) {state.events.push('persist-limit');return result();}
    if(sql.startsWith('UPDATE public.guest_access_extension_targets SET router_confirmed_at')) {state.events.push('confirm-target');return result();}
    if(sql==='BEGIN'||sql==='COMMIT'||sql==='ROLLBACK') {state.events.push(sql);return result();}
    if(sql.startsWith('SET LOCAL')) return result();
    if(sql.startsWith('UPDATE public.hotspot_logins')) {state.events.push('update-login');return result([{id:3}]);}
    if(sql.startsWith('UPDATE public.guest_activation_operations')) return result();
    if(sql.startsWith('UPDATE public.registrations')) {state.events.push('update-registration');return result([{id:1}]);}
    if(sql.startsWith("UPDATE public.guest_access_extensions SET status='succeeded'")) {state.status='succeeded';return result();}
    if(sql.startsWith('INSERT INTO public.admin_audit_log')) {state.events.push('audit');return result();}
    if(sql.startsWith('UPDATE public.guest_access_extensions SET status=CASE')) {state.error=values[1];state.review=values[2]===true;state.status=state.review?'needs_review':'retry_pending';return result();}
    state.unexpected.push(sql);throw new Error('UNEXPECTED_TEST_SQL');
  }
  const pool={query,connect:async()=>({query,release:()=>{state.releases++;}})};
  const router:ExtensionRouter={
    read:async()=>state.limit,
    set:async(_name,_id,seconds)=>{state.sets++;state.events.push('set-limit');state.limit=seconds;},
    ensureExpiry:async(name,id,oldAt,newAt)=>{
      state.checks++;state.events.push('check-expiry');
      assert.equal(name,username);assert.equal(id,'*A1');
      assert.equal(oldAt.getTime(),previous.getTime());assert.equal(newAt.getTime(),next.getTime());
      if(reason) throw new Error(reason);
    }
  };
  const exports:Record<string,unknown>={};
  new Script(js).runInNewContext({exports,pool,Error,Date,process:{env:{APP_ENV:'test'}}},{timeout:1000});
  await (exports.startAccessExtensionWorker as typeof startAccessExtensionWorker)({info:()=>{},error:()=>{}},{once:true,router});
  assert.deepEqual(state.unexpected,[]);assert.equal(state.releases,1);
  assert.equal(state.checks,1);assert.equal(state.events.at(-1),'unlock');
  return state;
}
for(const limit of [0,86400]) {
  test('Extension worker: confirms expiry before DB commit / '+limit,async()=>{
    const s=await runFixture(limit,null);
    assert.equal(s.status,'succeeded');assert.equal(s.sets,limit===0?0:1);
    assert.equal(s.limit,limit===0?0:172800);
    assert.ok(s.events.indexOf('check-expiry')<s.events.indexOf('confirm-target'));
    assert.ok(s.events.indexOf('confirm-target')<s.events.indexOf('BEGIN'));
    assert.ok(s.events.indexOf('update-registration')<s.events.indexOf('COMMIT'));
    assert.ok(s.events.includes('audit'));assert.ok(!s.events.includes('ROLLBACK'));
    if(limit) assert.ok(s.events.indexOf('persist-limit')<s.events.indexOf('set-limit'));
  });
  for(const reason of ['ROUTER_EXPIRY_CHANGED','ROUTER_UPDATE_UNCONFIRMED']) test('Extension worker: expiry failure blocks DB completion / '+limit+'/'+reason,async()=>{
    const s=await runFixture(limit,reason);
    assert.equal(s.status,reason==='ROUTER_EXPIRY_CHANGED'?'needs_review':'retry_pending');
    assert.equal(s.error,reason==='ROUTER_EXPIRY_CHANGED'?reason:'ROUTER_UNAVAILABLE');
    for(const event of ['confirm-target','BEGIN','update-login','update-registration','audit','COMMIT']) assert.ok(!s.events.includes(event),event);
    assert.ok(s.events.includes('ROLLBACK'));
  });
}
