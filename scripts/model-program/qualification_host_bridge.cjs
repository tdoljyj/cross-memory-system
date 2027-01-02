'use strict';
// Qualification-side Host composition for the already issued exact M2
// qualification binding. The fixed Python child closure (development_completion_entry
// and its five pinned dependencies) is reused unchanged: its attempt ledger is
// already create-only and single-use. The qualification differences live here:
// the live reader revalidates the exact qualification binding decision (purpose
// qualification, max one attempt) and this controller adds the max_attempts=1
// and single-launch seals. This is a candidate fixed Host controller. Its
// installation/qualification and the Owner host verification
// (EXTERNALLY_ADMITTED_FOR_EXACT_EXECUTION) are separate, later gates. Nothing
// here issues a Profile, permission, Gate, Grant or attempt.
const SCHEMA = 'whimwren.development-currentness-channel/1';
const BOOTSTRAP_SCHEMA = 'whimwren.fixed-development-child-bootstrap/1';
const STARTUP_SCHEMAS = Object.freeze(['whimwren.fixed-development-startup/1']);
const MAX_FRAME_BYTES = 32768;
const FOUR_B_BUDGET_CLASS = 'm1_shortlist_4b_bf16_cpu8_v1';
const PHASES = new Set(['preflight', 'before_observation_open', 'observation_opened',
  'consume', 'before_start', 'before_resume', 'running', 'before_result']);
const FAILURE_OUTCOMES = new Set(['ADMISSION_LOST', 'LAUNCH_FAILURE', 'TIMEOUT', 'READ_FAILURE',
  'OUTPUT_LIMIT', 'OBSERVATION_UNVERIFIED', 'CLEANUP_UNVERIFIED']);
// Exact field set of the reused child channel's observation; the mapping below
// must produce precisely these keys, no more and no fewer.
const OBSERVATION_FIELDS = ['approval_content_hash', 'approval_record_id', 'approval_receipt_id',
  'approval_version', 'attempt_consumed', 'authority_effect', 'claim_fence', 'claim_id', 'kind',
  'permission_issued', 'profile_sha256', 'request_sha256', 'task_id', 'task_version'];
const stable = value => {
  if (Array.isArray(value)) return '[' + value.map(stable).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.keys(value).sort()
    .map(key => JSON.stringify(key) + ':' + stable(value[key])).join(',') + '}';
  if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('NONFINITE_BINDING');
  const encoded = JSON.stringify(value);
  if (encoded === undefined) throw new Error('INVALID_BINDING');
  return encoded;
};
const need = (ok, code) => { if (!ok) throw new Error('QUALIFICATION_HOST_BRIDGE_' + code); };
const clone = value => JSON.parse(stable(value));
const SHA = /^[0-9a-f]{64}$/;

// The reader returns a qualification-shaped observation; the reused child
// channel only accepts its own decision-and-profile observation shape. Map
// explicitly and refuse anything that is not an observation without authority.
function channelObservation(observation) {
  need(observation && typeof observation === 'object' && !Array.isArray(observation),
    'OBSERVATION_SHAPE');
  need(observation.kind === 'CURRENT_OWNER_BINDING_AND_ARTIFACTS_OBSERVATION'
    && observation.authority_effect === 'NONE'
    && observation.permission_issued === false
    && observation.attempt_consumed === false, 'OBSERVATION_NOT_ADMISSION');
  const mapped = {kind: 'CURRENT_OWNER_DECISION_AND_PROFILE_BINDING_OBSERVATION',
    approval_record_id: observation.binding_record_id,
    approval_version: observation.binding_version,
    approval_receipt_id: observation.binding_receipt_id,
    approval_content_hash: observation.binding_content_hash,
    task_id: observation.task_id, task_version: observation.task_version,
    claim_id: observation.claim_id, claim_fence: observation.claim_fence,
    request_sha256: observation.request_sha256, profile_sha256: observation.profile_sha256,
    authority_effect: 'NONE', permission_issued: false, attempt_consumed: false};
  // Both sides sorted: the constant lists the set, JS sort is lexicographic.
  need(Object.keys(mapped).sort().join(',') === [...OBSERVATION_FIELDS].sort().join(','),
    'OBSERVATION_FIELDS');
  return mapped;
}

function makeQualificationHostBridge({reader, bound, childIdentity}) {
  need(typeof reader?.read === 'function' && bound && typeof bound === 'object'
    && typeof childIdentity === 'object' && childIdentity !== null, 'CAPTURED_INPUTS_REQUIRED');
  const readerIdentity = bound.identity;
  need(readerIdentity && typeof readerIdentity === 'object'
    && childIdentity.approval_record_id === readerIdentity.binding_record_id
    && childIdentity.approval_version === readerIdentity.binding_version
    && childIdentity.approval_receipt_id === readerIdentity.binding_receipt_id
    && childIdentity.task_id === readerIdentity.task_id
    && childIdentity.profile_id === readerIdentity.profile_id
    && childIdentity.profile_sha256 === readerIdentity.profile_sha256
    && childIdentity.request_sha256 === readerIdentity.request_sha256
    && SHA.test(childIdentity.profile_sha256) && SHA.test(childIdentity.request_sha256)
    && SHA.test(bound.execution_plan_sha256), 'IDENTITY_BINDING_MISMATCH');
  const childBinding = {identity: clone(childIdentity),
    execution_plan_sha256: bound.execution_plan_sha256};
  const childSeal = stable(childBinding);
  const readerBound = clone(bound);
  const read = reader.read.bind(reader);
  let sequence = 0, busy = false, sealed = false;
  async function handle(request) {
    need(!busy && !sealed, 'SEALED_OR_CONCURRENT');
    busy = true;
    try {
      need(request && Object.keys(request).sort().join(',') === 'binding,id,phase,schema,sequence',
        'FRAME_FIELDS');
      need(request.schema === SCHEMA && typeof request.id === 'string'
        && /^[0-9a-f]{32}$/.test(request.id)
        && request.sequence === sequence + 1 && request.sequence <= 4096
        && PHASES.has(request.phase), 'FRAME_IDENTITY_OR_REPLAY');
      need(stable(request.binding) === childSeal, 'CAPTURED_BINDING_DRIFT');
      sequence = request.sequence;
      const base = {schema: request.schema, id: request.id, sequence, phase: request.phase};
      try {
        // The real reader revalidates its own exact pins. Child-supplied content
        // never changes the captured bindings passed to that reader.
        const mapped = channelObservation(await read(request.phase, readerBound));
        need(stable(childBinding) === childSeal, 'CAPTURED_BINDING_MUTATED');
        return {...base, admitted: true, observation: mapped};
      } catch {
        sealed = true;
        // Do not relay raw tool errors, private records, tokens or credentials.
        return {...base, admitted: false, observation: null};
      }
    } catch (error) {
      sealed = true;
      throw error;
    } finally { busy = false; }
  }
  return Object.freeze({handle});
}

function makeWhimwrenQualificationHostBridge({tools, ownerCapture, issued, sessionRef, bound,
  childIdentity, readPrerequisiteRefs = []}) {
  // Production composition uses the real protected-tool reader, not a child-
  // supplied callback or a serialized observation. Issuance stays external.
  const {makeQualificationCurrentnessReader} = require('./qualification_whimwren_currentness.cjs');
  const reader = makeQualificationCurrentnessReader({tools, ownerCapture, issued, sessionRef,
    readPrerequisiteRefs});
  return makeQualificationHostBridge({reader, bound, childIdentity});
}

async function runFixedQualificationChild({tools, ownerCapture, issued, sessionRef, bound,
  childIdentity, readPrerequisiteRefs = [], bootstrap, python, sourceDirectory, sourceFiles,
  workingDirectory}) {
  // Candidate fixed Host controller for the qualification binding. Installation/
  // qualification, fresh exact experiment admission and the Owner host
  // verification remain separate. One launch only; no retry path exists.
  need(issued?.max_attempts === 1, 'QUALIFICATION_SINGLE_ATTEMPT_REQUIRED');
  const bridge = makeWhimwrenQualificationHostBridge({tools, ownerCapture, issued, sessionRef,
    bound, childIdentity, readPrerequisiteRefs});
  const {createHash} = require('node:crypto');
  const fs = require('node:fs/promises');
  const path = require('node:path');
  const {spawn} = require('node:child_process');
  need(bootstrap?.plan?.development_budget_class === FOUR_B_BUDGET_CLASS,
    'QUALIFICATION_BUDGET_CLASS');
  const policy = {model: 480, control: 585};
  need(bootstrap?.schema === BOOTSTRAP_SCHEMA
    && typeof bootstrap.remaining_seconds === 'number'
    && Number.isFinite(bootstrap.remaining_seconds)
    && bootstrap.remaining_seconds > 0 && bootstrap.remaining_seconds <= policy.control,
  'BOOTSTRAP');
  const frozen = JSON.parse(stable(bootstrap));
  need(Object.keys(frozen).sort().join(',') ===
    'identity,live_pins,output_directory,output_name,plan,remaining_seconds,schema',
  'BOOTSTRAP_FIELDS');
  need(typeof frozen.plan?.budget?.wall_seconds === 'number'
    && Number.isFinite(frozen.plan.budget.wall_seconds)
    && frozen.plan.budget.wall_seconds > 0 && frozen.plan.budget.wall_seconds <= policy.model,
  'PLAN_WALL');
  const controlWall = frozen.plan.budget.control_wall_seconds ?? frozen.plan.budget.wall_seconds;
  need(typeof controlWall === 'number' && Number.isFinite(controlWall) && controlWall > 0
    && controlWall <= policy.control, 'PLAN_CONTROL_WALL');
  need(frozen.remaining_seconds <= controlWall, 'BOOTSTRAP_CONTROL_BUDGET');
  const start = performance.now();
  const deadline = start + Math.min(frozen.remaining_seconds, controlWall) * 1000;
  // Reserve five seconds inside the declared total for parent close/reaping.
  const executionEnd = deadline - 5000;
  const active = () => need(performance.now() < executionEnd, 'DEADLINE');
  const within = async (promise, end = executionEnd) => {
    let timer;
    try {
      return await Promise.race([promise, new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('FIXED_HOST_DEADLINE')),
          Math.max(1, end - performance.now()));
      })]);
    } finally { clearTimeout(timer); }
  };
  need(stable(frozen.identity) === stable(childIdentity), 'BOOTSTRAP_IDENTITY');
  need(createHash('sha256').update(stable(frozen.plan)).digest('hex') === bound.execution_plan_sha256,
    'BOOTSTRAP_PLAN');
  need(frozen.live_pins?.claim_id === issued.claim_id
    && frozen.live_pins.claim_fence === issued.claim_fence
    && frozen.live_pins.task_version === issued.task_version, 'BOOTSTRAP_LIVE_PINS');
  need(process.platform === 'win32' && path.isAbsolute(sourceDirectory)
    && path.isAbsolute(workingDirectory)
    && typeof python?.path === 'string' && path.isAbsolute(python.path)
    && /^[0-9a-f]{64}$/.test(python.sha256) && Array.isArray(sourceFiles)
    && sourceFiles.length > 0, 'FIXED_HOST_SOURCE_PINS');
  const names = ['development_completion_entry.py', 'development_attempt_ledger.py',
    'development_currentness_channel.py', 'development_windows_namespace.py',
    'observed_completion_execution.py', 'local_completion_execution.py'];
  need(sourceFiles.length === names.length
    && new Set(sourceFiles.map(row => row.path)).size === names.length
    && names.every(name => sourceFiles.some(row => row.path === path.join(sourceDirectory, name))),
  'COMPLETE_FIXED_SOURCE_CLOSURE');
  const environment = {};
  for (const name of ['SystemRoot', 'WINDIR', 'TEMP', 'TMP']) {
    const key = Object.keys(process.env).find(key => key.toLowerCase() === name.toLowerCase());
    if (key) environment[name] = process.env[key];
  }
  need(typeof environment.SystemRoot === 'string' && path.isAbsolute(environment.SystemRoot),
    'SYSTEM_ROOT');
  environment.PATH = path.join(environment.SystemRoot, 'System32');
  const startup = STARTUP_SCHEMAS.map(schema => JSON.parse(stable({schema, python, sourceDirectory,
    sourceFiles, workingDirectory, environment})))
    .find(row => createHash('sha256').update(stable(row)).digest('hex') === issued.startup_sha256);
  need(startup !== undefined, 'CAPTURED_STARTUP_PINS');
  // Verify the exact interpreter and imported local Source closure, never model
  // weights or runtime. These pins must be captured from the accepted request.
  const rows = [startup.python, ...startup.sourceFiles];
  for (const row of rows) {
    active();
    need(typeof row.path === 'string' && path.isAbsolute(row.path)
      && Number.isSafeInteger(row.bytes) && row.bytes > 0 && row.bytes <= 33554432
      && typeof row.sha256 === 'string' && /^[0-9a-f]{64}$/.test(row.sha256), 'SOURCE_ROW');
    const st = await within(fs.lstat(row.path));
    need(st.isFile() && !st.isSymbolicLink() && st.size === row.bytes, 'SOURCE_FILE_IDENTITY');
    const bytes = await within(fs.readFile(row.path));
    need(bytes.length === row.bytes && createHash('sha256').update(bytes).digest('hex') === row.sha256,
      'SOURCE_DIGEST');
  }
  // The child has no CLI switches, shell, credentials, tool names or override
  // code. Only the exact imported function owns model execution boundaries.
  // -B alone still reads old pyc. Load each local dependency from its pinned
  // source bytes, recheck inside the child, and never add this directory to
  // sys.path. -S also disables global site/.pth startup hooks.
  const code = `import sys,json,hashlib,importlib.abc,importlib.util
rows={r['path'].replace('\\\\','/').rsplit('/',1)[-1][:-3]:r for r in json.loads(sys.argv[1])}
class FixedSource(importlib.abc.MetaPathFinder,importlib.abc.Loader):
 def find_spec(self,name,path=None,target=None):
  if name in rows:return importlib.util.spec_from_loader(name,self,origin=rows[name]['path'])
 def create_module(self,spec):return None
 def exec_module(self,module):
  row=rows[module.__name__]
  with open(row['path'],'rb') as stream:raw=stream.read(row['bytes']+1)
  if len(raw)!=row['bytes'] or hashlib.sha256(raw).hexdigest()!=row['sha256']:raise ValueError('FIXED_HOST_CHILD_SOURCE_DRIFT')
  module.__file__=row['path']
  exec(compile(raw,row['path'],'exec'),module.__dict__)
sys.meta_path.insert(0,FixedSource())
from development_completion_entry import run_captured_stdio_bootstrap
run_captured_stdio_bootstrap(sys.stdin.buffer,sys.stdout.buffer)`;
  active();
  const child = spawn(startup.python.path, ['-I', '-S', '-B', '-u', '-c', code,
    JSON.stringify(startup.sourceFiles)],
    {cwd: startup.workingDirectory, env: startup.environment, shell: false, windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe']});
  let buffer = Buffer.alloc(0), total = 0, stderrBytes = 0, terminal, failure, closed = false,
    ready = false, admissionRefused = false, sequence = 0;
  let chain = Promise.resolve();
  const end = new Promise(resolve => {
    child.on('error', error => { failure ||= error; });
    child.on('close', code => { closed = true; resolve(code); });
  });
  const stop = () => { if (!closed) child.kill(); };
  const fail = error => { failure ||= error; stop(); };
  const timer = setTimeout(() => fail(new Error('FIXED_HOST_DEADLINE')),
    Math.max(1, executionEnd - performance.now()));
  const write = async value => {
    active();
    need(!failure && !closed, 'CLOSED_CHANNEL');
    const raw = JSON.stringify(value) + '\n';
    need(Buffer.byteLength(raw) <= MAX_FRAME_BYTES, 'WRITE_FRAME_LIMIT');
    await within(new Promise((resolve, reject) =>
      child.stdin.write(raw, error => error ? reject(error) : resolve())));
    active();
  };
  for (const stream of [child.stdin, child.stdout, child.stderr]) stream.on('error', fail);
  child.stderr.on('data', bytes => {
    stderrBytes += bytes.length;
    if (stderrBytes > 65536) fail(new Error('FIXED_HOST_STDERR_LIMIT'));
  });
  child.stdout.on('data', bytes => {
    if (failure) return;
    total += bytes.length;
    if (total > 2097152) { fail(new Error('FIXED_HOST_CONTROL_STREAM_LIMIT')); return; }
    buffer = Buffer.concat([buffer, bytes]);
    if (buffer.length > 1048576 && buffer.indexOf(10) < 0) {
      fail(new Error('FIXED_HOST_FRAME_LIMIT'));
      return;
    }
    while (buffer.indexOf(10) >= 0) {
      const index = buffer.indexOf(10), line = buffer.subarray(0, index);
      buffer = buffer.subarray(index + 1);
      chain = chain.then(async () => {
        active();
        need(!failure && !terminal, 'LATE_OR_EXTRA_FRAME');
        need(line.length <= 1048576, 'FRAME_LIMIT');
        const text = new TextDecoder('utf-8', {fatal: true}).decode(line);
        const frame = JSON.parse(text);
        // The fixed child emits canonical JSON. Reject duplicates, whitespace
        // tricks, non-finite values and any parser-normalized different frame.
        need(stable(frame) === text, 'NONCANONICAL_FRAME');
        if (frame.schema === BOOTSTRAP_SCHEMA && frame.kind === 'host_ready') {
          need(!ready && Object.keys(frame).sort().join(',') === 'job_bounded,kind,schema'
            && frame.job_bounded === true, 'JOB_READINESS');
          ready = true;
          await write({...frozen, remaining_seconds: (executionEnd - performance.now()) / 1000});
          return;
        }
        need(ready, 'BOOTSTRAP_NOT_READY');
        if (frame.schema === BOOTSTRAP_SCHEMA && frame.kind === 'terminal_result') {
          need(line.length <= 1048576
            && Object.keys(frame).sort().join(',') === 'kind,result,schema', 'TERMINAL_FRAME');
          need(frame.result && frame.result.owned_cleanup_verified === true
            && frame.result.authority_effect === 'NONE'
            && frame.result.budget_reservation?.status === 'SPENT_BEFORE_MODEL_LOAD',
          'TERMINAL_CLEANUP_OR_SPEND');
          need(!admissionRefused || FAILURE_OUTCOMES.has(frame.result.outcome),
            'TERMINAL_AFTER_REFUSAL_MUST_FAIL');
          terminal = frame;
          return;
        }
        // A refusal seals admission immediately. Only the existing child's
        // bounded cleanup and failure terminal may continue; another effect
        // boundary must never dispatch a protected read or receive admission.
        need(!admissionRefused, 'CURRENTNESS_AFTER_REFUSAL');
        need(line.length <= MAX_FRAME_BYTES, 'CURRENTNESS_FRAME_LIMIT');
        sequence++;
        need(frame.sequence === sequence, 'CURRENTNESS_SEQUENCE');
        const reply = await within(bridge.handle(frame));
        active();
        need(!failure && !closed, 'LATE_CURRENTNESS_REPLY');
        if (reply.admitted !== true) admissionRefused = true;
        await write(reply);
        // Preserve the original deadline. The negative reply lets Python stop
        // and reap its owned process before emitting its typed failed result.
      }).catch(fail);
    }
  });
  try {
    need(Buffer.byteLength(JSON.stringify(frozen) + '\n') <= MAX_FRAME_BYTES,
      'BOOTSTRAP_FRAME_LIMIT');
    const exit = await within(end);
    await within(chain);
    if (failure) throw failure;
    need(exit === 0 && terminal && buffer.length === 0, 'CHILD_EOF_OR_FAILURE');
    return terminal.result;
  } finally {
    clearTimeout(timer);
    stop();
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
    // On kill, OS closes the child's non-inherited kill-on-close Job handle.
    // A process that never reached readiness could not receive model bindings.
    try { await within(end, deadline); need(closed, 'PARENT_NOT_CLOSED'); }
    catch { throw new Error('FIXED_HOST_PARENT_CLEANUP_UNVERIFIED'); }
  }
}

module.exports = Object.freeze({makeQualificationHostBridge, makeWhimwrenQualificationHostBridge,
  runFixedQualificationChild, SCHEMA, BOOTSTRAP_SCHEMA, MAX_FRAME_BYTES});