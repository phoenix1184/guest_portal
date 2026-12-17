import assert from 'node:assert/strict';
import test from 'node:test';
import { extendRouterExpiryComment } from '../../../prod/src/lib/prod-src-lib-access-extension-worker.js';

const oldAt=new Date('2026-01-02T03:04:05.006Z');
const newAt=new Date('2026-01-03T03:04:05.006Z');
const oldMarker='gp-expiry-v1='+oldAt.toISOString();
const newMarker='gp-expiry-v1='+newAt.toISOString();

test('expiry comment: replaces marker and preserves all surrounding text',()=>{
  const prefix='guest-activation:operation:1:2 | Notiz: Gast ';
  const suffix=' | weitere Notiz  ';
  assert.equal(extendRouterExpiryComment(prefix+' | '+oldMarker+suffix,oldAt,newAt),prefix+' | '+newMarker+suffix);
});
test('expiry comment: repeat after uncertain update is idempotent',()=>{
  const comment='guest-activation:operation:1:2 | '+oldMarker;
  const updated=extendRouterExpiryComment(comment,oldAt,newAt);
  assert.equal(extendRouterExpiryComment(updated,oldAt,newAt),updated);
});
test('expiry comment: appends to legacy and empty comments',()=>{
  assert.equal(extendRouterExpiryComment('legacy  ',oldAt,newAt),'legacy   | '+newMarker);
  assert.equal(extendRouterExpiryComment('',oldAt,newAt),newMarker);
  assert.equal(extendRouterExpiryComment(oldMarker,oldAt,newAt),newMarker);
});
for (const comment of [
  oldMarker+' | '+oldMarker,
  'gp-expiry-v2='+oldAt.toISOString(),
  'gp-expiry-v1=invalid',
  'gp-expiry-v1=2026-01-04T03:04:05.006Z',
  'prefix'+oldMarker,
  oldMarker+'suffix',
  oldMarker+' | gp-expiry-v2=unknown',
  'gp-expiry-v2=unknown | '+oldMarker
]) test('expiry comment: rejects conflicting or malformed marker / '+comment,()=>{
  assert.throws(()=>extendRouterExpiryComment(comment,oldAt,newAt),/ROUTER_EXPIRY_CHANGED/);
});
for (const comment of [undefined,null,42,{},'x'.repeat(4097)]) {
  test('expiry comment: rejects invalid comment / '+typeof comment+'/'+String(comment).length,()=>{
    assert.throws(()=>extendRouterExpiryComment(comment,oldAt,newAt),/INVALID_ROUTER_COMMENT/);
  });
}
for (const [previous,next] of [
  [oldAt,oldAt],[newAt,oldAt],[new Date(NaN),newAt],[oldAt,new Date(NaN)]
]) test('expiry comment: rejects invalid or non-increasing dates / '+String(previous)+' / '+String(next),()=>{
  assert.throws(()=>extendRouterExpiryComment(oldMarker,previous!,next!),/INVALID_ROUTER_EXPIRY/);
});
