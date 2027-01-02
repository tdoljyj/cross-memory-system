'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const testEnv = name => process.env['WHIMWREN_MODEL_SOURCE_TEST_' + name];
const {makeQualificationHostBridge, makeWhimwrenQualificationHostBridge,
  runFixedQualificationChild, SCHEMA, BOOTSTRAP_SCHEMA} =
  require('../scripts/model-program/qualification_host_bridge.cjs');
// win32-suite tests remove their temp directories only through test-temp-cleanup.mjs
// (the static guard in scripts/ci/test-output-capture.test.mjs bans bare recursive deletes there).
const { removeTestDirectory } = require('../scripts/ci/test-temp-cleanup.mjs');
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
// The fixed bridge asserts process.platform === 'win32' and a Windows SystemRoot for its child,
// so its controller tests only run where the bridge runs (the win32-only model-qualification suite).
const WINDOWS_ONLY = process.platform === 'win32' ? false : 'the fixed bridge runs on the Windows host only';

// These are explicitly Source fixtures, not actual Owner approval or permission.
function bridgeFixture() {
  const bound = {identity: {task_id: TASK, profile_id: PROFILE_ID,
    profile_sha256: '3'.repeat(64), request_sha256: '1'.repeat(64),
    binding_record_id: 'SOURCE-ONLY-APPROVAL', binding_version: 1,
    binding_receipt_id: 'SOURCE-ONLY-RECEIPT'}, execution_plan_sha256: '2'.repeat(64)};
  const childIdentity = {task_id: TASK, profile_id: PROFILE_ID,
    profile_sha256: '3'.repeat(64), request_sha256: '1'.repeat(64),
    approval_record_id: 'SOURCE-ONLY-APPROVAL', approval_version: 1,
    approval_receipt_id: 'SOURCE-ONLY-RECEIPT', ledger_directory: 'C:\\SOURCE-ONLY'};
  const observation = {kind: 'CURRENT_OWNER_BINDING_AND_ARTIFACTS_OBSERVATION',
    binding_record_id: 'SOURCE-ONLY-APPROVAL', binding_version: 1,
    binding_receipt_id: 'SOURCE-ONLY-RECEIPT', binding_content_hash: '4'.repeat(64),
    task_id: TASK, task_version: 2, claim_id: 'SOURCE ONLY CLAIM', claim_fence: 3,
    request_sha256: '1'.repeat(64), profile_sha256: '3'.repeat(64),
    authorization_artifacts: {experiment_profile: PROFILE_REC + '@1',
      domain_authority_receipt: RECEIPT_REC + '@1', data_permission: PERM_REC + '@1'},
    authority_effect: 'NONE', permission_issued: false, attempt_consumed: false};
  return {bound, childIdentity, observation};
}
const frame = (fixture, sequence = 1) => ({schema: SCHEMA, id: '1'.repeat(32), sequence,
  phase: 'consume', binding: {identity: structuredClone(fixture.childIdentity),
    execution_plan_sha256: fixture.bound.execution_plan_sha256}});

test('bridge maps the reader observation onto the exact channel field set', async () => {
  const f = bridgeFixture();
  let calls = 0;
  const bridge = makeQualificationHostBridge({bound: f.bound, childIdentity: f.childIdentity,
    reader: {read: async (phase, actual) => {
      calls++;
      assert.equal(phase, 'consume');
      assert.deepEqual(actual, f.bound);
      return f.observation;
    }}});
  const reply = await bridge.handle(frame(f));
  assert.equal(calls, 1);
  assert.equal(reply.admitted, true);
  assert.deepEqual(reply.observation, {kind: 'CURRENT_OWNER_DECISION_AND_PROFILE_BINDING_OBSERVATION',
    approval_record_id: 'SOURCE-ONLY-APPROVAL', approval_version: 1,
    approval_receipt_id: 'SOURCE-ONLY-RECEIPT', approval_content_hash: '4'.repeat(64),
    task_id: TASK, task_version: 2, claim_id: 'SOURCE ONLY CLAIM', claim_fence: 3,
    request_sha256: '1'.repeat(64), profile_sha256: '3'.repeat(64),
    authority_effect: 'NONE', permission_issued: false, attempt_consumed: false});
  await assert.rejects(bridge.handle(frame(f)), /REPLAY/);
});

test('drift, refusal and concurrency seal the bridge without relaying secrets', async () => {
  const f = bridgeFixture();
  let calls = 0;
  const bridge = makeQualificationHostBridge({bound: f.bound, childIdentity: f.childIdentity,
    reader: {read: async () => { calls++; throw Error('SECRET'); }}});
  const reply = await bridge.handle(frame(f));
  assert.equal(reply.admitted, false);
  assert.equal(reply.observation, null);
  assert.ok(!JSON.stringify(reply).includes('SECRET'));
  await assert.rejects(bridge.handle(frame(f, 2)), /SEALED/);
  assert.equal(calls, 1);
  const drifted = frame(f);
  drifted.binding.identity.request_sha256 = '9'.repeat(64);
  const second = makeQualificationHostBridge({bound: f.bound, childIdentity: f.childIdentity,
    reader: {read: async () => { calls++; return f.observation; }}});
  await assert.rejects(second.handle(drifted), /DRIFT/);
  assert.equal(calls, 1);
  const third = makeQualificationHostBridge({bound: f.bound, childIdentity: f.childIdentity,
    reader: {read: () => new Promise(() => {})}});
  const first = third.handle(frame(f));
  await assert.rejects(third.handle(frame(f, 2)), /CONCURRENT/);
  assert.ok(first);
});

test('child identity must bind the captured approval decision', () => {
  const f = bridgeFixture();
  const wrong = structuredClone(f.childIdentity);
  wrong.approval_record_id = 'OTHER-RECORD';
  assert.throws(() => makeQualificationHostBridge({bound: f.bound, childIdentity: wrong,
    reader: {read: async () => f.observation}}), /IDENTITY_BINDING_MISMATCH/);
});

test('production composition rejects a serialized capture before Host tool calls', () => {
  const f = bridgeFixture();
  assert.throws(() => makeWhimwrenQualificationHostBridge({tools: {},
    ownerCapture: {structuredContent: f.observation}, issued: {status: 'CANDIDATE'},
    sessionRef: 'SOURCE ONLY SESSION', bound: f.bound, childIdentity: f.childIdentity}),
  /ORIGINAL_OWNER_CAPTURE_REQUIRED/);
});

// Entire fixed controller integration uses Source-only captures and a pinned
// non-model child fixture. Neither test data nor a fixture Profile is authority.
function resolvePython() {
  const {spawnSync} = require('node:child_process');
  const exe = testEnv('PYTHON') || 'python';
  const probe = spawnSync(exe, ['-I', '-c', 'import sys;print(sys.executable)'],
    {shell: false, windowsHide: true, encoding: 'utf8'});
  assert.equal(probe.status, 0, 'exact test Python is required; no silent skip: ' + (probe.stderr || ''));
  return probe.stdout.trim();
}

async function controllerFixture(action, {wallSeconds = 12} = {}) {
  const fs = require('node:fs/promises'), path = require('node:path'),
    crypto = require('node:crypto'), os = require('node:os');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qual-source-'));
  const digest = value => crypto.createHash('sha256').update(value).digest('hex');
  const stable = value => Array.isArray(value) ? '[' + value.map(stable).join(',') + ']' :
    value && typeof value === 'object' ? '{' + Object.keys(value).sort().map(k =>
      JSON.stringify(k) + ':' + stable(value[k])).join(',') + '}' : JSON.stringify(value);
  const pin = async file => {
    const data = await fs.readFile(file);
    return {path: file, bytes: data.length, sha256: digest(data)};
  };
  const names = ['development_completion_entry.py', 'development_attempt_ledger.py',
    'development_currentness_channel.py', 'development_windows_namespace.py',
    'observed_completion_execution.py', 'local_completion_execution.py'];
  const original = path.resolve(__dirname, '../scripts/model-program');
  for (const name of names) await fs.copyFile(path.join(original, name), path.join(root, name));
  // Modify only a temporary child fixture, never the admitted Source or model.
  await fs.appendFile(path.join(root, names[0]), '\n' + action + '\n');
  const record = {id: 'SOURCE-ONLY-APPROVAL', record_type: 'decision', authority: 'user_explicit',
    lifecycle_status: 'active', canonical_scope: SCOPE, receipt_id: 'SOURCE-ONLY-RECEIPT',
    content_hash: '1'.repeat(64), content: 'SOURCE FIXTURE NO MODEL OR PERMISSION', version: 1,
    type_fields: {rationale: 'SOURCE FIXTURE RATIONALE', binding: {
      kind: 'EXACT_BOUNDED_QUALIFICATION_EXPERIMENT', task_id: TASK, purpose_id: 'qualification',
      // Pinned constants: nothing on this path reads the window (bridge and channel
      // never check it), so a constant keeps the test off the real clock the guard forbids.
      window: {not_before: '2027-01-02T00:00:00Z', stop_at: '2027-01-03T00:00:00Z'},
      budget: {attempts: 1, model_calls: 1, paid_cost: 0, development_budget_class: FOUR_B,
        wall_seconds: 480, control_total_seconds: 600},
      authorization_artifacts: {experiment_profile: PROFILE_REC + '@1',
        domain_authority_receipt: RECEIPT_REC + '@1', data_permission: PERM_REC + '@1'},
      model_pin: {path: 'SOURCE ONLY', bytes: 1024, sha256: '5'.repeat(64)},
      execution_gates: GATES, prohibited: ['SOURCE ONLY']}}};
  const plan = {development_budget_class: FOUR_B, cpu_threads: 8,
    budget: {wall_seconds: wallSeconds}};
  const pythonPath = resolvePython();
  const python = await pin(pythonPath);
  const sourceFiles = await Promise.all(names.map(name => pin(path.join(root, name))));
  const environment = {};
  if (process.platform === 'win32') {
    for (const name of ['SystemRoot', 'WINDIR', 'TEMP', 'TMP']) {
      const key = Object.keys(process.env).find(k => k.toLowerCase() === name.toLowerCase());
      if (key) environment[name] = process.env[key];
    }
    environment.PATH = path.join(environment.SystemRoot, 'System32');
  } else {
    // Linux/macOS runners have no SystemRoot (path.join(undefined) threw ERR_INVALID_ARG_TYPE);
    // a minimal fixed PATH keeps the child isolated the same way the Windows branch does.
    for (const name of ['HOME', 'TMPDIR', 'LANG']) {
      const key = Object.keys(process.env).find(k => k.toLowerCase() === name.toLowerCase());
      if (key) environment[name] = process.env[key];
    }
    environment.PATH = [path.dirname(pythonPath), '/usr/bin', '/bin'].join(path.delimiter);
  }
  const issued = {status: 'ISSUED', task_id: TASK, profile_id: PROFILE_ID,
    profile_record_id: PROFILE_REC, profile_sha256: '3'.repeat(64), request_sha256: '1'.repeat(64),
    execution_plan_sha256: digest(stable(plan)), claim_id: 'SOURCE-ONLY-CLAIM', claim_fence: 1,
    task_version: 2, task_query: 'SOURCE ONLY TASK',
    artifact_pins: [PROFILE_REC + '@1', RECEIPT_REC + '@1', PERM_REC + '@1'], max_attempts: 1};
  issued.startup_sha256 = digest(stable({schema: 'whimwren.fixed-development-startup/1', python,
    sourceDirectory: root, sourceFiles, workingDirectory: root, environment}));
  const bound = {identity: {task_id: TASK, profile_id: PROFILE_ID,
    profile_sha256: '3'.repeat(64), request_sha256: '1'.repeat(64),
    binding_record_id: record.id, binding_version: 1, binding_receipt_id: record.receipt_id},
    execution_plan_sha256: issued.execution_plan_sha256};
  const childIdentity = {task_id: TASK, profile_id: PROFILE_ID,
    profile_sha256: '3'.repeat(64), request_sha256: '1'.repeat(64),
    approval_record_id: record.id, approval_version: 1, approval_receipt_id: record.receipt_id,
    ledger_directory: root};
  return {root, fs, args: {
    tools: {mcp__codex_apps__whimwren_whimwren_session_resume: async () => new Promise(() => {}),
      mcp__codex_apps__whimwren_whimwren_search_context: async () => ({}),
      mcp__codex_apps__whimwren_whimwren_session_reconcile: async () => ({}),
      mcp__codex_apps__whimwren_whimwren_work_verify: async () => ({})},
    ownerCapture: {structuredContent: {status: 'committed', receipt_id: record.receipt_id,
      event_ids: [999999999], supplemental: {record}}},
    issued, sessionRef: 'SOURCE-ONLY-SESSION', bound, childIdentity, python,
    sourceDirectory: root, sourceFiles, workingDirectory: root,
    bootstrap: {schema: BOOTSTRAP_SCHEMA, identity: childIdentity, plan,
      live_pins: {task_version: 2, claim_id: issued.claim_id, claim_fence: 1},
      output_directory: root, output_name: 'SOURCE_ONLY.jsonl', remaining_seconds: wallSeconds}}};
}

function refusedChildFixture(body) {
  return `import sys,json,time,subprocess
from development_currentness_channel import PrivateCurrentnessChannel
class SourceOnlyHost:
 def __enter__(self): return self
 def __exit__(self,*a): pass
 def execute(self,identity,plan):
  binding={"identity":identity,"execution_plan_sha256":observed.legacy.digest({k:v for k,v in plan.items() if k!="deadline_monotonic"})}
  channel=PrivateCurrentnessChannel(sys.stdin.buffer,sys.stdout.buffer,live_pins={"task_version":2,"claim_id":"SOURCE-ONLY-CLAIM","claim_fence":1})
${body}
FixedDevelopmentEntry.for_whimwren_stdio=classmethod(lambda cls,**kwargs:SourceOnlyHost())`;
}

function refuseProtectedRead(fixture) {
  let calls = 0;
  fixture.args.tools.mcp__codex_apps__whimwren_whimwren_session_resume = async () => {
    calls++;
    throw Error('SOURCE_ONLY_PROTECTED_READ_REFUSED');
  };
  return () => calls;
}

const sourceOnlyHost = 'class SourceOnlyHost:\n def __enter__(self): return self\n def __exit__(self,*a): pass\n def execute(self,identity,plan): return {"owned_cleanup_verified":True,"authority_effect":"NONE","elapsed_seconds":1e-7,"budget_reservation":{"status":"SPENT_BEFORE_MODEL_LOAD"},"observation_capture":{"raw":b"SOURCE ONLY"}}\nFixedDevelopmentEntry.for_whimwren_stdio=classmethod(lambda cls,**kwargs:SourceOnlyHost())';

test('qualification controller captures private bootstrap and nested bytes without a model', {skip: WINDOWS_ONLY}, async () => {
  const f = await controllerFixture(sourceOnlyHost);
  try {
    const result = await runFixedQualificationChild(f.args);
    assert.equal(result.observation_capture.raw.encoding, 'base64');
    assert.equal(result.elapsed_seconds.encoding, 'float64_hex');
    assert.equal(Buffer.from(result.observation_capture.raw.data, 'base64').toString(), 'SOURCE ONLY');
  } finally { await removeTestDirectory(f.root); }
});

test('qualification controller refuses any issued pin other than one attempt', {skip: WINDOWS_ONLY}, async () => {
  const f = await controllerFixture(sourceOnlyHost);
  try {
    await assert.rejects(runFixedQualificationChild({...f.args,
      issued: {...f.args.issued, max_attempts: 2}}), /QUALIFICATION_SINGLE_ATTEMPT/);
  } finally { await removeTestDirectory(f.root); }
});

test('qualification controller rejects startup drift and incomplete closure before launching', {skip: WINDOWS_ONLY}, async () => {
  const f = await controllerFixture('raise Exception("MUST NOT LAUNCH")');
  try {
    const wrong = {...f.args, workingDirectory: __dirname};
    await assert.rejects(runFixedQualificationChild(wrong), /STARTUP_PINS/);
    await assert.rejects(runFixedQualificationChild({...f.args,
      sourceFiles: f.args.sourceFiles.slice(1)}), /SOURCE_CLOSURE/);
  } finally { await removeTestDirectory(f.root); }
});

test('refusal allows real non-model child cleanup and a typed failed terminal', {skip: WINDOWS_ONLY}, async () => {
  const f = await controllerFixture(refusedChildFixture(`  process=subprocess.Popen([sys.executable,"-I","-S","-c","import time;time.sleep(60)"],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
  refused=False
  try:
   channel("running",binding)
  except Exception:
   refused=True
  finally:
   time.sleep(0.15)
   process.terminate()
   process.wait(timeout=2)
  assert refused and process.poll() is not None
  return {"outcome":"ADMISSION_LOST","owned_cleanup_verified":True,"authority_effect":"NONE","budget_reservation":{"status":"SPENT_BEFORE_MODEL_LOAD"},"source_child_reaped":process.poll() is not None}`));
  const calls = refuseProtectedRead(f);
  try {
    const result = await runFixedQualificationChild(f.args);
    assert.equal(result.outcome, 'ADMISSION_LOST');
    assert.equal(result.source_child_reaped, true);
    assert.equal(result.owned_cleanup_verified, true);
    assert.equal(result.budget_reservation.status, 'SPENT_BEFORE_MODEL_LOAD');
    assert.equal(calls(), 1, 'refusal is delivered once without a new protected read');
  } finally { await removeTestDirectory(f.root); }
});

test('another effect request after refusal is killed before any protected read', {skip: WINDOWS_ONLY}, async () => {
  const f = await controllerFixture(refusedChildFixture(`  try:
   channel("running",binding)
  except Exception:
   pass
  frame={"schema":"${SCHEMA}","id":"${'f'.repeat(32)}","sequence":2,"phase":"before_start","binding":binding}
  sys.stdout.buffer.write((json.dumps(frame,sort_keys=True,separators=(",",":"))+"\\n").encode())
  sys.stdout.buffer.flush()
  time.sleep(60)`));
  const calls = refuseProtectedRead(f);
  try {
    await assert.rejects(runFixedQualificationChild(f.args), /CURRENTNESS_AFTER_REFUSAL/);
    assert.equal(calls(), 1, 'sealed admission cannot dispatch the second request');
  } finally { await removeTestDirectory(f.root); }
});

test('an unresolved protected reader cannot extend the fixed deadline', {skip: WINDOWS_ONLY}, async () => {
  const f = await controllerFixture(refusedChildFixture(`  try:
   channel("preflight",binding)
  except Exception:
   pass
  time.sleep(60)`), {wallSeconds: 8});
  try {
    // No stopwatch: the guard forbids real-clock reads in test code. The rejects itself
    // proves the controller's fixed deadline fired while the reader stayed hung.
    await assert.rejects(runFixedQualificationChild(f.args), /DEADLINE/);
  } finally { await removeTestDirectory(f.root); }
});
