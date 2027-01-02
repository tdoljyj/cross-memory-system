'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {makeQualificationCurrentnessReader} = require('../scripts/model-program/qualification_whimwren_currentness.cjs');
const SCOPE = 'project:0597aa60-9b98-4da6-a4ab-63d7705b632f';
const TASK = '1502fd80-8ff8-4adc-b4f5-da6d462f4f8a';
const PROFILE_ID = 'M2-QUALIFICATION-REFERENCE-BASELINE-0ceb6352ce11';
const FOUR_B = 'm1_shortlist_4b_bf16_cpu8_v1';
const PROFILE_REC = '123e4567-e89b-12d3-a456-426614174000';
const RECEIPT_REC = '123e4567-e89b-12d3-a456-426614174001';
const PERM_REC = '123e4567-e89b-12d3-a456-426614174002';
const GATES = ['trusted_execution_entry_installed',
  'owner_host_verification_EXTERNALLY_ADMITTED_FOR_EXACT_EXECUTION',
  'binding_and_artifacts_CURRENT', 'create_only_ledger_max1_no_retry',
  'stop_on_consumed_or_unknown'];
const clone = value => JSON.parse(JSON.stringify(value));
// Fixed instant for the mocked Date (2027-01-02T04:00:00Z): the CI clock guard forbids
// real-clock reads in test code; every test enables t.mock.timers with this now and the
// reader under test sees the same mocked clock in this process.
const NOW_MS = 1798776000000;

// These are explicitly Source fixtures, not actual Owner approval or permission.
function fixture() {
  const window = {not_before: new Date(NOW_MS-10000).toISOString(),
    stop_at: new Date(NOW_MS+60000).toISOString()};
  const binding = {kind: 'EXACT_BOUNDED_QUALIFICATION_EXPERIMENT', task_id: TASK,
    purpose_id: 'qualification', window,
    budget: {attempts: 1, model_calls: 1, paid_cost: 0, development_budget_class: FOUR_B,
      wall_seconds: 480, control_total_seconds: 600},
    authorization_artifacts: {experiment_profile: PROFILE_REC+'@1',
      domain_authority_receipt: RECEIPT_REC+'@1', data_permission: PERM_REC+'@1'},
    model_pin: {path: 'SOURCE-ONLY-MODEL', bytes: 1024, sha256: '9'.repeat(64)},
    execution_gates: GATES, prohibited: ['WEIGHT_LEARNING', 'TRAINING']};
  const record = {id:'SOURCE-ONLY-BINDING', record_type:'decision', authority:'user_explicit',
    lifecycle_status:'active', canonical_scope:SCOPE, receipt_id:'SOURCE-ONLY-RECEIPT',
    content_hash:'1'.repeat(64), content:'SOURCE FIXTURE NOT PERMISSION', version:1,
    type_fields:{binding:clone(binding), rationale:'SOURCE FIXTURE NOT PERMISSION'}};
  const ownerCapture = {structuredContent:{status:'committed',receipt_id:record.receipt_id,
    event_ids:['999999999'], supplemental:{record}}};
  const issued = {task_id:TASK, profile_id:PROFILE_ID, profile_record_id:PROFILE_REC,
    request_sha256:record.content_hash, profile_sha256:'3'.repeat(64),
    execution_plan_sha256:'4'.repeat(64), claim_id:'SOURCE-ONLY-CLAIM',
    claim_fence:1, task_version:2, task_query:'SOURCE ONLY TASK TITLE',
    artifact_pins:[PROFILE_REC+'@1', RECEIPT_REC+'@1', PERM_REC+'@1']};
  const claim = {status:'ACTIVE',task_id:TASK,context_key:SCOPE,claim_id:issued.claim_id,
    fence:1,holder_session_ref:'SOURCE-ONLY-SESSION',execution_handover_pending:false};
  const row = (id,record_type,version,content) => ({id,record_type,version,content,kind:'record',scope:SCOPE,
    authoritative:true,record_currentness:'CURRENT',projection_currentness:'CURRENT',lifecycle_status:'active'});
  const responses = {resume:{status:'restored',context_key:SCOPE,session_token:'SOURCE-NOT-A-TOKEN',
      required_reads:[],active_constraints:[{id:'SOURCE-CONSTRAINT',version:1}],active_work_claims:[claim]},
    binding:{status:'ok',results:[row(record.id,'decision',1,record.content)]},
    task:{status:'ok',results:[row(TASK,'task',2,'SOURCE ONLY TASK')]},
    artifacts:{[PROFILE_REC]:row(PROFILE_REC,'decision',1,'SOURCE ARTIFACT'),
      [RECEIPT_REC]:row(RECEIPT_REC,'decision',1,'SOURCE ARTIFACT'),
      [PERM_REC]:row(PERM_REC,'decision',1,'SOURCE ARTIFACT')},
    verify:{status:'ok',verdict:'ADMITTED',current_fence:1,claim},
    reconcile:{status:'current',receipt_kind:'CURRENTNESS_ADMISSION',
      currentness_state:'CURRENT',admission_eligible:true,
      currentness_receipt_id:'123e4567-e89b-12d3-a456-426614174003',
      evaluation_digest:'5'.repeat(64),currentness_vector_digest:'6'.repeat(64)}};
  responses.binding.results[0].type_fields=clone(record.type_fields);
  const calls=[];
  const tools = {};
  tools.mcp__codex_apps__whimwren_whimwren_session_resume = async args => {calls.push(['resume',args]);return {structuredContent:responses.resume};};
  tools.mcp__codex_apps__whimwren_whimwren_search_context = async args => {
    calls.push(['search',args]);
    if (args.query===record.id) return {structuredContent:responses.binding};
    if (args.query===issued.task_query) return {structuredContent:responses.task};
    if (responses.artifacts[args.query]) return {structuredContent:{status:'ok',results:[responses.artifacts[args.query]]}};
    return {structuredContent:{status:'ok',results:[]}};};
  tools.mcp__codex_apps__whimwren_whimwren_work_verify = async args => {calls.push(['verify',args]);return {structuredContent:responses.verify};};
  tools.mcp__codex_apps__whimwren_whimwren_session_reconcile = async args => {calls.push(['reconcile',args]);return {structuredContent:responses.reconcile};};
  const bound = {identity:{task_id:TASK,profile_id:issued.profile_id,profile_sha256:issued.profile_sha256,
    request_sha256:issued.request_sha256,binding_record_id:record.id,binding_version:record.version,
    binding_receipt_id:record.receipt_id},execution_plan_sha256:issued.execution_plan_sha256};
  return {tools,ownerCapture,issued,sessionRef:'SOURCE-ONLY-SESSION',responses,calls,bound,record,
    readPrerequisiteRefs:[{id:'SOURCE-CONSTRAINT',version:1}]};
}

function reconciliationHints(f, overall='STALE') {
  f.responses.resume.required_reads=['project.task','project.state','global.authority'];
  f.responses.resume.currentness_evaluation={overall,authoritative:false,reconciliation_required:true,
    currentness_vector_digest:'7'.repeat(64),checkpoint_id:'223e4567-e89b-12d3-a456-426614174004'};
  return f;
}

function constructionRejects(changes, code) {
  for (const change of changes) {
    const f=fixture();change(f);
    assert.throws(()=>makeQualificationCurrentnessReader(f),new RegExp(code),JSON.stringify(change));
  }
}

test('fixed read-only calls preserve observation-only authority and no secrets returned',async(t)=>{
  t.mock.timers.enable({apis:['Date'], now: NOW_MS});
  const f=fixture(), reader=makeQualificationCurrentnessReader(f);
  const result=await reader.read('before_resume',f.bound);
  assert.equal(result.kind,'CURRENT_OWNER_BINDING_AND_ARTIFACTS_OBSERVATION');
  assert.equal(result.authority_effect,'NONE');assert.equal(result.permission_issued,false);
  assert.equal(result.attempt_consumed,false);assert.equal(result.binding_version,1);
  assert.equal(result.task_version,2);assert.equal(result.claim_fence,1);
  assert.deepEqual(result.authorization_artifacts,{experiment_profile:PROFILE_REC+'@1',
    domain_authority_receipt:RECEIPT_REC+'@1',data_permission:PERM_REC+'@1'});
  assert.ok(!JSON.stringify(result).includes('SOURCE-NOT-A-TOKEN'));
  assert.equal(f.calls.filter(([name])=>name==='search').length,5);
  assert.deepEqual(f.calls.map(([name])=>name),
    ['resume','reconcile','search','search','search','search','search','verify']);
  assert.ok(!('pr_ref' in f.calls.find(([name])=>name==='verify')[1]));
});

test('exact stale or unknown checkpoint hints enter formal admission without rewriting restore',async(t)=>{
  t.mock.timers.enable({apis:['Date'], now: NOW_MS});
  for(const overall of ['STALE','UNKNOWN']) {
    const f=reconciliationHints(fixture()),restored=clone(f.responses.resume);
    assert.notEqual(f.responses.resume.currentness_evaluation.currentness_vector_digest,
      f.responses.reconcile.currentness_vector_digest);
    const result=await makeQualificationCurrentnessReader(f).read('preflight',f.bound);
    assert.deepEqual(f.responses.resume,restored);
    assert.deepEqual(f.calls.map(([name])=>name),
      ['resume','reconcile','search','search','search','search','search','verify']);
    assert.equal(result.authority_effect,'NONE');
    assert.equal(result.permission_issued,false);
    assert.equal(result.attempt_consumed,false);
  }
});

test('owner capture and decision shape are refused before any read', t => {
  t.mock.timers.enable({apis:['Date'], now: NOW_MS});
  constructionRejects([
    f=>f.ownerCapture.structuredContent.status='pending',
    f=>delete f.ownerCapture.structuredContent.receipt_id,
    f=>f.ownerCapture.structuredContent.event_ids=[],
    f=>delete f.ownerCapture.structuredContent.supplemental.record,
    f=>f.ownerCapture.structuredContent.supplemental.record.record_type='task',
    f=>f.ownerCapture.structuredContent.supplemental.record.authority='observed',
    f=>f.ownerCapture.structuredContent.supplemental.record.lifecycle_status='completed',
    f=>f.ownerCapture.structuredContent.supplemental.record.canonical_scope='global',
    f=>f.ownerCapture.structuredContent.supplemental.record.receipt_id='OTHER',
    f=>f.ownerCapture.structuredContent.supplemental.record.content_hash='a'.repeat(63),
    f=>delete f.ownerCapture.structuredContent.supplemental.record.type_fields.binding,
    f=>f.ownerCapture.structuredContent.supplemental.record.type_fields.binding=[],
    f=>delete f.ownerCapture.structuredContent.supplemental.record.type_fields.rationale,
    f=>f.ownerCapture.structuredContent.supplemental.record.type_fields.rationale='',
  ],'ORIGINAL_OWNER_CAPTURE_REQUIRED|EXACT_OWNER_DECISION_REQUIRED|EXACT_QUALIFICATION_BINDING_REQUIRED');
});

test('qualification binding payload violations are refused', t => {
  t.mock.timers.enable({apis:['Date'], now: NOW_MS});
  const b=f=>f.ownerCapture.structuredContent.supplemental.record.type_fields.binding;
  constructionRejects([
    f=>b(f).kind='EXACT_BOUNDED_DEVELOPMENT_EXPERIMENT',
    f=>b(f).task_id='00000000-0000-4000-8000-000000000000',
    f=>b(f).purpose_id='development',
    f=>b(f).window=null,
    f=>b(f).window={not_before:'2027-01-02T04:00:00Z',stop_at:'2027-01-09T04:00:00.5Z'},
    f=>b(f).window={not_before:'2027-01-02T04:00:00Z',stop_at:'2027-01-02T03:00:00Z'},
    f=>b(f).window={not_before:'2027-01-01T00:00:00Z',stop_at:'2027-01-09T00:00:00Z'},
    f=>b(f).window={not_before:'not-a-date',stop_at:'2027-01-09T04:00:00Z'},
    f=>b(f).budget.attempts=2,
    f=>b(f).budget.model_calls=2,
    f=>b(f).budget.paid_cost=1,
    f=>b(f).budget.development_budget_class='other',
    f=>b(f).budget.wall_seconds=0,
    f=>b(f).budget.control_total_seconds=100,
    f=>delete f.ownerCapture.structuredContent.supplemental.record.type_fields.binding.authorization_artifacts,
    f=>{const a=b(f).authorization_artifacts;delete a.data_permission;a.extra='1';},
    f=>b(f).model_pin.bytes=0,
    f=>b(f).model_pin.sha256='a'.repeat(63),
    f=>b(f).model_pin.path='',
    f=>b(f).execution_gates=GATES.slice(0,4),
    f=>b(f).execution_gates=[...GATES,'EXTRA'],
    f=>b(f).prohibited=[],
  ],'EXACT_QUALIFICATION_BINDING_REQUIRED|UTC_WINDOW_REQUIRED|APPROVAL_WINDOW|EXACT_SINGLE_ATTEMPT_BUDGET_REQUIRED|ARTIFACT_SET_REQUIRED|MODEL_PIN_REQUIRED|EXECUTION_GATES_REQUIRED|PROHIBITED_REQUIRED');
});

test('issued binding pins and artifact pin sets are refused', t => {
  t.mock.timers.enable({apis:['Date'], now: NOW_MS});
  constructionRejects([
    f=>f.issued.task_id='00000000-0000-4000-8000-000000000000',
    f=>f.issued.profile_id='DEV-SOURCE-ONLY',
    f=>f.issued.profile_record_id='SOURCE-ONLY-NOT-UUID',
    f=>f.issued.profile_sha256='a'.repeat(63),
    f=>f.issued.request_sha256='2'.repeat(64),
    f=>f.issued.execution_plan_sha256='a'.repeat(65),
    f=>f.issued.claim_fence=0,
    f=>f.issued.task_version=0,
    f=>f.issued.task_query='',
    f=>f.issued.artifact_pins=[PROFILE_REC+'@1'],
    f=>f.issued.artifact_pins=[PROFILE_REC+'@1',RECEIPT_REC+'@1',RECEIPT_REC+'@1'],
    f=>f.issued.artifact_pins=[PROFILE_REC+'@2',RECEIPT_REC+'@1',PERM_REC+'@1'],
    f=>f.issued.artifact_pins=[PROFILE_REC+'@1',RECEIPT_REC+'@1',PERM_REC+'@1','123e4567-e89b-12d3-a456-426614174009@1'],
  ],'ISSUED_EXACT_BINDING_REQUIRED|ARTIFACT_PINS_REQUIRED|ARTIFACT_PIN_DUPLICATE|ARTIFACT_PIN_SET_MISMATCH|REQUEST_BINDING_MISMATCH');
});

test('missing protected tools are refused', t => {
  t.mock.timers.enable({apis:['Date'], now: NOW_MS});
  for(const method of ['whimwren_session_resume','whimwren_search_context',
    'whimwren_session_reconcile','whimwren_work_verify']) {
    const f=fixture();delete f.tools['mcp__codex_apps__whimwren_'+method];
    assert.throws(()=>makeQualificationCurrentnessReader(f),/ACTUAL_PROTECTED_TOOL_REQUIRED/);
  }
});

test('expired or early approval window stops before any read',async(t)=>{
  t.mock.timers.enable({apis:['Date'], now: NOW_MS});
  // Construction pins the window from the capture; a past window fails live.
  const f=fixture();
  f.ownerCapture.structuredContent.supplemental.record.type_fields.binding.window=
    {not_before:'2020-01-01T00:00:00Z',stop_at:'2020-01-02T00:00:00Z'};
  const reader=makeQualificationCurrentnessReader(f);
  await assert.rejects(reader.read('preflight',f.bound),/APPROVAL_EXPIRED_OR_EARLY/);
  assert.deepEqual(f.calls.map(([name])=>name),[]);
});

test('session restore and claim currentness are mandatory',async(t)=>{
  t.mock.timers.enable({apis:['Date'], now: NOW_MS});
  for(const change of [
    f=>f.responses.resume.status='current',
    f=>f.responses.resume.session_token=undefined,
    f=>f.responses.resume.context_key='global',
    f=>{f.responses.resume.active_work_claims=[];},
    f=>{f.responses.resume.active_work_claims[0].status='RELEASED';},
    f=>{f.responses.resume.active_work_claims[0].fence=2;},
    f=>{f.responses.resume.active_work_claims[0].holder_session_ref='OTHER';},
    f=>{f.responses.resume.active_work_claims[0].execution_handover_pending=true;},
    f=>{f.responses.resume.active_work_claims[0].task_id='00000000-0000-4000-8000-000000000000';},
  ]) {
    const f=fixture();change(f);
    await assert.rejects(makeQualificationCurrentnessReader(f).read('preflight',f.bound),
      /AUTHORIZED_SESSION_REQUIRED|CLAIM_NOT_CURRENT/);
    assert.deepEqual(f.calls.map(([name])=>name),['resume']);
  }
});

test('binding drift, task drift and artifact drift all stop the final reads',async(t)=>{
  t.mock.timers.enable({apis:['Date'], now: NOW_MS});
  for(const change of [
    f=>{f.responses.binding.results[0].version=2;},
    f=>{f.responses.binding.results[0].content='CHANGED';},
    f=>{f.responses.binding.results[0].type_fields.binding.purpose_id='development';},
    f=>{f.responses.binding.results[0].lifecycle_status='completed';},
    f=>{f.responses.binding.results=[];},
    f=>{f.responses.task.results[0].version=3;},
    f=>{f.responses.task.results=[];},
    f=>{f.responses.artifacts[PROFILE_REC].record_currentness='SHADOWED';},
    f=>{f.responses.artifacts[RECEIPT_REC].version=2;},
    f=>{f.responses.artifacts[PERM_REC].lifecycle_status='revoked';},
    f=>{f.responses.artifacts[RECEIPT_REC]={id:RECEIPT_REC,kind:'record',version:1};},
  ]) {
    const f=fixture();change(f);
    await assert.rejects(makeQualificationCurrentnessReader(f).read('consume',f.bound),
      /APPROVAL_CHANGED_OR_REVOKED|RECORD_NOT_CURRENT_ACTIVE|EXACT_CURRENT_RECORD_UNAVAILABLE|ARTIFACT_VERSION_MISMATCH|TASK_CHANGED_REVALIDATION_REQUIRED/);
  }
});

test('reconcile admission receipt shape is mandatory',async(t)=>{
  t.mock.timers.enable({apis:['Date'], now: NOW_MS});
  const fields=['status','receipt_kind','currentness_state','admission_eligible',
    'currentness_receipt_id','evaluation_digest','currentness_vector_digest'];
  const changes=fields.map(field=>f=>delete f.responses.reconcile[field]);
  changes.push(f=>f.responses.reconcile.status='observation',
    f=>f.responses.reconcile.receipt_kind='OBSERVATION',
    f=>f.responses.reconcile.currentness_state='STALE',
    f=>f.responses.reconcile.admission_eligible=false,
    f=>f.responses.reconcile.currentness_receipt_id='not-a-uuid',
    f=>f.responses.reconcile.evaluation_digest='g'.repeat(64),
    f=>f.responses.reconcile.currentness_vector_digest='a'.repeat(63));
  for(const change of changes) {
    const f=fixture();change(f);
    await assert.rejects(makeQualificationCurrentnessReader(f).read('preflight',f.bound),/CURRENTNESS_UNAVAILABLE/);
  }
});

test('work verify must admit the exact current fence',async(t)=>{
  t.mock.timers.enable({apis:['Date'], now: NOW_MS});
  for(const change of [
    f=>f.responses.verify.verdict='REFUSED',
    f=>f.responses.verify.current_fence=2,
    f=>{f.responses.verify.claim={...f.responses.verify.claim,status:'RELEASED'};},
    f=>{f.responses.verify.claim={...f.responses.verify.claim,holder_session_ref:'OTHER'};},
    f=>delete f.responses.verify.claim,
  ]) {
    const f=fixture();change(f);
    await assert.rejects(makeQualificationCurrentnessReader(f).read('before_result',f.bound),/CLAIM_NOT_VERIFIED/);
  }
});

test('request binding drift and unknown phases stop before reads',async(t)=>{
  t.mock.timers.enable({apis:['Date'], now: NOW_MS});
  const f0=fixture();
  await assert.rejects(makeQualificationCurrentnessReader(f0).read('not_a_phase',f0.bound),/PHASE/);
  assert.deepEqual(f0.calls.map(([name])=>name),[]);
  for(const change of [
    f=>f.bound.identity.binding_version=2,
    f=>f.bound.identity.request_sha256='2'.repeat(64),
    f=>f.bound.identity.profile_sha256='3'.repeat(63),
    f=>f.bound.execution_plan_sha256='4'.repeat(63),
    f=>delete f.bound.identity.binding_record_id,
  ]) {
    const f=fixture();change(f);
    await assert.rejects(makeQualificationCurrentnessReader(f).read('preflight',f.bound),/REQUEST_BINDING_DRIFT/);
    assert.deepEqual(f.calls.map(([name])=>name),[]);
  }
});

test('partial duplicate reordered or unknown restore hints never enter reconcile',async(t)=>{
  t.mock.timers.enable({apis:['Date'], now: NOW_MS});
  for(const reads of [null,{},'project.task',
    ['project.task'],['project.task','project.state'],
    ['project.task','global.authority','project.state'],
    ['project.task','project.state','project.state'],
    ['project.task','project.state','unknown.authority'],
    ['project.task','project.state','global.authority','project.task'],
    Object.assign(new Array(3),{0:'project.task',2:'global.authority'})]) {
    const f=reconciliationHints(fixture());f.responses.resume.required_reads=reads;
    await assert.rejects(makeQualificationCurrentnessReader(f).read('preflight',f.bound),/UPSTREAM_READS_REQUIRED/);
    assert.deepEqual(f.calls.map(([name])=>name),['resume']);
  }
});

test('restore hints require the exact nested stale or unknown evaluation metadata',async(t)=>{
  t.mock.timers.enable({apis:['Date'], now: NOW_MS});
  for(const change of [f=>delete f.responses.resume.currentness_evaluation,
    f=>f.responses.resume.currentness_evaluation=null,
    f=>f.responses.resume.currentness_evaluation=[],
    f=>f.responses.resume.currentness_evaluation={},
    f=>f.responses.resume.currentness_evaluation.overall='CURRENT',
    f=>f.responses.resume.currentness_evaluation.overall='UNRECOGNIZED',
    f=>delete f.responses.resume.currentness_evaluation.overall,
    f=>f.responses.resume.currentness_evaluation.authoritative=true,
    f=>f.responses.resume.currentness_evaluation.authoritative='false',
    f=>delete f.responses.resume.currentness_evaluation.authoritative,
    f=>f.responses.resume.currentness_evaluation.reconciliation_required=false,
    f=>f.responses.resume.currentness_evaluation.reconciliation_required='true',
    f=>delete f.responses.resume.currentness_evaluation.reconciliation_required,
    f=>{delete f.responses.resume.currentness_evaluation;
      f.responses.resume.authoritative=false;f.responses.resume.reconciliation_required=true;}]) {
    const f=reconciliationHints(fixture());change(f);
    await assert.rejects(makeQualificationCurrentnessReader(f).read('preflight',f.bound),/UPSTREAM_READS_REQUIRED/);
    assert.deepEqual(f.calls.map(([name])=>name),['resume']);
  }
  const f=reconciliationHints(fixture());f.responses.resume.status='current';
  await assert.rejects(makeQualificationCurrentnessReader(f).read('preflight',f.bound),/AUTHORIZED_SESSION_REQUIRED/);
  assert.deepEqual(f.calls.map(([name])=>name),['resume']);
});

test('valid reconciliation hints cannot bypass a new or changed upstream constraint',async(t)=>{
  t.mock.timers.enable({apis:['Date'], now: NOW_MS});
  for(const constraint of [{id:'NEW-CONSTRAINT',version:1},{id:'SOURCE-CONSTRAINT',version:2}]) {
    const f=reconciliationHints(fixture());f.responses.resume.active_constraints=[constraint];
    await assert.rejects(makeQualificationCurrentnessReader(f).read('preflight',f.bound),/UPSTREAM_READS_REQUIRED/);
    assert.deepEqual(f.calls.map(([name])=>name),['resume']);
  }
});
