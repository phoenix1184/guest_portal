import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { Script } from 'node:vm';
import ts from 'typescript';
import type { ExtensionRouter } from '../../../prod/src/lib/prod-src-lib-access-extension-worker.js';

const source=readFileSync('prod/src/lib/prod-src-lib-access-extension-worker.ts','utf8');
const tree=ts.createSourceFile('worker.ts',source,ts.ScriptTarget.ES2022,true);
const body=tree.statements.filter(node=>!ts.isImportDeclaration(node)).map(node=>node.getFullText(tree)).join('');
const js=ts.transpileModule(body,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText;
const previous=new Date('2026-01-02T00:00:00.000Z'),next=new Date('2026-01-03T00:00:00.000Z');
const username='guest-1-2-abcdef12',id='*A1';
const oldComment='guest-activation:operation:1:2 | gp-expiry-v1='+previous.toISOString()+' | note';
const newComment=oldComment.replace(previous.toISOString(),next.toISOString());
function fixture(limit='1d') {
  const state={comment:oldComment,limit,id,reads:0,patches:0,ignore:false,loseReply:false,changeLimit:false,corruptReadback:false};
  const transport=async(_url:string,init:{method:string;body:string})=>{
    const payload=JSON.parse(init.body);
    if(init.method==='POST') {
      state.reads++;
      assert.ok(payload['.proplist'].includes('comment'));
      return {ok:true,json:async()=>[{'.id':state.id,name:username,'limit-uptime':state.limit,comment:state.corruptReadback&&state.reads>1?'changed':state.comment}]};
    }
    assert.equal(init.method,'PATCH');
    assert.deepEqual(Object.keys(payload),['comment']);
    state.patches++;
    if(!state.ignore) state.comment=payload.comment;
    if(state.changeLimit) state.limit='2d';
    if(state.loseReply) {state.loseReply=false;throw new Error('SIMULATED_LOST_REPLY');}
    return {ok:true};
  };
  const exports:Record<string,unknown>={};
  new Script(js).runInNewContext({exports,Buffer,AbortSignal,Error,Date,process:{env:{APP_ENV:'test-adapter'}},
    config:{mikrotik:{baseUrl:'https://router.invalid',username:'test',password:'test'}},
    createMikrotikFetch:()=>transport,readMikrotikTlsConfig:()=>({})},{timeout:1000});
  const router=(exports.createExtensionRouter as ()=>ExtensionRouter)();
  return {state,run:()=>router.ensureExpiry(username,id,previous,next)};
}
for(const limit of ['1d','0s']) test('Extension transport: confirms comment and preserves uptime limit / '+limit,async()=>{
  const f=fixture(limit);await f.run();
  assert.equal(f.state.comment,newComment);assert.equal(f.state.limit,limit);
  assert.equal(f.state.patches,1);assert.equal(f.state.reads,2);
});
test('Extension transport: already updated marker needs no PATCH but is read back',async()=>{
  const f=fixture();f.state.comment=newComment;await f.run();
  assert.equal(f.state.patches,0);assert.equal(f.state.reads,2);
});
test('Extension transport: lost PATCH reply is recoverable without another write',async()=>{
  const f=fixture();f.state.loseReply=true;
  await assert.rejects(f.run(),/SIMULATED_LOST_REPLY/);await f.run();
  assert.equal(f.state.comment,newComment);assert.equal(f.state.patches,1);
});
for(const mode of ['ignore','corruptReadback','changeLimit'] as const) test('Extension transport: unconfirmed update rejects / '+mode,async()=>{
  const f=fixture();f.state[mode]=true;
  await assert.rejects(f.run(),mode==='changeLimit'?/ROUTER_LIMIT_CHANGED/:/ROUTER_UPDATE_UNCONFIRMED/);
});
test('Extension transport: conflicting marker rejects before PATCH',async()=>{
  const f=fixture();f.state.comment='gp-expiry-v1=2026-01-04T00:00:00.000Z';
  await assert.rejects(f.run(),/ROUTER_EXPIRY_CHANGED/);assert.equal(f.state.patches,0);
});
test('Extension transport: foreign router identity rejects before PATCH',async()=>{
  const f=fixture();f.state.id='*B1';
  await assert.rejects(f.run(),/ROUTER_IDENTITY_MISMATCH/);assert.equal(f.state.patches,0);
});
