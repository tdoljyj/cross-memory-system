import test from 'node:test';
import assert from 'node:assert/strict';
import {REQUEST_CONTRACT,RESPONSE_CONTRACT,validateRequest,validateResponse} from '../src/mailbox.mjs';
import {Companion} from '../src/companion.mjs';
import {lane} from '../src/companion-main.mjs';

const start=Date.parse('2026-11-03T12:21:46.690Z');
const request={contract:REQUEST_CONTRACT,requestId:'abc0f111-867b-44ad-aa49-37c91a90fb03',kind:'memory-ready',
  batchId:'0000000000000000-000000000000',createdAt:new Date(start).toISOString(),deadline:new Date(start+120000).toISOString()};
const response=(fields={},now=start)=>({contract:RESPONSE_CONTRACT,requestId:request.requestId,kind:request.kind,
  ok:true,code:null,proof:null,directory:null,verified:null,usage:null,pull:null,jobTree:null,memory:null,prune:null,
  observedAt:new Date(now).toISOString(),...fields});

// PR-A: no answer carries a PR read any more (the pull went with the old road); every reply must say pull: null, and the other
// response guards stay closed. The merged/ref-move pull metadata the old tests exercised is gone from the contract.
test('a response carries no pull and every other response guard stays closed',()=>{
  const ok=response();
  assert.equal(validateResponse(ok,request),ok);
  assert.equal(ok.pull,null);
  assert.equal(RESPONSE_CONTRACT,'whimwren.independent-ci.resident-companion-response/4');
  assert.throws(()=>validateResponse(response({pull:{number:984,state:'merged',mergeSha:'1eabe1cbd887d8d8166e7cf6b78c57b0948e4a42'}}),request),{code:'MAILBOX_RESPONSE_PULL_REFUSED'});
  assert.throws(()=>validateResponse({...response(),extra:true},request),{code:'MAILBOX_RESPONSE_KEYS_REFUSED'});
  assert.throws(()=>validateResponse(response({requestId:'00000000-0000-4000-8000-000000000000'}),request),{code:'MAILBOX_RESPONSE_IDENTITY_REFUSED'});
  assert.throws(()=>validateResponse(response({ok:'true'}),request),{code:'MAILBOX_RESPONSE_STATUS_REFUSED'});
  assert.throws(()=>validateResponse(response({proof:{linuxUnitsInactive:true}}),request),{code:'MAILBOX_RESPONSE_PROOF_REFUSED'});
  assert.throws(()=>validateResponse(response({usage:{bytes:-1,directories:0}}),request),{code:'MAILBOX_RESPONSE_USAGE_REFUSED'});
});

test('request contract: the exact resident->companion request is accepted and every other shape refused',()=>{
  assert.equal(validateRequest(request),request);
  const refuses=(value,code)=>assert.throws(()=>validateRequest(value),{code});
  refuses({...request,kind:'relay-pump'},'MAILBOX_REQUEST_KIND_REFUSED');
  refuses({...request,requestId:'not-a-uuid'},'MAILBOX_REQUEST_IDENTITY_REFUSED');
  refuses({...request,contract:'whimwren.independent-ci.resident-companion-request/0'},'MAILBOX_REQUEST_IDENTITY_REFUSED');
  refuses({...request,batchId:'not-a-batch'},'MAILBOX_BATCH_ID_REFUSED');
  refuses({...request,deadline:request.createdAt},'MAILBOX_REQUEST_TIME_REFUSED');
  refuses({...request,extra:true},'MAILBOX_REQUEST_KEYS_REFUSED');
});

test('real step still refuses expired requests without calling the PR handler',async()=>{
  let calls=0,answer=null;
  const now=Date.parse(request.deadline)+1;
  const companion=new Companion({cfg:{},clock:()=>now,mailbox:{beat:async()=>{},pending:async()=>[request],
    respond:async(q,fields)=>{answer=validateResponse(response({ok:false,pull:null,...fields},now),q);}},
    run:async()=>{calls++;throw Error('EXPIRED_HANDLER_FORBIDDEN');}});
  await companion.step();
  assert.equal(calls,0);assert.equal(answer.ok,false);assert.equal(answer.code,'COMPANION_REQUEST_EXPIRED');
});
