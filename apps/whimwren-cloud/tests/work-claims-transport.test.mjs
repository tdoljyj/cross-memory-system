import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { readFileSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { loadContinuityWorker } from './worker-continuity-loader.mjs';
import { contractVersionOf } from '../scripts/verify-served-agent-contract.mjs';

// Task 6dfd7560: every resume reports the component versions the build was made from.
const WHIMWREN_COMPONENTS = {
  schema: 'whimwren.components/1',
  versions: Object.fromEntries(JSON.parse(readFileSync(new URL('../../../config/whimwren-components.json', import.meta.url), 'utf8'))
    .components.map((c) => [c.id, String(c.version)])),
  source_commit: null,
};
const CONTRACT_SOURCE = (await readFile(new URL('../../../protocol/agent/agent-contract.md', import.meta.url), 'utf8')).replace(/\r\n/g, '\n');
const CONTRACT_VERSION = contractVersionOf(CONTRACT_SOURCE);
const CONTRACT_SHA256 = createHash('sha256').update(CONTRACT_SOURCE).digest('hex');

// Work Claim Admission v0.1, step 2: the five work-claim tools and the resume
// fold-in over the Worker transport. The database side is covered by
// currentness-work-claims-db.test.mjs; here every RPC is mocked.

const assets = { WHIMWREN_DB_GATEWAY_TOKEN: "test-worker-gateway", ASSETS: { fetch: async () => new Response('Not found', { status: 404 }) } };
const enabled = { ...assets, PROJECT_VIEWS_V2: 'true', WHIMWREN_WORK_CLAIMS_V1: 'true' };
const disabled = { ...assets, PROJECT_VIEWS_V2: 'true' };
const ctx = { waitUntil() {}, passThroughOnException() {} };
const bindingToken = `whimwren_bnd_${'w'.repeat(43)}`;
// worker/credential-prefix.ts LEASE_KEY_PATTERN
const LEASE_KEY_PATTERN = '^whimwren_lk_[0-9a-f]{64}$';
const oauthToken = 'account-or-legacy-oauth-token';
const WORK_TOOLS = ['whimwren_work_claim', 'whimwren_work_renew', 'whimwren_work_release', 'whimwren_work_verify', 'whimwren_work_takeover'];
const RESUME_NEXT_STEP = "Claims this session made or took over: renew from 30 minutes before expires_at, as in your notes. A claim in your notes that is not listed has ended: if work remains, claim the Task again before writing. Leave other sessions' claims alone.";
const require=createRequire(import.meta.url);

function mcp(token, name, args = {}, id = 1) {
  return new Request('https://whimwren.test/mcp', {
    method: 'POST',
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: name, arguments: args } }),
  });
}
function list(token) {
  return new Request('https://whimwren.test/mcp', {
    method: 'POST',
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
}
function mockFetch(handler) {
  const previous = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (input, init = {}) => {
    const rpc = /\/rpc\/([^/?]+)$/.exec(String(input))?.[1];
    const body = JSON.parse(init.body);
    calls.push({ rpc, body, tool: body.p_tool ?? null });
    return handler({ rpc, body, calls });
  };
  return { calls, restore: () => { globalThis.fetch = previous; } };
}

test('work claim tools are advertised only behind WHIMWREN_WORK_CLAIMS_V1, with the right scopes and hints', async () => {
  const worker = await loadContinuityWorker();
  const on = (await (await worker.fetch(list(bindingToken), enabled, ctx)).json()).result.tools;
  const off = (await (await worker.fetch(list(bindingToken), disabled, ctx)).json()).result.tools;
  for (const name of WORK_TOOLS) {
    assert.ok(on.some((tool) => tool.name === name), `${name} advertised when enabled`);
    assert.ok(!off.some((tool) => tool.name === name), `${name} hidden when disabled`);
  }
  // Task 7a226a65: whimwren_script_identity_register is shown behind the same flag.
  assert.equal(off.length + WORK_TOOLS.length + 1, on.length, 'the flag adds exactly the five tools and whimwren_script_identity_register');
  assert.ok(on.some((tool) => tool.name === 'whimwren_script_identity_register') && !off.some((tool) => tool.name === 'whimwren_script_identity_register'));
  const byName = Object.fromEntries(on.map((tool) => [tool.name, tool]));
  assert.deepEqual(byName.whimwren_work_verify._meta['whimwren/requiredScopes'], ['context:read']);
  assert.equal(byName.whimwren_work_verify.annotations.readOnlyHint, false, 'qualified CI resolve can bind a relation');
  assert.equal(byName.whimwren_work_verify.annotations.idempotentHint, true);
  assert.equal(byName.whimwren_work_verify.inputSchema.properties.pr_ref.pattern, '^[A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100}#[0-9]{1,10}$');
  assert.equal(byName.whimwren_work_verify.annotations.destructiveHint, false);
  for (const name of ['whimwren_work_claim', 'whimwren_work_renew', 'whimwren_work_release', 'whimwren_work_takeover']) {
    assert.deepEqual(byName[name]._meta['whimwren/requiredScopes'], ['context:write'], name);
    assert.equal(byName[name].annotations.readOnlyHint, false, name);
    assert.match(byName[name].description, /Required Whimwren scope: context:write\.$/);
  }
  assert.equal(byName.whimwren_work_takeover.annotations.destructiveHint, true, 'takeover supersedes another claim');
  assert.equal(byName.whimwren_work_claim.annotations.idempotentHint, true);
  assert.equal(byName.whimwren_work_renew.annotations.idempotentHint, false);
  assert.deepEqual(byName.whimwren_work_claim.inputSchema.required, ['task_id', 'write_set', 'idempotency_key', 'holder_label']);
  const alternatives=byName.whimwren_work_renew.inputSchema.anyOf;
  const normal=alternatives.at(-1);
  assert.deepEqual(normal.not,{required:['action']});
  assert.deepEqual(normal.required,['claim_id','fence','lease_version','progress_ref']);
  const commands=Object.fromEntries(alternatives.slice(0,-1).map(branch=>[branch.properties.action.const,branch.required]));
  for(const branch of alternatives) {
    assert.equal(branch.type,'object');assert.equal(branch.additionalProperties,false);
    for(const [name,definition] of Object.entries(byName.whimwren_work_renew.inputSchema.properties))
      if(name!=='action') assert.deepEqual(branch.properties[name],definition,'complete branch preserves '+name);
  }
  assert.deepEqual(commands.prepare_handover,['action','claim_id','fence','holder_label','idempotency_key']);
  assert.deepEqual(commands.offer_handover,['action','request_id','lease_key']);
  assert.deepEqual(commands.accept_handover,['action','request_id','receiver_key']);
  assert.deepEqual(byName.whimwren_work_release.inputSchema.required, ['claim_id', 'fence', 'outcome']);
  const verifySchema=byName.whimwren_work_verify.inputSchema;
  assert.equal(verifySchema.type,'object');
  assert.equal(verifySchema.required,undefined,'claim_id belongs only to normal verify');
  assert.equal(verifySchema.additionalProperties,false);
  assert.equal(verifySchema.properties.scope.default,undefined,'Host union must never default an unknown resolve scope');
  assert.deepEqual(verifySchema.anyOf[0].required,['claim_id']);
  assert.deepEqual(verifySchema.anyOf[0].not,{required:['action']});
  assert.deepEqual(verifySchema.anyOf[1].required,['action','pr_ref','head_sha','base_sha','target_branch']);
  assert.deepEqual(verifySchema.anyOf[2].required,['action','scope','claim_id','fence','execution_epoch','lease_version','changed_paths','lease_key']);
  for(const branch of verifySchema.anyOf) {
    assert.equal(branch.type,'object');assert.equal(branch.additionalProperties,false);
    for(const name of Object.keys(branch.properties)) assert.ok(Object.hasOwn(verifySchema.properties,name),'outer Host properties preserve '+name);
  }
  assert.deepEqual(byName.whimwren_work_takeover.inputSchema.required, ['claim_id', 'idempotency_key', 'holder_label']);
  assert.deepEqual(byName.whimwren_work_release.inputSchema.properties.outcome.enum, ['completed', 'abandoned', 'draining']);
  for (const name of WORK_TOOLS) assert.equal(byName[name].inputSchema.additionalProperties, false, name);
  // Existing renewal/release compatibility remains; only the explicit holder
  // edit branch adds the private key to verification, never normal or resolve.
  for (const name of ['whimwren_work_renew', 'whimwren_work_release']) {
    // 489152fa B6 PR-3a/3b: the published pattern accepts the old and new prefix
    assert.equal(byName[name].inputSchema.properties.lease_key.pattern, LEASE_KEY_PATTERN, name);
    const required=name==='whimwren_work_renew'?normal.required:byName[name].inputSchema.required;
    assert.ok(!required.includes('lease_key'), name);
  }
  for (const name of ['whimwren_work_claim', 'whimwren_work_takeover']) {
    assert.equal(byName[name].inputSchema.properties.lease_key, undefined, name);
  }
  assert.equal(verifySchema.properties.lease_key.pattern, LEASE_KEY_PATTERN);
  // only whimwren_lk_ is accepted
  assert.equal(new RegExp(verifySchema.properties.lease_key.pattern).test(`whimwren_lk_${'a'.repeat(64)}`), true);
  assert.equal(new RegExp(verifySchema.properties.lease_key.pattern).test(`clued_lk_${'a'.repeat(64)}`), false);
  assert.equal(new RegExp(verifySchema.properties.lease_key.pattern).test(`whimwren_lk_${'a'.repeat(63)}`), false);
  for(const branch of verifySchema.anyOf.slice(0,2)) assert.equal(branch.properties.lease_key,false);
  assert.ok(byName.whimwren_work_renew.inputSchema.properties.holder_session_ref);
  // The self-reported holder label (migration 20261005200000) on claim, takeover and renew.
  for (const name of ['whimwren_work_claim', 'whimwren_work_takeover', 'whimwren_work_renew']) {
    const props = byName[name].inputSchema.properties;
    assert.deepEqual([props.holder_label.maxLength, props.holder_client.maxLength, props.holder_session_title.maxLength],
      [200, 80, 200], name);
  }
  assert.match(byName.whimwren_work_renew.description, /work_claim_lease_key_required/);
  assert.match(byName.whimwren_work_claim.description, /lease_key is the claim's private key: keep it in your own context and compaction summary, copied exactly at every compaction, and nowhere else;/);
  assert.match(byName.whimwren_work_claim.description, /A continuation takes none/);
  assert.match(byName.whimwren_work_release.inputSchema.properties.evidence_ref.description, /continue without a token/);
  assert.equal(byName.whimwren_work_claim._meta['whimwren/scopeEnforcement'], 'server-side');
});

test('verify schema keeps complete Host properties and closed normal/resolve/edit alternatives without a resolve scope default',async()=>{
  const worker=await loadContinuityWorker();
  const tools=(await (await worker.fetch(list(bindingToken),enabled,ctx)).json()).result.tools;
  const schema=tools.find(tool=>tool.name==='whimwren_work_verify').inputSchema;
  const Ajv=require('ajv');
  const ajv=new Ajv({allErrors:true,useDefaults:true,formats:{uuid:/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i}});
  const validate=ajv.compile(schema), [normal,resolve,edit]=schema.anyOf;
  const claim_id='22222222-2222-4222-8222-222222222222';
  const lookup={action:'resolve_pr_claim',pr_ref:'owner/repository#12',head_sha:'a'.repeat(40),base_sha:'b'.repeat(40),target_branch:'main'};
  const normalInput={claim_id,changed_paths:['source/file.mjs'],head_sha:'a'.repeat(7),base_sha:'b'.repeat(64),pr_ref:'owner/repository#0'};
  const editing={action:'verify_edit',scope:'global',claim_id,fence:2,execution_epoch:3,lease_version:4,
    changed_paths:['source/file.mjs'],lease_key:'whimwren_lk_'+'e'.repeat(64)};
  const project=(properties,input)=>Object.fromEntries(Object.entries(input).filter(([key])=>Object.hasOwn(properties,key)));
  const cases=[normalInput,lookup,{...lookup,read_only:true},{...lookup,read_only:false},{...lookup,scope:'global'},
    {...lookup,scope:'project:55555555-5555-4555-8555-555555555555'},editing,{...editing,changed_paths:[]}];
  for(const input of cases) {
    const fresh=structuredClone(input);
    assert.equal(validate(fresh),true,JSON.stringify(validate.errors));
    assert.deepEqual(fresh,input,'AJV must not inject a scope into resolve or otherwise alter business input');
    assert.deepEqual(project(schema.properties,input),input,'a Host that projects only outer properties loses no fields');
    const branch=input.action==='verify_edit'?edit:input.action?resolve:normal;
    assert.deepEqual(project(branch.properties,input),input,'independent alternative normalization loses no fields');
  }
  assert.equal(schema.properties.scope.default,undefined);assert.equal(resolve.properties.scope.default,undefined);
  assert.equal(edit.properties.scope.default,undefined,'editing always requires the actual explicit Task scope');
  assert.equal(normal.properties.scope.default,'global','legacy normal verification keeps its original context semantics');
  assert.equal(resolve.properties.claim_id,false);assert.equal(resolve.properties.changed_paths,false);
  assert.equal(resolve.properties.mechanical_paths_proven,false);
  assert.equal(resolve.properties.mechanical_policy,false);
  const published={text:'{}',sha256:'a'.repeat(64),base_sha:'b'.repeat(40),base_committed_at:'2026-11-12T00:00:00Z'};
  assert.equal(validate({...normalInput,mechanical_policy:published}),true,'CI admission publishes the trusted list on normal verification');
  assert.equal(validate({...normalInput,mechanical_policy:{...published,extra:true}}),false);
  assert.equal(validate({...lookup,mechanical_policy:published}),false);
  assert.equal(schema.properties.head_sha.pattern,'^[0-9a-f]{7,64}$');
  assert.equal(resolve.properties.head_sha.pattern,'^[0-9a-f]{40}$');
  assert.equal(resolve.properties.base_sha.pattern,'^[0-9a-f]{40}$');
  for(const key of ['action','pr_ref','head_sha','base_sha','target_branch']) {
    const missing={...lookup};delete missing[key];assert.equal(validate(missing),false,'resolve missing '+key);
  }
  for(const key of ['action','scope','claim_id','fence','execution_epoch','lease_version','changed_paths','lease_key']){
    const missing={...editing};delete missing[key];assert.equal(validate(missing),false,'edit missing '+key);
  }
  for(const extra of [{pr_ref:lookup.pr_ref},{head_sha:lookup.head_sha},{base_sha:lookup.base_sha},
    {target_branch:'main'},{mechanical_paths_proven:['generated/file']},{read_only:true},{terminal_release_ready:true},
    {fence:0},{execution_epoch:0},{lease_version:0},{lease_key:'invalid'}])
    assert.equal(validate({...editing,...extra}),false,JSON.stringify(extra));
  assert.equal(validate({...normalInput,lease_key:editing.lease_key}),false,'normal verification never takes a holder key');
  for(const bad of [{}, {...lookup,claim_id}, {...lookup,changed_paths:['source/file.mjs']},
    {...lookup,mechanical_paths_proven:['generated/file']}, {...lookup,lease_key:'whimwren_lk_'+'c'.repeat(64)},
    {...lookup,head_sha:'a'.repeat(7)}, {...lookup,base_sha:'b'.repeat(7)}, {...lookup,pr_ref:'owner/repository#0'},
    {...lookup,read_only:'true'}, {...lookup,action:'execution_current'}, {...lookup,target_branch:'main\nother'},
    {...lookup,unexpected_authority:true}, {...normalInput,read_only:true}, {...normalInput,action:'resolve_pr_claim'}])
    assert.equal(validate(structuredClone(bad)),false,JSON.stringify(bad));
  const mechanical={...normalInput,mechanical_paths_proven:['generated/file']};
  const hasMechanical=Object.hasOwn(normal.properties,'mechanical_paths_proven');
  assert.equal(validate(mechanical),hasMechanical,'only the mechanical successor advertises normal-only proof');
  if(hasMechanical) assert.deepEqual(schema.properties.mechanical_paths_proven,normal.properties.mechanical_paths_proven);
});

test('Host destructive projection preserves all verify command inputs and cannot downgrade edit authority',async()=>{
  const worker=await loadContinuityWorker();
  const tools=(await (await worker.fetch(list(bindingToken),enabled,ctx)).json()).result.tools;
  const schema=tools.find(tool=>tool.name==='whimwren_work_verify').inputSchema;
  const Ajv=require('ajv');
  const editing={action:'verify_edit',scope:'project:55555555-5555-4555-8555-555555555555',
    claim_id:'22222222-2222-4222-8222-222222222222',fence:2,execution_epoch:3,lease_version:4,
    changed_paths:['source/file.mjs'],lease_key:'whimwren_lk_'+'e'.repeat(64)};
  const lookup={action:'resolve_pr_claim',pr_ref:'owner/repository#12',head_sha:'a'.repeat(40),base_sha:'b'.repeat(40),target_branch:'main'};
  for(const removeAdditional of [true,'all']){
    const validate=new Ajv({allErrors:true,useDefaults:true,removeAdditional,
      formats:{uuid:/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i}}).compile(schema);
    for(const input of [editing,{...editing,changed_paths:[]},lookup,{...lookup,read_only:true},
      {claim_id:editing.claim_id,changed_paths:['source/file.mjs']}]){
      const actual=structuredClone(input);
      assert.equal(validate(actual),true,JSON.stringify(validate.errors));
      assert.deepEqual(actual,input,'trying earlier alternatives must not delete another command fields');
    }
    for(const key of ['scope','claim_id','fence','execution_epoch','lease_version','changed_paths','lease_key']){
      const input={...editing};delete input[key];
      assert.equal(validate(input),false,'missing edit '+key);
      assert.equal(input.action,'verify_edit','failed editing retains its discriminator');
      assert.equal(validate(input),false,'revalidation must not admit failed editing as normal verify');
    }
    for(const extra of [{pr_ref:lookup.pr_ref},{read_only:true},{mechanical_paths_proven:[]},
      {fence:0},{execution_epoch:0},{lease_version:0},{lease_key:'invalid'}]){
      const input={...editing,...extra};
      assert.equal(validate(input),false,JSON.stringify(extra));
      assert.equal(input.action,'verify_edit');assert.equal(validate(input),false);
    }
  }
});

test('terminal admission removed: no renew command advertises or accepts terminal_release_ready',async()=>{
  const worker=await loadContinuityWorker();
  const tools=(await (await worker.fetch(list(bindingToken),enabled,ctx)).json()).result.tools;
  const schema=tools.find(tool=>tool.name==='whimwren_work_renew').inputSchema;
  const Ajv=require('ajv'),ajv=new Ajv({allErrors:true,formats:{uuid:/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i}});
  const validate=ajv.compile(schema);
  const input={action:'authorize_head',scope:'global',claim_id:'22222222-2222-4222-8222-222222222222',fence:1,lease_version:1,
    lease_key:'whimwren_lk_'+'e'.repeat(64),repository:'owner/repository',head_sha:'f'.repeat(40),target_branch:'main',
    idempotency_key:'authorize-fixture'};
  assert.equal(validate(input),true,JSON.stringify(validate.errors));
  for(const ready of [true,false]) assert.equal(validate({...input,terminal_release_ready:ready}),false);
  assert.equal(JSON.stringify(tools).includes('terminal_release_ready'),false);
});

// Task 0ca0479d (Fable 2026-11-20 §2.1, §3 T2): a pull request's target branch is the server's, so authorize_head does not
// require it, and a call without it reaches the RPC unchanged for Binding and OAuth callers.
test('authorize_head does not require target_branch and a call without it reaches the RPC',async()=>{
  const worker=await loadContinuityWorker();
  const tools=(await (await worker.fetch(list(bindingToken),enabled,ctx)).json()).result.tools;
  const schema=tools.find(tool=>tool.name==='whimwren_work_renew').inputSchema;
  const branch=schema.anyOf.find(alternative=>alternative.properties.action.const==='authorize_head');
  assert.deepEqual(branch.required,['action','claim_id','fence','lease_version','lease_key','repository','head_sha','idempotency_key']);
  assert.match(schema.properties.target_branch.description,/work_claim_target_branch_not_served/);
  const Ajv=require('ajv'),ajv=new Ajv({allErrors:true,formats:{uuid:/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i}});
  const validate=ajv.compile(schema);
  const business={action:'authorize_head',scope:'global',claim_id:'22222222-2222-4222-8222-222222222222',fence:1,lease_version:1,
    lease_key:'whimwren_lk_'+'e'.repeat(64),repository:'owner/repository',head_sha:'f'.repeat(40),pr_number:12,idempotency_key:'served-target-fixture'};
  assert.equal(validate(business),true,JSON.stringify(validate.errors));
  assert.equal(validate({...business,target_branch:'main'}),true,'older clients that send main stay valid');
  const {calls,restore}=mockFetch(()=>Response.json({status:'committed',authorization_id:'fixture'}));
  try{
    for(const token of [bindingToken,oauthToken]){
      const result=(await (await worker.fetch(mcp(token,'whimwren_work_renew',business),enabled,ctx)).json()).result;
      assert.equal(result.structuredContent.status,'committed',JSON.stringify(result));
      const command=calls.findLast(call=>call.rpc==='whimwren_work_renew_v1'||call.tool==='whimwren_work_renew');
      assert.deepEqual(command.body.p_input,business);
    }
  }finally{restore();}
});

test('real Worker Binding and OAuth preserve holder edit and authorize business fields but never use Host metadata as proof',async()=>{
  const worker=await loadContinuityWorker();
  const editing={action:'verify_edit',scope:'global',claim_id:'22222222-2222-4222-8222-222222222222',fence:1,execution_epoch:2,
    lease_version:3,lease_key:'whimwren_lk_'+'e'.repeat(64),changed_paths:['source/file.mjs']};
  const authorizing={action:'authorize_head',scope:'global',claim_id:editing.claim_id,fence:1,lease_version:3,lease_key:editing.lease_key,
    repository:'owner/repository',head_sha:'f'.repeat(40),target_branch:'main',idempotency_key:'worker-authorize-fixture'};
  const {calls,restore}=mockFetch(({body})=>{
    assert.equal(Object.hasOwn(body.p_input,'_meta'),false);
    return Response.json(body.p_input.lease_key?{status:'ok',verdict:'ADMITTED',holder_edit_authorized:true}
      :{status:'rejected',error_code:'work_claim_lease_key_required'});
  });
  try{
    for(const token of [bindingToken,oauthToken])for(const [tool,business] of [['whimwren_work_verify',editing],['whimwren_work_renew',authorizing]]){
      const annotated={...business,_meta:{lease_key:'whimwren_lk_'+'a'.repeat(64),execution_epoch:99}};
      const response=(await (await worker.fetch(mcp(token,tool,annotated),enabled,ctx)).json()).result;
      assert.equal(response.isError,false);assert.deepEqual(calls.at(-1).body.p_input,business);
      if(token===bindingToken)assert.equal(calls.at(-1).rpc,tool+'_v1');
      else{assert.equal(calls.at(-1).rpc,'whimwren_oauth_call');assert.equal(calls.at(-1).body.p_tool,tool);}
      const missing={...annotated};delete missing.lease_key;
      const denied=(await (await worker.fetch(mcp(token,tool,missing),enabled,ctx)).json()).result.structuredContent;
      assert.equal(denied.error_code,'work_claim_lease_key_required');assert.equal(Object.hasOwn(calls.at(-1).body.p_input,'lease_key'),false);
    }
  }finally{restore();}
});

test('real Worker Binding and OAuth resolve preserve omitted scope/claim and read_only while stripping Host metadata',async()=>{
  const worker=await loadContinuityWorker();
  const business={action:'resolve_pr_claim',pr_ref:'owner/repository#12',head_sha:'a'.repeat(40),base_sha:'b'.repeat(40),target_branch:'main'};
  const {calls,restore}=mockFetch(({body})=>{
    assert.equal(Object.hasOwn(body.p_input,'_meta'),false);
    assert.equal(Object.hasOwn(body.p_input,'scope'),false);
    assert.equal(Object.hasOwn(body.p_input,'claim_id'),false);
    assert.equal(Object.hasOwn(body.p_input,'lease_key'),false);
    return Response.json(body.p_input.head_sha?{status:'ok',binding_status:'unbound',scope:null,task_id:null,claim:null,
      auto_bound:false,receipt_id:null}:{status:'rejected',error_code:'work_claim_pr_binding_input_invalid'});
  });
  try {
    for(const token of [bindingToken,oauthToken]) for(const input of [business,{...business,read_only:true}]) {
      const annotated={...input,_meta:{scope:'global',claim_id:'22222222-2222-4222-8222-222222222222',
        read_only:false,head_sha:'c'.repeat(40),lease_key:'whimwren_lk_'+'d'.repeat(64),mechanical_paths_proven:['forged/file']}};
      const result=(await (await worker.fetch(mcp(token,'whimwren_work_verify',annotated),enabled,ctx)).json()).result;
      assert.equal(result.isError,false);assert.equal(result.structuredContent.binding_status,'unbound');
      const command=calls.at(-1);
      if(token===bindingToken) { assert.equal(command.rpc,'whimwren_work_verify_v1');assert.match(command.body.p_token_hash,/^[0-9a-f]{64}$/); }
      else { assert.equal(command.rpc,'whimwren_oauth_call');assert.equal(command.body.p_tool,'whimwren_work_verify'); }
      assert.deepEqual(command.body.p_input,input);
      const missing={...annotated};delete missing.head_sha;
      const denied=(await (await worker.fetch(mcp(token,'whimwren_work_verify',missing),enabled,ctx)).json()).result.structuredContent;
      assert.equal(denied.error_code,'work_claim_pr_binding_input_invalid');
      assert.equal(Object.hasOwn(calls.at(-1).body.p_input,'head_sha'),false,'Host metadata never supplies missing business proof');
    }
  } finally {restore();}
});

test('complete command alternatives preserve validation and Host-normalized private business fields', async () => {
  const worker=await loadContinuityWorker();
  const tools=(await (await worker.fetch(list(bindingToken),enabled,ctx)).json()).result.tools;
  const schema=tools.find(tool=>tool.name==='whimwren_work_renew').inputSchema;
  // Existing lockfile dependency, independent JSON Schema implementation.
  const Ajv=require('ajv');
  const ajv=new Ajv({allErrors:true,formats:{uuid:/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i}});
  const validate=ajv.compile(schema);
  const claim_id='22222222-2222-4222-8222-222222222222',request_id='33333333-3333-4333-8333-333333333333';
  const common={scope:'project:55555555-5555-4555-8555-555555555555',claim_id,fence:2,lease_version:3};
  const lease_key='whimwren_lk_'+'a'.repeat(64),receiver_key='whimwren_lk_'+'b'.repeat(64);
  const cases=[
    {...common,progress_ref:'receipt:fixture-progress'},
    {...common,action:'authorize_head',lease_key,repository:'owner/repository',head_sha:'c'.repeat(40),
      target_branch:'main',workflow:'clued-g4-database.yml',idempotency_key:'fixture-authorize'},
    {scope:common.scope,claim_id,fence:2,action:'prepare_handover',holder_label:'fixture receiver',idempotency_key:'fixture-prepare'},
    {scope:common.scope,action:'offer_handover',request_id,lease_key},
    {scope:common.scope,action:'accept_handover',request_id,receiver_key},
    {scope:common.scope,action:'cancel_handover',request_id,receiver_key},
    {scope:common.scope,action:'finish_handover',delivery_id:request_id,lease_key},
  ];
  const oldSchema={type:'object',properties:schema.properties,additionalProperties:false,oneOf:[
    {not:{required:['action']},required:schema.anyOf.at(-1).required},
    ...schema.anyOf.slice(0,-1).map(branch=>({properties:{action:branch.properties.action},required:branch.required})),
  ]};
  const oldValidate=ajv.compile(oldSchema);
  const oldWithoutNot=structuredClone(oldSchema);delete oldWithoutNot.oneOf[0].not;
  const newWithoutNot=structuredClone(schema);delete newWithoutNot.anyOf.at(-1).not;
  const withProgress={...cases[1],progress_ref:'head:'+ 'c'.repeat(40)};
  assert.equal(oldValidate(withProgress),true,'the former schema is valid with full JSON Schema semantics');
  const limitedOld=ajv.compile(oldWithoutNot);
  assert.equal(limitedOld(withProgress),false);
  assert.ok(limitedOld.errors.some(error=>error.keyword==='oneOf'),'ignoring not reproduces ambiguous alternatives');
  assert.equal(ajv.compile(newWithoutNot)(withProgress),true,'the adapted schema tolerates this limited Host');
  for(const input of [...cases,{...cases[1],progress_ref:'head:'+ 'c'.repeat(40)}]) {
    assert.equal(validate(input),true,JSON.stringify(validate.errors));
    const branch=schema.anyOf.find(branch=>branch.properties.action.const===input.action)??schema.anyOf.at(-1);
    // A Host may independently clamp an alternative's properties instead of
    // inheriting outer properties. Every exact business value must survive.
    const normalized=Object.fromEntries(Object.entries(input).filter(([key])=>Object.hasOwn(branch.properties,key)));
    assert.deepEqual(normalized,input);
  }
  for(const [index,key] of [[0,'progress_ref'],[1,'lease_key'],[1,'head_sha'],[2,'holder_label'],
    [3,'lease_key'],[4,'receiver_key'],[5,'request_id'],[6,'delivery_id']]) {
    const bad={...cases[index]};delete bad[key];assert.equal(validate(bad),false,`${cases[index].action??'renew'} missing ${key}`);
  }
  for(const bad of [{...cases[1],action:'unknown'}, {...cases[1],head_sha:'*'},
    {...cases[1],unexpected_authority:true}, {...cases[1],lease_key:'invalid'}, {...cases[0],fence:0}])
    assert.equal(validate(bad),false);
});

test('a disabled flag refuses the call before any database request', async () => {
  const worker = await loadContinuityWorker();
  const { calls, restore } = mockFetch(() => Response.json({ status: 'committed' }));
  try {
    const response = await worker.fetch(mcp(bindingToken, 'whimwren_work_claim', {
      task_id: '11111111-1111-4111-8111-111111111111', write_set: ['a/b'], idempotency_key: 'disabled-flag-test',
    }), disabled, ctx);
    const body = await response.json();
    assert.ok(body.error, JSON.stringify(body));
    assert.match(body.error.message, /work claims are disabled/);
    assert.equal(calls.length, 0, 'no RPC reached the database');
  } finally { restore(); }
});

test('Host annotations never enter strict private work-claim commands or supply missing proof, for Binding and OAuth callers', async () => {
  const worker = await loadContinuityWorker();
  const business = { action: 'authorize_head', scope: 'global', claim_id: '22222222-2222-4222-8222-222222222222',
    fence: 1, lease_version: 1, lease_key: `whimwren_lk_${'a'.repeat(64)}`, repository: 'owner/repository',
    head_sha: 'b'.repeat(40), target_branch: 'main', idempotency_key: 'host-meta-head-fixture' };
  const { calls, restore } = mockFetch(({ body }) => {
    assert.equal(Object.hasOwn(body.p_input, '_meta'), false);
    return Response.json(body.p_input.lease_key ? { status: 'committed', authorization_id: 'fixture' }
      : { status: 'rejected', error_code: 'work_claim_lease_key_required' });
  });
  try {
    for (const token of [bindingToken, oauthToken]) {
      const annotated = { ...business, _meta: { callId: 'host-call', clientInfo: { name: 'host' },
        authority: 'owner', scope: 'project:other', lease_key: `whimwren_lk_${'c'.repeat(64)}` } };
      const result = await (await worker.fetch(mcp(token, 'whimwren_work_renew', annotated), enabled, ctx)).json();
      assert.equal(result.result.structuredContent.status, 'committed');
      const command = calls.findLast(call => call.rpc === 'whimwren_work_renew_v1' || call.tool === 'whimwren_work_renew');
      assert.deepEqual(command.body.p_input, business);
      const { lease_key: ignored, ...missing } = annotated;
      const rejected = await (await worker.fetch(mcp(token, 'whimwren_work_renew', missing), enabled, ctx)).json();
      assert.equal(rejected.result.structuredContent.error_code, 'work_claim_lease_key_required');
      const last = calls.findLast(call => call.rpc === 'whimwren_work_renew_v1' || call.tool === 'whimwren_work_renew');
      assert.equal(Object.hasOwn(last.body.p_input, 'lease_key'), false);
      assert.equal(last.body.p_input.scope, 'global');
    }
  } finally { restore(); }
});

test('Binding and OAuth callers reach the same step-1 RPCs with the arguments passed through', async () => {
  const worker = await loadContinuityWorker();
  const expectedRpc = {
    whimwren_work_claim: 'whimwren_work_claim_v1', whimwren_work_renew: 'whimwren_work_renew_v1',
    whimwren_work_release: 'whimwren_work_release_v1', whimwren_work_verify: 'whimwren_work_verify_v1',
    whimwren_work_takeover: 'whimwren_work_takeover_v1',
  };
  const args = {
    whimwren_work_claim: { scope: 'global', task_id: '11111111-1111-4111-8111-111111111111',
      write_set: ['apps/whimwren-cloud/package.json', 'apps/whimwren-cloud/package-lock.json'],
      trigger_refs: ['ghsa:GHSA-vcvr-r3jv-pc5j'], idempotency_key: 'host-a:task:claim', base_commit: 'f7ba6ff3',
      holder_label: 'npm audit fix · Claude Code · laptop' },
    whimwren_work_renew: { claim_id: '22222222-2222-4222-8222-222222222222', fence: 1, lease_version: 1, progress_ref: 'sha-1',
      lease_key: `whimwren_lk_${'a'.repeat(64)}`, holder_session_ref: 'session-new' },
    whimwren_work_release: { claim_id: '22222222-2222-4222-8222-222222222222', fence: 1, outcome: 'completed', evidence_ref: 'pr:450',
      lease_key: `whimwren_lk_${'a'.repeat(64)}` },
    whimwren_work_verify: { claim_id: '22222222-2222-4222-8222-222222222222', changed_paths: ['apps/whimwren-cloud/package.json'], head_sha: '3329174e', pr_ref: 'tdoljyj/cross-memory-system#482' },
    whimwren_work_takeover: { claim_id: '22222222-2222-4222-8222-222222222222', idempotency_key: 'host-b:claim:takeover',
      holder_label: 'takeover · Codex · desktop', holder_client: 'Codex' },
  };
  const { calls, restore } = mockFetch(({ rpc, body }) =>
    Response.json({ status: 'committed', echo: rpc ?? body.p_tool, lease_key: `whimwren_lk_${'b'.repeat(64)}`,
      claim: { claim_id: '22222222-2222-4222-8222-222222222222', holder_binding_id: 'b-1',
        released_by: 'pr_end', released_evidence_ref: 'owner/repo#12@' + 'f'.repeat(40), released_at: '2026-11-18T01:00:00Z' } }));
  try {
    for (const name of WORK_TOOLS) {
      for (const token of [bindingToken, oauthToken]) {
        const response = await worker.fetch(mcp(token, name, args[name]), enabled, ctx);
        assert.equal(response.status, 200, await response.clone().text());
        const result = (await response.json()).result;
        assert.equal(result.isError, false);
        assert.equal(result.structuredContent.status, 'committed');
        // holder_binding_id is a different key from binding_id and survives sanitization.
        assert.equal(result.structuredContent.claim.holder_binding_id, 'b-1');
        assert.equal(result.structuredContent.claim.released_by, 'pr_end');
        assert.equal(result.structuredContent.claim.released_evidence_ref, 'owner/repo#12@' + 'f'.repeat(40));
        assert.equal(result.structuredContent.claim.released_at, '2026-11-18T01:00:00Z');
        // The lease key reaches the caller that took the claim.
        assert.equal(result.structuredContent.lease_key, `whimwren_lk_${'b'.repeat(64)}`);
        const call = calls.at(-1);
        if (token === bindingToken) {
          assert.equal(call.rpc, expectedRpc[name]);
          assert.match(call.body.p_token_hash, /^[0-9a-f]{64}$/);
          assert.equal(call.body.p_tool, undefined);
        } else {
          assert.equal(call.rpc, 'whimwren_oauth_call');
          assert.equal(call.body.p_tool, name);
        }
        assert.deepEqual(call.body.p_input, args[name]);
      }
    }
    assert.equal(calls.length, WORK_TOOLS.length * 2);
  } finally { restore(); }
});

test('page-free handover commands preserve private receiving proofs only in the authenticated tool response',async()=>{
  const worker=await loadContinuityWorker();
  const receiveKey=`whimwren_lk_${'c'.repeat(64)}`,leaseKey=`whimwren_lk_${'d'.repeat(64)}`;
  const requestId='77777777-7777-4777-8777-777777777777';
  const inputs=[
    {action:'prepare_handover',scope:'global',claim_id:'22222222-2222-4222-8222-222222222222',fence:2,
      holder_label:'private receiver',holder_session_ref:'receiver',idempotency_key:'receiving:exact-operation'},
    {action:'offer_handover',scope:'global',request_id:requestId,lease_key:leaseKey},
    {action:'accept_handover',scope:'global',request_id:requestId,receiver_key:receiveKey},
  ];
  const {calls,restore}=mockFetch(({body})=>Response.json(body.p_input.action==='prepare_handover'
    ?{status:'committed',request_id:requestId,receiver_key:receiveKey}
    :body.p_input.action==='offer_handover'?{status:'committed',request_id:requestId,state:'offered'}
      :{status:'pending',delivery_id:requestId,execution_epoch:3}));
  try{
    for(const input of inputs){
      const response=await worker.fetch(mcp(bindingToken,'whimwren_work_renew',input),enabled,ctx);
      const result=(await response.json()).result;
      assert.equal(result.isError,false);assert.deepEqual(calls.at(-1).body.p_input,input);
      assert.equal(calls.at(-1).rpc,'whimwren_work_renew_v1');
      assert.notEqual(calls.at(-1).body.p_token_hash,bindingToken);
      if(input.action==='prepare_handover')assert.equal(result.structuredContent.receiver_key,receiveKey);
      if(input.action==='accept_handover'){
        assert.equal(result.structuredContent.status,'pending');assert.equal('lease_key' in result.structuredContent,false);
      }
    }
  }finally{restore();}
});

test('a conflict or budget rejection is a structured result, not a transport error', async () => {
  const worker = await loadContinuityWorker();
  const rejection = { status: 'rejected', error_code: 'work_claim_conflict', conflicts: [{
    claim_id: '33333333-3333-4333-8333-333333333333', task_id: '11111111-1111-4111-8111-111111111111',
    holder_binding_id: 'b-2', holder_session_ref: 'session-b', status: 'ACTIVE', fence: 1,
    expires_at: '2026-10-01T08:00:00+00:00',
    released_by: null, released_evidence_ref: null, released_at: null,
    overlap: { same_task: false, paths: ['apps/whimwren-cloud/package-lock.json'], trigger_refs: ['ghsa:GHSA-vcvr-r3jv-pc5j'] },
  }] };
  const { restore } = mockFetch(() => Response.json(rejection));
  try {
    const response = await worker.fetch(mcp(bindingToken, 'whimwren_work_claim', {
      task_id: '44444444-4444-4444-8444-444444444444', write_set: ['apps/whimwren-cloud/**'], idempotency_key: 'host-c:task:claim',
    }), enabled, ctx);
    assert.equal(response.status, 200);
    const result = (await response.json()).result;
    assert.equal(result.isError, false, 'the Agent reads the conflict and stops; it is not a tool failure');
    assert.equal(result.structuredContent.error_code, rejection.error_code); assert.equal(result.structuredContent.next_step_detail, undefined);
    assert.equal(response.headers.get('www-authenticate'), null);
  } finally { restore(); }
});

test('a refusal over the per-Task cap carries the Owner Request with an absolute confirm_url', async () => {
  const worker = await loadContinuityWorker();
  const requestId = '55555555-5555-4555-8555-555555555555';
  const rejection = { status: 'rejected', error_code: 'work_claim_budget_exhausted', limit: 'max_claims_per_task_24h',
    max_claims_per_task_24h: 10, claims_last_24h: 10, task_id: '11111111-1111-4111-8111-111111111111',
    retry_after: '2026-10-04T00:00:00+00:00',
    owner_request: { request_id: requestId, action: 'work_claim.extra_claims', status: 'pending',
      resources: ['record:11111111-1111-4111-8111-111111111111'], confirm_path: `/confirm/${requestId}` } };
  const { restore } = mockFetch(() => Response.json(rejection));
  try {
    for (const token of [bindingToken, oauthToken]) {
      const response = await worker.fetch(mcp(token, 'whimwren_work_claim', {
        task_id: '11111111-1111-4111-8111-111111111111', write_set: ['a/b'], idempotency_key: 'over-the-cap',
      }), enabled, ctx);
      const result = (await response.json()).result;
      assert.equal(result.isError, false);
      assert.equal(result.structuredContent.owner_request.confirm_url, `https://whimwren.test/confirm/${requestId}`);
      assert.equal(result.structuredContent.owner_request.confirm_path, `/confirm/${requestId}`);
    }
  } finally { restore(); }
});

test('resume folds in contract_version and the live claims; a failed claims read is reported, not thrown', async () => {
  const worker = await loadContinuityWorker();
  const resume = { status: 'restored', session_token: 'session-test', version: 7, active_constraints: [],
    currentness_evaluation: { overall: 'CURRENT', authoritative: true } };
  const claims = { status: 'ok', observed_at: '2026-10-01T06:00:00+00:00', scope: 'global',
    active_work_claims: [{ claim_id: '22222222-2222-4222-8222-222222222222', task_id: '11111111-1111-4111-8111-111111111111',
      holder_binding_id: 'b-1', write_set: ['apps/whimwren-cloud/package-lock.json', 'apps/whimwren-cloud/package.json'],
      trigger_refs: ['ghsa:GHSA-vcvr-r3jv-pc5j'], fence: 1, status: 'ACTIVE', expires_at: '2026-10-01T08:00:00+00:00' }],
    tasks_left_open: { total_count: 1, tasks: [{ id: '33333333-3333-4333-8333-333333333333', title: 'left open', version: 2,
      updated_at: '2026-09-20T06:00:00+00:00', open_prs: [] }], next_step: 'check it' },
    work_claim_profile: { profile_id: 'work-claim-v1-default', lease_seconds: 7200 } };
  const expected = {
    ...resume,
    whimwren_components: WHIMWREN_COMPONENTS,
    authority_capture_completeness: { state: 'unknown', basis: 'server_observes_only_writes_that_reached_whimwren', independent_of: 'currentness' },
    contract_version: CONTRACT_VERSION,
    agent_contract_sha256: CONTRACT_SHA256,
    active_work_claims: claims.active_work_claims,
    active_work_claim_count: 1,
    active_work_claims_next_step: RESUME_NEXT_STEP,
    tasks_left_open: claims.tasks_left_open,
    work_claim_profile: claims.work_claim_profile,
  };
  const handler = ({ rpc, body }) => Response.json(
    rpc === 'whimwren_work_claims_active_v1' || body.p_tool === 'whimwren_work_claims_active' ? claims
      : rpc === 'whimwren_client_advisories_sync_v1' || body.p_tool === 'whimwren_client_advisories'
        ? { status: 'ok', advisories: [] } : resume);
  // Client advisories batch 1 folds client_advisories + mcp_tools into every
  // resume; the rest of the result stays exactly as before.
  const checkResume = (result) => {
    const { client_advisories, mcp_tools, ...rest } = result;
    assert.deepEqual(client_advisories, []);
    assert.match(mcp_tools.manifest_hash, /^[0-9a-f]{64}$/);
    assert.equal(mcp_tools.manifest_spec, 1);
    assert.ok(Number.isInteger(mcp_tools.tool_count) && mcp_tools.tool_count > 0);
    assert.deepEqual(rest, expected);
  };

  // MCP and REST, Binding and OAuth: the same three RPCs (resume, claims,
  // advisory sync with no report), the same folded result.
  for (const token of [bindingToken, oauthToken]) {
    const { calls, restore } = mockFetch(handler);
    try {
      const viaMcp = await worker.fetch(mcp(token, 'whimwren_session_resume', { context_key: 'global' }), enabled, ctx);
      assert.equal(viaMcp.status, 200, await viaMcp.clone().text());
      checkResume((await viaMcp.json()).result.structuredContent);
      const viaRest = await worker.fetch(new Request('https://whimwren.test/v1/continuity/resume', { method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ context_key: 'global' }) }), enabled, ctx);
      assert.equal(viaRest.status, 200);
      checkResume(await viaRest.json());
      assert.equal(calls.length, 6);
      if (token === bindingToken) {
        assert.deepEqual(calls.map((c) => c.rpc), ['whimwren_mcp_restore', 'whimwren_work_claims_active_v1', 'whimwren_client_advisories_sync_v1', 'whimwren_mcp_restore', 'whimwren_work_claims_active_v1', 'whimwren_client_advisories_sync_v1']);
        assert.deepEqual(calls[1].body.p_input, { scope: 'global' });
        assert.equal(calls[1].body.p_token_hash, calls[0].body.p_token_hash);
        assert.equal(calls[2].body.p_token_hash, calls[0].body.p_token_hash);
      } else {
        assert.deepEqual(calls.map((c) => c.tool), ['whimwren_session_resume', 'whimwren_work_claims_active', 'whimwren_client_advisories', 'whimwren_session_resume', 'whimwren_work_claims_active', 'whimwren_client_advisories']);
        assert.deepEqual(calls[1].body.p_input, { scope: 'global' });
      }
      assert.equal(calls[2].body.p_input.action, 'sync');
      assert.equal(calls[2].body.p_input.report_present, false);
    } finally { restore(); }
  }

  // A project context asks for claims readable in that project scope.
  {
    const { calls, restore } = mockFetch(handler);
    try {
      await worker.fetch(mcp(bindingToken, 'whimwren_session_resume', { context_key: 'project:55555555-5555-4555-8555-555555555555' }), enabled, ctx);
      assert.deepEqual(calls[1].body.p_input, { scope: 'project:55555555-5555-4555-8555-555555555555' });
    } finally { restore(); }
  }

  // No live claim: the line is still there, because a claim in the notes that is not listed has ended.
  {
    const { restore } = mockFetch(({ rpc }) => Response.json(rpc === 'whimwren_work_claims_active_v1' ? { ...claims, active_work_claims: [] } : resume));
    try {
      const response = await worker.fetch(mcp(bindingToken, 'whimwren_session_resume', { context_key: 'global' }), enabled, ctx);
      const result = (await response.json()).result.structuredContent;
      assert.deepEqual([result.active_work_claim_count, result.active_work_claims_next_step], [0, RESUME_NEXT_STEP]);
    } finally { restore(); }
  }

  // Where key confirmation is on, the claims say so, and the line says to check the key first.
  for (const [confirmed, line] of [[true, / First check the key of each claim that is yours: whimwren_work_renew action=ack_key /],
    [false, / A claim with confirmed: false is only held until confirm_by: /]]) {
    const { restore } = mockFetch(({ rpc }) => Response.json(rpc === 'whimwren_work_claims_active_v1'
      ? { ...claims, active_work_claims: [{ ...claims.active_work_claims[0], confirmed }] } : resume));
    try {
      const response = await worker.fetch(mcp(bindingToken, 'whimwren_session_resume', { context_key: 'global' }), enabled, ctx);
      const text = (await response.json()).result.structuredContent.active_work_claims_next_step;
      assert.ok(text.startsWith(RESUME_NEXT_STEP));
      assert.match(text.slice(RESUME_NEXT_STEP.length), line);
    } finally { restore(); }
  }

  // Flag off: contract identity remains present; the restore RPC and the
  // advisory sync run, but no claims read.
  {
    const { calls, restore } = mockFetch(handler);
    try {
      const response = await worker.fetch(mcp(bindingToken, 'whimwren_session_resume', { context_key: 'global' }), disabled, ctx);
      const result = (await response.json()).result.structuredContent;
      assert.equal(result.contract_version, CONTRACT_VERSION);
      assert.equal(result.agent_contract_sha256, CONTRACT_SHA256);
      assert.equal('active_work_claims' in result, false);
      assert.deepEqual(result.whimwren_components, WHIMWREN_COMPONENTS, 'component versions do not depend on the work-claims flag');
      assert.equal('clued_components' in result, false, 'only the current field name is served');
      assert.deepEqual(calls.map((c) => c.rpc), ['whimwren_mcp_restore', 'whimwren_client_advisories_sync_v1']);
    } finally { restore(); }
  }

  // Claims read fails (for example the migration is not applied yet): the
  // resume still succeeds and says the claims are unavailable.
  {
    const { restore } = mockFetch(({ rpc }) => rpc === 'whimwren_work_claims_active_v1'
      ? new Response(JSON.stringify({ code: '42883', message: 'function does not exist' }), { status: 404, headers: { 'content-type': 'application/json' } })
      : Response.json(resume));
    try {
      const response = await worker.fetch(mcp(bindingToken, 'whimwren_session_resume', { context_key: 'global' }), enabled, ctx);
      assert.equal(response.status, 200);
      const result = (await response.json()).result;
      assert.equal(result.isError, false);
      assert.equal(result.structuredContent.contract_version, CONTRACT_VERSION);
      assert.equal(result.structuredContent.active_work_claims, null);
      assert.equal(result.structuredContent.active_work_claims_unavailable, true);
      assert.equal('active_work_claims_next_step' in result.structuredContent, false, 'a failed read does not say a claim ended');
      assert.equal(result.structuredContent.session_token, 'session-test');
    } finally { restore(); }
  }

  // A resume that itself failed is passed through unchanged.
  {
    const { calls, restore } = mockFetch(() => Response.json({ error: 'resume_failed' }));
    try {
      const response = await worker.fetch(mcp(bindingToken, 'whimwren_session_resume', { context_key: 'global' }), enabled, ctx);
      const result = (await response.json()).result;
      assert.equal(result.isError, true);
      assert.deepEqual(result.structuredContent, { error: 'resume_failed' });
      assert.equal(calls.length, 1, 'no claims read after a failed resume');
    } finally { restore(); }
  }
});

test('reconcile and other tools are not touched by the fold-in', async () => {
  const worker = await loadContinuityWorker();
  const reconcile = { status: 'current', currentness_state: 'CURRENT' };
  const { calls, restore } = mockFetch(() => Response.json(reconcile));
  try {
    const response = await worker.fetch(mcp(bindingToken, 'whimwren_session_reconcile', { session_token: 'session-test' }), enabled, ctx);
    const result = (await response.json()).result.structuredContent;
    assert.equal('contract_version' in result, false);
    assert.equal('active_work_claims' in result, false);
    assert.equal(calls.length, 1);
  } finally { restore(); }
});

// ec97b244: the answer that hands out a key says how to keep it and when and how to renew, once.
const KEY = `whimwren_lk_${'d'.repeat(64)}`;
// A fixed moment (2030-06-15 12:00Z), never the real clock: the Worker reads Date.now() at call time.
const NOW_MS = Date.parse('2030-06-15T12:00:00Z');
const iso = (ms) => new Date(ms).toISOString();
const clock = (ms) => `${iso(ms).slice(0, 10)} ${iso(ms).slice(11, 16)}Z`;
const claimArgs = { task_id: '11111111-1111-4111-8111-111111111111', write_set: ['a/b'], idempotency_key: 'k', holder_label: 'test' };
const renewArgs = { claim_id: '22222222-2222-4222-8222-222222222222', fence: 1, lease_version: 0, progress_ref: 'p' };
const answered = async (tool, args, answer) => {
  const worker = await loadContinuityWorker();
  const { restore } = mockFetch(() => Response.json(answer));
  try {
    return (await (await worker.fetch(mcp(bindingToken, tool, args), enabled, ctx)).json()).result.structuredContent;
  } finally { restore(); }
};
const committed = (claim = {}, answer = {}) => {
  const now = NOW_MS;
  return { status: 'committed', lease_key: KEY, claim: { claim_id: renewArgs.claim_id, status: 'ACTIVE', fence: 1, renewals: 0,
    expires_at: iso(now + 2 * 3600_000), hard_deadline_at: iso(now + 24 * 3600_000), ...claim }, ...answer };
};

test('a new claim answer states the key rule and this lease\'s own renewal times', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW_MS });
  const answer = committed();
  const { next_steps: steps, ...rest } = await answered('whimwren_work_claim', claimArgs, answer);
  assert.deepEqual(rest, answer, 'the database answer itself is unchanged');
  assert.equal(steps.length, 5);
  assert.ok(!steps.join(' ').includes(KEY), 'the guidance never repeats the key');
  assert.match(steps[0], /^Key: write lease_key only where this session alone can see it: your own context and your compaction summary\./);
  assert.ok(CONTRACT_SOURCE.includes(steps[0].replace(/^Key: write lease_key/, 'Write `lease_key`')), 'the answer and the contract state the same key rule');
  assert.ok(steps[0].includes("The session that actually claims is the claim's holder and the only party to it; delegating work does not move the claim or the key."), 'steps[0] states the claiming session is the only party');
  assert.ok(steps[0].includes("A subagent does not claim: it works under the claim of the session that started it. A sub-session (a separate session that another session opened and the Owner does not talk to directly) may claim only work it can finish, release, or hand over within its own lifetime; it must not claim a pull request or other work that outlives it and then exit."), 'steps[0] keeps subagents from claiming and limits sub-session claims to their own lifetime');
  assert.ok(CONTRACT_SOURCE.includes("A parent session must not expect a sub-session to return the key, and must not claim through a sub-session work the parent will still own after the sub-session ends."), 'the contract states the parent-session rule');
  const expires = Date.parse(answer.claim.expires_at), from = expires - 30 * 60_000;
  assert.ok(steps[1].startsWith(`This lease is renewable. It ends ${clock(expires)};`), steps[1]);
  const fromText = iso(from).slice(0, 10) === iso(expires).slice(0, 10) ? clock(from).slice(11) : clock(from);
  assert.ok(steps[1].includes(`Renew from ${fromText}, or before a command that would outlast it. 12 renewals left, latest end ${clock(Date.parse(answer.claim.hard_deadline_at))}.`), steps[1]);
  assert.match(steps[2], /^To renew: whimwren_work_renew with lease_key and a commit SHA or Receipt id never used on this claim\./);
  assert.match(steps[3], /^Before pushing each commit: whimwren_work_renew action=authorize_head\./);
  assert.match(steps[4], /^Done or stopping: release the claim\./);
});

test('the renewal line follows the lease: near its end, across midnight, one left, and not extendable', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW_MS });
  const now = NOW_MS, midnight = Math.ceil(now / 86_400_000 + 1) * 86_400_000;
  let steps = (await answered('whimwren_work_claim', claimArgs, committed({ expires_at: iso(now + 10 * 60_000), renewals: 11 }))).next_steps;
  assert.match(steps[1], /Renew now, or before a command that would outlast it\. 1 renewal left,/);
  steps = (await answered('whimwren_work_claim', claimArgs, committed({ expires_at: iso(midnight + 10 * 60_000), hard_deadline_at: iso(midnight + 7_200_000) }))).next_steps;
  assert.ok(steps[1].includes(`Renew from ${clock(midnight - 20 * 60_000)},`), steps[1]);
  const deadline = iso(now + 3600_000);
  for (const claim of [{ expires_at: deadline, hard_deadline_at: deadline }, { renewals: 12 }, { status: 'DRAINING' }]) {
    steps = (await answered('whimwren_work_claim', claimArgs, committed(claim))).next_steps;
    assert.equal(steps.length, 4, JSON.stringify(claim));
    assert.match(steps[1], /and cannot be extended now\./);
    assert.doesNotMatch(steps.join(' '), /To renew:|is renewable|Renew from/);
  }
});

test('only an answer that hands out a key carries the steps; a changed holder must authorize again', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW_MS });
  const again = /^Earlier authorizations no longer count: authorize your current commit again\. Before pushing each commit/;
  assert.match((await answered('whimwren_work_takeover', { ...claimArgs, claim_id: renewArgs.claim_id, expected_fence: 1 }, committed({ fence: 2 }))).next_steps[3], again);
  assert.match((await answered('whimwren_work_claim', claimArgs, committed({ fence: 2 }))).next_steps[3], again);
  assert.match((await answered('whimwren_work_renew', { ...renewArgs, lease_key: KEY }, committed({}, { transferred: true }))).next_steps[3], again);
  const { lease_key: _key, ...ordinary } = committed({ renewals: 1 });
  assert.deepEqual(await answered('whimwren_work_renew', renewArgs, ordinary), ordinary, 'an ordinary renewal repeats nothing');
});

test('a refusal the holder can act on says what to do; CI checks and lost race copies keep the database answer', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW_MS });
  const refused = (error_code, extra = {}) => ({ status: 'rejected', error_code, ...extra });
  for (const [code, next] of [
    ['work_claim_lease_key_required', /^Pass the current lease_key .*If it is truly gone, follow lost key in contract Appendix A\.2\. Do not ask the Owner\.$/],
    ['work_claim_lease_key_invalid', /^Check for a copy error\./], ['work_claim_expired', /^This claim has ended/], ['work_claim_not_active', /^This claim has ended/],
    ['work_claim_no_progress', /not in used_progress_refs/], ['work_claim_renewal_budget_exhausted', /^The lease cannot be extended/],
    ['work_claim_hard_deadline', /^The lease cannot be extended/], ['work_claim_not_holder', /^Not yours: leave it alone\. Yours after a reconnect/],
  ]) {
    const answer = refused(code);
    const { next_step, next_step_detail, ...rest } = await answered('whimwren_work_renew', renewArgs, answer);
    assert.deepEqual(rest, answer, code);
    assert.match(next_step, next, code);
    assert.equal(next_step_detail.code, code, code);
    assert.ok(['you', 'holder', 'owner', 'service', 'nobody'].includes(next_step_detail.who), code);
    assert.ok(next_step_detail.when && next_step_detail.alternative, code);
  }
  const release = { claim_id: renewArgs.claim_id, fence: 1, outcome: 'completed', evidence_ref: 'x' };
  const open = (...prs) => refused('work_claim_release_pr_open', { open_prs: prs });
  const one = await answered('whimwren_work_release', release, open({ pr_ref: 'o/r#7', served: true }, { pr_ref: 'o/r#8', served: false }));
  assert.match(one.next_step, /^PR #7 is still open\. Wanted: keep the claim until it merges\./);
  assert.deepEqual(one.next_step_detail, { code: 'work_claim_release_pr_open', who: 'you', when: 'when it merges or closes', alternative: 'hand over via prepare_handover/offer_handover/accept_handover, or close the pull request if it is not wanted' });
  const two = await answered('whimwren_work_release', release, open({ pr_ref: 'o/r#7', served: true }, { pr_ref: 'o/r#8', served: true }));
  assert.match(two.next_step, /^PRs #7, #8 are still open\. Wanted: keep the claim until they merge\..*Do not close and reopen them just to release\.$/);
  // The holder's own edit check answers a verdict with reasons, not status rejected.
  const verdict = { status: 'ok', verdict: 'REJECTED', holder_edit_authorized: false, reasons: ['work_claim_lease_key_invalid'] };
  const { next_step: editStep, next_step_detail: editDetail, ...edit } = await answered('whimwren_work_verify', { action: 'verify_edit', scope: 'global',
    claim_id: renewArgs.claim_id, fence: 1, execution_epoch: 1, lease_version: 1, changed_paths: ['a/b'], lease_key: KEY }, verdict);
  assert.deepEqual(edit, verdict);
  assert.match(editStep, /^Check for a copy error\./);
  assert.equal(editDetail.code, 'work_claim_lease_key_invalid');
  assert.deepEqual(await answered('whimwren_work_claim', claimArgs, refused('work_claim_conflict')), refused('work_claim_conflict'), 'conflict keeps the database answer, no guidance');
  for (const code of ['work_claim_not_covered', 'work_claim_fence_mismatch', 'work_claim_not_found', 'work_claim_handover_pending', 'work_claim_free_handover_disabled', 'work_claim_handover_not_ready', 'work_claim_handover_receiver_invalid', 'work_claim_handover_stale', 'work_claim_handover_no_renewal_left', 'work_claim_budget_exhausted', 'work_claim_copies_full', 'copy_not_adopted', 'work_claim_still_active', 'work_claim_task_closed', 'work_claim_target_branch_not_served', 'work_claim_pr_binding_input_invalid']) {
    const guided = await answered('whimwren_work_renew', renewArgs, refused(code));
    assert.equal(guided.next_step_detail.code, code, code);
    assert.ok(guided.next_step && guided.next_step_detail.when && guided.next_step_detail.alternative, code);
  }
  for (const [tool, args, answer] of [
    ['whimwren_work_verify', { claim_id: renewArgs.claim_id, changed_paths: ['a/b'] }, refused('work_claim_expired')],
    ['whimwren_work_verify', { claim_id: renewArgs.claim_id, changed_paths: ['a/b'] }, verdict],
    ['whimwren_work_renew', renewArgs, refused('work_claim_not_active', { claim: { copy_index: 2 } })],
    ['whimwren_work_renew', renewArgs, refused('work_claim_expired', { next_step: 'from the database' })],
  ]) assert.deepEqual(await answered(tool, args, answer), answer, `${tool} ${answer.error_code}`);
});

test('a hold and a move say what is not done yet; the confirmation says what the claim is', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW_MS });
  const by = NOW_MS + 5 * 60_000, renew = { action: 'ack_key', claim_id: renewArgs.claim_id, lease_key: KEY };
  const rule = (await answered('whimwren_work_claim', claimArgs, committed())).next_steps[0];
  const held = committed({ confirmed: false, confirm_by: iso(by) });
  for (const tool of ['whimwren_work_claim', 'whimwren_work_takeover']) {
    const { next_steps: steps, ...rest } = await answered(tool, tool === 'whimwren_work_claim' ? claimArgs : { ...claimArgs, claim_id: renewArgs.claim_id }, held);
    assert.deepEqual(rest, held);
    assert.equal(steps.length, 2);
    assert.ok(steps[0].startsWith(`Not claimed yet: this Task is only held for you until ${clock(by)}. Confirm now: whimwren_work_renew action=ack_key`), steps[0]);
    assert.equal(steps[1], rule);
    assert.ok(!steps.join(' ').includes(KEY));
  }
  const move = committed({ confirmed: true }, { key_status: 'confirm_to_move', confirm_by: iso(by) });
  let steps = (await answered('whimwren_work_renew', renewArgs, move)).next_steps;
  assert.equal(steps.length, 2);
  assert.ok(steps[0].startsWith(`Not moved yet: this new key works only for confirming, until ${clock(by)}.`), steps[0]);
  assert.match(steps[0], /the previous key and holder stay valid.*authorize your current commit again\.$/);
  const { lease_key: _key, ...ack } = committed({ confirmed: true }, { first_confirm: true });
  steps = (await answered('whimwren_work_renew', renew, ack)).next_steps;
  assert.equal(steps.length, 5);
  assert.match(steps[0], /^Claimed\. After every compaction or resume, before anything else, send the same ack_key again .*A lost key cannot be reissued\.$/);
  assert.match(steps[1], /^This lease is renewable\..*the compaction summary always must\.$/);
  assert.match(steps[3], /^Before pushing each commit: .*so open the pull request right after; no renewal is needed until/);
  assert.match((await answered('whimwren_work_renew', renew, { ...ack, transferred: true })).next_steps[3], /^Earlier authorizations no longer count: authorize your current commit again\./);
  assert.deepEqual((await answered('whimwren_work_renew', renew, { ...ack, first_confirm: false })).next_steps, ['Key is current.']);
  assert.match((await answered('whimwren_work_renew', renew, { ...ack, first_confirm: false, on_previous_connection: true })).next_steps[0], /^Key is current, but the claim is still on your previous connection\./);
  // A release says the key is void; a claim still draining keeps it, and with the switch off the answer is as it was.
  const releaseArgs = { claim_id: renewArgs.claim_id, fence: 1, outcome: 'completed' };
  const freed = { status: 'committed', claim: { ...ack.claim, status: 'RELEASED' } };
  assert.deepEqual((await answered('whimwren_work_release', releaseArgs, freed)).next_steps,
    ["Released. This claim's key is void: remove it from your compaction summary."]);
  for (const claim of [{ ...freed.claim, status: 'DRAINING' }, { ...freed.claim, confirmed: undefined }]) {
    assert.equal('next_steps' in await answered('whimwren_work_release', releaseArgs, { ...freed, claim }), false);
  }
  // A replay never carries a key; it says which case it is.
  const { lease_key: _held, ...heldAgain } = { ...held, key_status: 'not_repeated', replayed: true };
  assert.match((await answered('whimwren_work_claim', claimArgs, heldAgain)).next_steps[0], /^This claim exists but is not confirmed, and its key is not sent twice\./);
  assert.match((await answered('whimwren_work_claim', claimArgs, { ...ack, first_confirm: undefined, key_status: 'not_repeated' })).next_steps[0], /^The key was given once and is not repeated\./);
});

test('refusals of unconfirmed claims say who can act and when', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW_MS });
  const refused = (error_code, extra = {}) => ({ status: 'rejected', error_code, ...extra });
  for (const [code, next] of [['work_claim_unconfirmed', /^Confirm first: whimwren_work_renew action=ack_key/],
    ['work_claim_unconfirmed_cooldown', /^Your last 3 holds on this Task were never confirmed\./],
    ['work_claim_move_scope_changed', /^Move the claim first:/], ['work_claim_handover_text_already_delivered', /^The handover text was shown once/]]) {
    const guided = await answered('whimwren_work_renew', renewArgs, refused(code));
    assert.match(guided.next_step, next, code);
    assert.equal(guided.next_step_detail.code, code);
  }
  const by = iso(NOW_MS + 5 * 60_000), hold = { claim_id: renewArgs.claim_id, confirmed: false, confirm_by: by };
  const one = await answered('whimwren_work_claim', claimArgs, refused('work_claim_conflict', { conflicts: [hold] }));
  assert.match(one.next_step, /^Another claim is holding this until confirm_by and is not confirmed yet\. Do not message its holder or the Owner\./);
  const mixed = refused('work_claim_conflict', { conflicts: [hold, { claim_id: renewArgs.claim_id }] });
  assert.equal((await answered('whimwren_work_claim', claimArgs, mixed)).next_step, undefined, 'a real claim among them: there is a holder to ask');
  for (const code of ['work_claim_expired', 'work_claim_not_active', 'work_claim_idempotency_spent']) {
    assert.match((await answered('whimwren_work_renew', renewArgs, refused(code, { claim: { confirmed: false } }))).next_step,
      /^The hold ended without a confirmation, so nothing was claimed\./, code);
  }
});

test('the numbers in the tool texts are the ones the database profile enforces', async () => {
  const source = readFileSync(new URL('../worker/work-claims.ts', import.meta.url), 'utf8');
  const limits = Object.fromEntries([...source.match(/WORK_CLAIM_LIMITS = \{([^}]*)\}/)[1].matchAll(/(\w+): (\d+)/g)].map(([, name, value]) => [name, Number(value)]));
  const directory = new URL('../supabase/migrations/', import.meta.url);
  const profile = readdirSync(directory).filter((name) => name.endsWith('.sql')).sort()
    .map((name) => readFileSync(new URL(name, directory), 'utf8')).filter((sql) => /work_claim_profile_v1/.test(sql)).join('\n');
  for (const [name, value] of Object.entries(limits)) {
    const values = [...profile.matchAll(new RegExp(`'${name}''?,\\s*(\\d+)`, 'g'))].map(([, found]) => Number(found));
    assert.equal(values.at(-1), value, name);
  }
  assert.equal(Object.keys(limits).length, 5);
  assert.match(source, new RegExp(`holds at most ${limits.max_active_per_session} claims in hand .* one Binding at most ${limits.max_active_per_binding} live claims`));
});
