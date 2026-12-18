import assert from 'node:assert/strict';
import test from 'node:test';
import { orchestrateGuestActivation, type ActivationOrchestrationPorts } from '../../../prod/src/lib/prod-src-lib-guest-activation-orchestrator.js';

function fixture(existing = false) {
  const calls: string[] = [];
  const claim = { registrationId:1,deviceId:2,operationId:'00000000-0000-4000-8000-000000000001',claimToken:'00000000-0000-4000-8000-000000000002' };
  const user = { id:'*A1',username:'guest-1-2-00000000' };
  const connection = { status:'ok' as const,message:'ok',registrationId:1,deviceId:2,profile:'guest',startsAt:'2026-01-01T00:00:00.000Z',endsAt:'2026-01-02T00:00:00.000Z' };
  const ports: ActivationOrchestrationPorts = {
    prepare:async()=>{ calls.push('prepare'); },
    claim:async()=>{ calls.push('claim'); return claim; },
    authorize:async(c,step)=>{ assert.equal(c,claim); calls.push('authorize:'+step); },
    lookupOwnedUser:async()=>{ calls.push('lookup'); return existing?user:null; },
    createUser:async()=>{ calls.push('create'); return user; },
    recordUser:async(c,u)=>{ assert.equal(c,claim); assert.equal(u,user); calls.push('record'); },
    persist:async()=>{ calls.push('persist'); },
    login:async()=>{ calls.push('login'); },
    finish:async()=>{ calls.push('finish'); return connection; },
    defer:async(c,code)=>{ assert.equal(c,claim); calls.push('defer:'+code); return true; }
  };
  return { calls,ports,connection };
}

test('orchestrator: create follows authorization; finish follows successful login',async()=>{
  const f=fixture();
  assert.deepEqual(await orchestrateGuestActivation(f.ports),{ status:'ok',connection:f.connection });
  assert.deepEqual(f.calls,['prepare','claim','authorize:lookup','lookup','authorize:create','create','record','persist','authorize:login','login','finish']);
});
test('orchestrator: existing account is never created again',async()=>{
  const f=fixture(true);
  await orchestrateGuestActivation(f.ports);
  assert.deepEqual(f.calls,['prepare','claim','authorize:lookup','lookup','record','persist','authorize:login','login','finish']);
});
test('orchestrator: no claim means no router activity',async()=>{
  const f=fixture(); f.ports.claim=async()=>null;
  assert.deepEqual(await orchestrateGuestActivation(f.ports),{ status:'not_claimed' });
  assert.deepEqual(f.calls,['prepare']);
});
for (const [stage,code] of [
  ['lookupOwnedUser','ACTIVATION_LOOKUP_FAILED'],['createUser','ACTIVATION_CREATE_UNCERTAIN'],
  ['recordUser','ACTIVATION_IDENTITY_RECORD_FAILED'],['persist','ACTIVATION_PERSIST_FAILED'],
  ['login','ACTIVATION_LOGIN_FAILED'],['finish','ACTIVATION_FINISH_FAILED']
] as const) {
  test('orchestrator: '+stage+' failure stops progress and preserves original error',async()=>{
    const f=fixture(); const error=new Error('simulated failure');
    f.ports[stage]=async()=>{ throw error; };
    await assert.rejects(orchestrateGuestActivation(f.ports),e=>e===error);
    assert.equal(f.calls.at(-1),'defer:'+code);
    assert.equal(f.calls.includes('finish'),false);
    assert.ok(f.calls.filter(c=>c==='create').length<=1);
  });
}
test('orchestrator: revoked claim prevents login after persistence',async()=>{
  const f=fixture();
  f.ports.authorize=async(_,step)=>{ if(step==='login') throw new Error('STALE_ACTIVATION_CLAIM'); };
  await assert.rejects(orchestrateGuestActivation(f.ports),/STALE_ACTIVATION_CLAIM/);
  assert.ok(f.calls.includes('persist'));
  assert.equal(f.calls.includes('login'),false);
  assert.equal(f.calls.includes('finish'),false);
});
test('orchestrator: failed defer preserves the router error',async()=>{
  const f=fixture(); const error=new Error('router timeout');
  f.ports.createUser=async()=>{ throw error; };
  f.ports.defer=async()=>{ throw new Error('database unavailable'); };
  await assert.rejects(orchestrateGuestActivation(f.ports),e=>e===error);
  assert.equal(f.calls.includes('persist'),false);
  assert.equal(f.calls.includes('login'),false);
});
test('orchestrator: failed defer is logged with a sanitized code only',async()=>{
  const f=fixture(); const lines:string[]=[]; const original=console.error;
  f.ports.createUser=async()=>{ throw new Error('router timeout'); };
  f.ports.defer=async()=>{ throw new Error('secret-detail-from-database'); };
  console.error=(line:unknown)=>{ lines.push(String(line)); };
  try { await assert.rejects(orchestrateGuestActivation(f.ports),/router timeout/); } finally { console.error=original; }
  assert.equal(lines.length,1);
  assert.match(lines[0],/"event":"activation_defer_failed"/);
  assert.doesNotMatch(lines[0],/secret-detail/);
});
