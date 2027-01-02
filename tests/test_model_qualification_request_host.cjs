'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const host = require('../scripts/model-program/qualification_request_host.cjs');
const TASK = '1502fd80-8ff8-4adc-b4f5-da6d462f4f8a';
const SCOPE = 'project:0597aa60-9b98-4da6-a4ab-63d7705b632f';
const stable = v => Array.isArray(v) ? '[' + v.map(stable).join(',') + ']' :
  v && typeof v === 'object' ? '{' + Object.keys(v).sort().map(k => JSON.stringify(k)+':'+stable(v[k])).join(',')+'}' : JSON.stringify(v);
const sha = v => crypto.createHash('sha256').update(v).digest('hex');
const objectSha = v => sha(Buffer.from(stable(v)));
const clone = v => JSON.parse(JSON.stringify(v));
const pin = file => ({path:file,bytes:1,sha256:'1'.repeat(64)});
// Exact reviewed 4B runtime closure pins (observed_completion_execution.FOUR_B_RUNTIME_FILES).
const FOUR_B_RUNTIME_FILES = {
  'ggml-base.dll': [966144, 'abdd8817e45c5c5c49b5b0ca2b5bacf935a430e8a2bde555394b88c7d7349865'],
  'ggml-cpu.dll': [1201152, 'b8d05f6734ceaa2b047db2eaa8856763a8d05fea268e36aa7e1befde8185721c'],
  'ggml.dll': [85504, '7d50cd49a5304f7bd9132cfb1c94c0b5d98fff5cd18f44f4c762038a378893fc'],
  'libc++.dll': [2000384, '81fb50f0866840d7e5a1d35d48cf31adc02f623a61d8b77daf62881e1e59401b'],
  'libllama-common.dll': [5781504, 'c03919e282b6a3a676778176f7a5a6ead8e0f1219156638f96eb1668841ef67b'],
  'libllama-completion-impl.dll': [153600, '49fe6633b804482d6c74d6ffb0c68bbdfad51dde1421a389f8ae1e682643849e'],
  'libllama.dll': [3793920, 'c3734b36a25638617bc69317765c7d984269b536a0146dcebf4db18ee7065d34'],
  'libunwind.dll': [183808, 'b0636a4281610124704adb2be2edf5642e830d86c68b7f27dbc9c8154705a780'],
  'llama-completion.exe': [62464, '9c6fcbc03ad0124b4ae42ad6290308ed131a841dd66692e38bb491a7e6a82cc8'],
};
const FOUR_B_PATCH_SHA256 = 'e6db7fa673fef009afd6e8d76a08219d2a41f956b323a180f863f48d94597977';
const GATES = ['trusted_execution_entry_installed',
  'owner_host_verification_EXTERNALLY_ADMITTED_FOR_EXACT_EXECUTION',
  'binding_and_artifacts_CURRENT', 'create_only_ledger_max1_no_retry',
  'stop_on_consumed_or_unknown'];
function fixture(root = path.resolve(os.tmpdir(), 'source-fixture-not-an-experiment')) {
  const budget = {attempts:1,model_calls:1,concurrency:1,training_steps:0,paid_cost:0,downloads:0,
    model_external_network_bytes:0,input_tokens:4096,output_tokens:1024,total_tokens:5120,context_tokens:8192,
    stdout_bytes:131072,stderr_bytes:131072,observation_bytes:147456,wall_seconds:480,
    max_output_storage_bytes:1048576,other_result_profile_ledger_and_receipts_max_bytes:262144,
    control_total_seconds:600,control_wall_seconds:585,development_budget_class:host.FOUR_B_BUDGET_CLASS};
  const input = {root_count:1,gold:false,holdout:false,prompt:pin(path.join(root,'not-read-prompt')),
    schema:pin(path.join(root,'not-read-schema'))};
  const model = {absolute_path:path.join(root,'not-read-model'),bytes:1,sha256:'1'.repeat(64)};
  const bin = path.join(root,'bin');
  const runtimeRows = Object.entries(FOUR_B_RUNTIME_FILES)
    .map(([name,[bytes,sha256]]) => ({path:path.join(bin,name),bytes,sha256}));
  const executable = runtimeRows.find(row => path.basename(row.path) === 'llama-completion.exe');
  const plan = {budget:Object.fromEntries(['input_tokens','output_tokens','total_tokens','stdout_bytes',
    'stderr_bytes','observation_bytes','wall_seconds'].map(k=>[k,budget[k]])),
    model:pin(model.absolute_path),prompt:input.prompt,output_schema:input.schema,
    observation_path:path.join(root,'outputs','runtime-observation.jsonl'),
    executable,runtime_files:runtimeRows,patch_sha256:FOUR_B_PATCH_SHA256,
    development_budget_class:host.FOUR_B_BUDGET_CLASS,cpu_threads:8};
  plan.budget.control_wall_seconds = budget.control_wall_seconds;
  const startup = {schema:'SOURCE-ONLY-FIXTURE',neverExecuted:true,
    environment:{TEMP:path.join(root,'tmp'),TMP:path.join(root,'tmp')}};
  const draft = {task_id:TASK,proposed_profile_id:host.PROFILE_ID,purpose:'qualification',budget,input,model,
    device:{cpu_threads:8,gpu_layers:0,substitution_allowed:false},
    source:{head:'a'.repeat(40),files:[pin('scripts/model-program/SOURCE-ONLY.cjs')]},
    planned_namespace:{root,ledger_child:'ledger',output_child:'outputs',observation_name:'runtime-observation.jsonl',
      reuse_old_m1_ledger:false,physical_same_principal_isolation_claimed:false},
    fixed_startup_preparation:{execution_plan_without_runtime_monotonic_deadline:plan,
      execution_plan_sha256:objectSha(plan),startup,startup_sha256:objectSha(startup),
      ledger_directory:path.join(root,'ledger'),output_directory:path.join(root,'outputs'),output_name:'runtime-observation.jsonl'}};
  const window = {not_before:'2027-01-02T04:00:00Z',stop_at:'2027-01-09T04:00:00Z'};
  const request = host.makeQualificationRequestPayload(draft,window), p = request.payload;
  const binding = {kind:'EXACT_BOUNDED_QUALIFICATION_EXPERIMENT',task_id:TASK,purpose_id:'qualification',
    budget:{attempts:1,model_calls:1,input_tokens:4096,output_tokens:1024,total_tokens:5120,wall_seconds:480,
      control_total_seconds:600,development_budget_class:host.FOUR_B_BUDGET_CLASS,paid_cost:0},
    window:clone(window),model_pin:{path:model.absolute_path,bytes:model.bytes,sha256:model.sha256},
    prohibited:['WEIGHT_LEARNING','TRAINING','MODEL_SELECTION_OR_TUNING','FINAL_HOLDOUT','PROTECTED48',
      'PRODUCTION','PAID_CALLS','DATA_GATE'],
    execution_gates:[...GATES],
    authorization_artifacts:{data_permission:'86ab54cf-a9d1-426e-886c-c3379c86882f@1',
      experiment_profile:'7aa213d6-5946-455e-bec2-1fa599ff38d4@1',
      domain_authority_receipt:'24a2fd0f-9a3a-42af-bf4c-8e7088a568d5@1'}};
  const record = {id:'SOURCE-ONLY-OWNER',version:1,record_type:'decision',authority:'user_explicit',
    lifecycle_status:'active',canonical_scope:SCOPE,receipt_id:'SOURCE-ONLY-RECEIPT',
    content_hash:request.requestSha256,type_fields:{binding,rationale:'SOURCE ONLY QUALIFICATION'}};
  const ownerCapture = {structuredContent:{status:'committed',receipt_id:record.receipt_id,
    event_ids:['SOURCE-ONLY'],supplemental:{record}}};
  const profileRecord = {id:'7aa213d6-5946-455e-bec2-1fa599ff38d4',version:1,content_hash:'c'.repeat(64)};
  const bindingArgs = {requestBytes:request.requestBytes,expectedRequestSha256:request.requestSha256,
    ownerCapture,sessionRef:'SOURCE-ONLY-SESSION',
    livePins:{claim_id:'SOURCE-ONLY-CLAIM',claim_fence:1,task_version:2,task_query:'SOURCE ONLY TASK',
      holder_session_ref:'SOURCE-ONLY-SESSION'},profileRecord};
  return {draft,window,request,p,record,binding,ownerCapture,profileRecord,bindingArgs};
}
test('qualification preparation is prepared-not-issued with exact reader and controller shapes',()=>{
  const f = fixture();
  const prepared = host.prepareFixedQualificationOwnerBinding(f.bindingArgs);
  assert.equal(prepared.readiness,'PREPARED_NOT_ISSUED');
  assert.equal(prepared.permission_issued,false);
  assert.equal(prepared.authority_effect,'NONE');
  assert.ok(Object.isFrozen(prepared.candidate_manifest));
  assert.equal(Object.keys(prepared.candidate_identity).length,8);
  // Reader-side issued pins: every key the live currentness reader requires.
  const m = prepared.candidate_manifest;
  assert.equal(m.task_id,TASK);
  assert.equal(m.profile_id,'M2-QUALIFICATION-REFERENCE-BASELINE-0ceb6352ce11');
  assert.equal(m.profile_record_id,'7aa213d6-5946-455e-bec2-1fa599ff38d4');
  assert.match(m.profile_sha256,/^[0-9a-f]{64}$/);
  assert.equal(m.request_sha256,f.request.requestSha256);
  assert.equal(m.request_sha256,f.record.content_hash);
  assert.match(m.execution_plan_sha256,/^[0-9a-f]{64}$/);
  assert.match(m.startup_sha256,/^[0-9a-f]{64}$/);
  assert.equal(m.live_pins.claim_id,'SOURCE-ONLY-CLAIM');
  assert.equal(m.live_pins.claim_fence,1);
  assert.equal(m.live_pins.task_version,2);
  assert.equal(m.live_pins.task_query,'SOURCE ONLY TASK');
  assert.equal(m.max_attempts,1);
  assert.equal(m.artifact_pins.length,3);
  // Controller-side binding and bootstrap.
  const bound = prepared.candidate_binding;
  assert.equal(bound.identity.binding_record_id,f.record.id);
  assert.equal(bound.identity.binding_version,f.record.version);
  assert.equal(bound.identity.binding_receipt_id,f.record.receipt_id);
  assert.equal(bound.execution_plan_sha256,m.execution_plan_sha256);
  const boot = prepared.candidate_bootstrap;
  assert.equal(stable(boot.identity),stable(prepared.candidate_identity));
  assert.equal(boot.remaining_seconds,585);
  assert.equal(boot.plan.development_budget_class,host.FOUR_B_BUDGET_CLASS);
  assert.equal(boot.plan.cpu_threads,8);
  assert.ok(!Object.hasOwn(prepared,'issued'));
  assert.ok(!Object.hasOwn(host,'runFixedQualificationChild'));
});
test('request hash is the binding decision content hash and drift is refused',()=>{
  const f = fixture();
  const g = fixture();
  g.record.content_hash = 'd'.repeat(64);
  assert.throws(() => host.prepareFixedQualificationOwnerBinding({...g.bindingArgs,
    expectedRequestSha256:g.request.requestSha256}), /REQUEST_BINDING_MISMATCH/);
});
test('exact qualification purpose, profile and single-attempt 4B budget are required',()=>{
  for (const change of [f=>f.draft.budget.wall_seconds=481,f=>f.draft.budget.output_tokens=1025,
    f=>delete f.draft.budget.development_budget_class,f=>f.draft.budget.control_total_seconds=601,
    f=>f.draft.budget.control_wall_seconds=586,f=>f.draft.budget.observation_bytes=147457,
    f=>f.draft.budget.max_output_storage_bytes=1048577,f=>f.draft.model.bytes=10*1024**3+1,
    f=>f.draft.device.cpu_threads=2,f=>f.draft.device.gpu_layers=1]) {
    const f = fixture(); change(f);
    f.draft.fixed_startup_preparation.execution_plan_sha256 =
      objectSha(f.draft.fixed_startup_preparation.execution_plan_without_runtime_monotonic_deadline);
    assert.throws(() => host.makeQualificationRequestPayload(f.draft,f.window));
  }
  const f = fixture();
  assert.throws(() => host.makeQualificationRequestPayload(f.draft,
    {not_before:'2027-01-02T04:00:00Z',stop_at:'2027-01-10T04:00:00Z'}), /WINDOW_LIMIT/);
});
test('binding mismatch is refused before any pin is emitted',()=>{
  for (const change of [f=>f.binding.authorization_artifacts.experiment_profile='00000000-0000-4000-8000-000000000000@1',
    f=>f.binding.model_pin.sha256='2'.repeat(64),f=>f.binding.model_pin.bytes=2,
    f=>f.binding.window={not_before:'2027-01-02T04:00:00Z',stop_at:'2027-01-08T04:00:00Z'},
    f=>f.binding.budget.attempts=2,f=>f.binding.execution_gates=f.binding.execution_gates.slice(0,4),
    f=>f.binding.prohibited=[],f=>f.binding.purpose_id='development']) {
    const f = fixture(); change(f);
    assert.throws(() => host.prepareFixedQualificationOwnerBinding(f.bindingArgs));
  }
});
test('plan asset drift is refused before any request is emitted',()=>{
  for (const change of [f=>f.draft.fixed_startup_preparation.execution_plan_without_runtime_monotonic_deadline.model.sha256='2'.repeat(64),
    f=>{const p=f.draft.fixed_startup_preparation.execution_plan_without_runtime_monotonic_deadline;
      p.prompt={...p.prompt,sha256:'2'.repeat(64)};},
    f=>{const p=f.draft.fixed_startup_preparation.execution_plan_without_runtime_monotonic_deadline;
      p.output_schema={...p.output_schema,sha256:'2'.repeat(64)};}]) {
    const f = fixture(); change(f);
    f.draft.fixed_startup_preparation.execution_plan_sha256 =
      objectSha(f.draft.fixed_startup_preparation.execution_plan_without_runtime_monotonic_deadline);
    assert.throws(() => host.makeQualificationRequestPayload(f.draft,f.window), /PLAN_ASSETS/);
  }
});
test('runtime closure and patch pins are the reviewed 4B values',()=>{
  const f = fixture();
  const plan = f.draft.fixed_startup_preparation.execution_plan_without_runtime_monotonic_deadline;
  assert.equal(plan.patch_sha256,FOUR_B_PATCH_SHA256);
  const rows = new Map(plan.runtime_files.map(row => [path.basename(row.path),row]));
  assert.equal(rows.size,9);
  for (const [name,[bytes,sha256]] of Object.entries(FOUR_B_RUNTIME_FILES)) {
    assert.equal(rows.get(name).bytes,bytes,name);
    assert.equal(rows.get(name).sha256,sha256,name);
  }
  assert.equal(plan.executable,rows.get('llama-completion.exe'));
});
test('explicit hash domain excludes later capture and results and emits preparation only',()=>{
  const f = fixture(), original = Buffer.from(f.request.requestBytes);
  f.draft.owner_experiment_approval = {selfReported:true};
  f.draft.issued_profile = {status:'ISSUED'};
  f.draft.request_sha256 = '9'.repeat(64);
  f.draft.result = {anything:true};
  assert.deepEqual(host.makeQualificationRequestPayload(f.draft,f.window).requestBytes,original);
  const prepared = host.prepareFixedQualificationOwnerBinding(f.bindingArgs);
  assert.equal(prepared.readiness,'PREPARED_NOT_ISSUED');
  assert.equal(prepared.permission_issued,false);
  assert.equal(prepared.authority_effect,'NONE');
  assert.ok(!Object.hasOwn(prepared,'issued'));
});
