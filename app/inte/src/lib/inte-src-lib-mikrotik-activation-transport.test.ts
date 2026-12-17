import assert from 'node:assert/strict';
import test from 'node:test';
import { MikroTikClient } from '../../../prod/src/lib/prod-src-lib-mikrotik-client.js';

for (const mode of ['success','wrong_id','wrong_profile','malformed','duplicate','lookup_failure'] as const) {
  test('MikroTik activation transport: '+mode,async(t)=>{
    const requests: { method:string; path:string }[]=[];
    const username='guest-10-20-a1b2c3d4';
    const client=new MikroTikClient({ baseUrl:'http://mikrotik.example.test/rest',username:'test-api',password:'test-only-password',timeoutMs:500 },async(input,init)=>{
      const method=init?.method ?? 'GET';
      const path=new URL(String(input)).pathname;
      requests.push({ method,path });
      if(method==='PUT' && path==='/rest/ip/hotspot/user') {
        const body=JSON.parse(String(init?.body));
        assert.equal(body.name,username);
        assert.equal(body.profile,'guest');
        assert.equal(body['limit-uptime'],'300s');
        assert.equal(body.comment,'test-activation-reference');
        return Response.json({ '.id':'*A1' });
      }
      assert.equal(method,'POST');
      assert.equal(path,'/rest/ip/hotspot/user/print');
      assert.deepEqual(JSON.parse(String(init?.body)),{ '.proplist':['.id','name','profile'],'.query':[`name=${username}`] });
      if(mode==='lookup_failure') return Response.json({ error:'test unavailable' },{ status:503 });
      const account={ '.id':mode==='wrong_id'?'*A2':'*A1',name:username,profile:mode==='wrong_profile'?'foreign':'guest' };
      return Response.json(mode==='malformed'?{ unexpected:true }:mode==='duplicate'?[account,account]:[account]);
    },{ allowTestTransport:true });
    try {
      const pending=client.guestActivationTransport().create({ username,password:'test-only-credential',profile:'guest',limitUptime:'300s',comment:'test-activation-reference' });
      if(mode==='success') assert.deepEqual(await pending,{ id:'*A1',username,profile:'guest' });
      else {
        const expected=mode==='wrong_id' || mode==='wrong_profile'?'ROUTER_IDENTITY_MISMATCH':mode==='lookup_failure'?'MikroTik API error: 503':'INVALID_ROUTER_STATE';
        await assert.rejects(pending,error=>{
          const message=error instanceof Error?error.message:'';
          t.diagnostic(JSON.stringify({ event:'expected_transport_rejection',test:mode,category:expected,matched:message.startsWith(expected),stack:error instanceof Error?error.stack?.split('\n').filter(line=>/^\s+at /.test(line)).slice(0,5):[] }));
          return message.startsWith(expected);
        });
      }
      assert.deepEqual(requests,[{ method:'PUT',path:'/rest/ip/hotspot/user' },{ method:'POST',path:'/rest/ip/hotspot/user/print' }]);
    } finally {
      t.diagnostic(JSON.stringify({ event:'mikrotik_activation_transport_trace',test:mode,requests,createCount:requests.filter(request=>request.method==='PUT').length }));
    }
  });
}
