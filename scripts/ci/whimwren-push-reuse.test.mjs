import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { deflateRawSync } from 'node:zlib';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { prepare, identity, freshPortMap } from './whimwren-g4-fresh-start.mjs';
const { evaluatePush, validateEvidence, testedTreeReport, isolatedConfig, readReportZip, TARGETS, REPORT_NAME } = await import(process.env.WHIMWREN_PUSH_REUSE_TEST_MODULE_PATH ?
  pathToFileURL(process.env.WHIMWREN_PUSH_REUSE_TEST_MODULE_PATH).href : new URL('./whimwren-push-reuse.mjs', import.meta.url));
// Test hook: WHIMWREN_G4_TEST_REPO_ROOT, else its name from before the rename.
const testRepoRoot = process.env.WHIMWREN_G4_TEST_REPO_ROOT;
const fixtureFile = relative => testRepoRoot ? path.join(testRepoRoot, relative) : new URL('../../' + relative, import.meta.url);

const M = 'a'.repeat(40), H = 'b'.repeat(40), T = 'c'.repeat(40), C = 'd'.repeat(40);
const file = 'whimwren-g4-database.yml';
const env = { GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main', GITHUB_SHA: M,
  GITHUB_ACTOR: 'owner', GITHUB_REPOSITORY_OWNER: 'owner', GITHUB_REPOSITORY: 'owner/repo',
  GITHUB_TOKEN: 'test-only-placeholder', REUSE_WORKFLOW: file };
const G4_CONFIG = 'project_id = "whimwren-cloud"\n[api]\nport = 54321\n[db]\nport = 54322\nshadow_port = 54320\nmajor_version = 17\n[studio]\nport = 54323\n[local_smtp]\nport = 54324\n[analytics]\nport = 54327\n[db.pooler]\nport = 54329\n[edge_runtime]\ninspector_port = 8083\n[db.seed]\nenabled = false\n';
function proof() {
  return { repository: 'owner/repo', owner: 'owner', sha: M, workflow: file,
    merge: { sha: M, parents: [{ sha: C }, { sha: H }], commit: { tree: { sha: T } } },
    pr: { state: 'closed', merged: true, merged_at: '2026-10-10T00:00:00Z', merge_commit_sha: M,
      number: 12, user: { login: 'owner' }, merged_by: { login: 'owner' },
      base: { ref: 'main', repo: { full_name: 'owner/repo' } }, head: { sha: H, repo: { full_name: 'owner/repo' } } },
    sourceCommit: { sha: H, commit: { tree: { sha: T } } },
    run: { id: 100, run_attempt: 2, run_number: 3, event: 'pull_request', status: 'completed', conclusion: 'success',
      path: `.github/workflows/${file}`, head_sha: H, repository: { full_name: 'owner/repo' },
      head_repository: { full_name: 'owner/repo' }, actor: { login: 'owner' }, pull_requests: [{ number: 12 }] },
    jobs: { total_count: 1, jobs: [{ run_id: 100, name: TARGETS[file].job, status: 'completed', conclusion: 'success',
      steps: [...TARGETS[file].steps, 'Checkout', 'Set up Node', 'Install', 'Stop runtime', 'Record the actual PR test tree',
        'Upload the actual PR test tree'].map((name) => ({ name, conclusion: 'success' })) }] },
    report: { schema: 'whimwren.tested-tree/1', repository: 'owner/repo', workflow: file, run_id: 100, run_attempt: 2,
      pr_number: 12, pr_head_sha: H, checkout_sha: C, github_sha: C, tree: T,
      isolation: { profile: 'fixed-seven-ports/2', run_id: 100, run_attempt: 2,
        source_config_digest: 'sha256:' + '1'.repeat(64), tested_config_digest: 'sha256:' + '2'.repeat(64) } } };
}

// A complete platform-bound archive; central sizes are used for descriptor ZIPs too.
function zip(value, name = REPORT_NAME, method = 0) {
  const raw = Buffer.from(JSON.stringify(value));
  const payload = method === 0 ? raw : deflateRawSync(raw);
  const filename = Buffer.from(name);
  const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50); local.writeUInt16LE(method, 8);
  local.writeUInt32LE(payload.length, 18); local.writeUInt32LE(raw.length, 22); local.writeUInt16LE(filename.length, 26);
  const dir = Buffer.alloc(46); dir.writeUInt32LE(0x02014b50); dir.writeUInt16LE(method, 10);
  dir.writeUInt32LE(payload.length, 20); dir.writeUInt32LE(raw.length, 24); dir.writeUInt16LE(filename.length, 28);
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10);
  end.writeUInt32LE(46 + filename.length, 12); end.writeUInt32LE(30 + filename.length + payload.length, 16);
  return Buffer.concat([local, filename, payload, dir, filename, end]);
}
function api(p = proof(), overrides = {}, name = file) {
  const bytes = zip(p.report);
  const values = [p.merge, [p.pr], p.pr, p.sourceCommit, { total_count: 1, workflow_runs: [p.run] }, p.jobs,
    { total_count: 1, artifacts: [{ id: 9, name: `whimwren-tested-tree-${name}-2`, expired: false,
      digest: 'sha256:' + createHash('sha256').update(bytes).digest('hex'), workflow_run: { id: 100, head_sha: H } }] }, bytes,
    { total_count: 1, workflow_runs: [p.run] }];
  let count = 0;
  const calls = [];
  const fetch = async (url) => {
    calls.push(url);
    const item = overrides[count] ?? values[count]; count++;
    if (item instanceof Error) throw item;
    return { ok: true, json: async () => item, body: (async function* () { yield item; })() };
  };
  return { fetch, calls };
}

test('reuse qualifies only earlier PR evidence and never claims main PASS', async () => {
  const fake = api(); const result = await evaluatePush(env, fake.fetch);
  assert.equal(result.run_heavy, false); assert.equal(result.current_sha_pass, false);
  assert.equal(result.qualification, 'PR_EVIDENCE_ONLY'); assert.equal(result.source_attempt, 2);
  assert.equal(fake.calls.length, 9);
  assert.match(fake.calls[5], /\/attempts\/2\/jobs/);
});

// 甲 (FABLE-main-push-same-tree-parallel-20261123 §3) reads an in-flight head run for the gate-decided ('ancestry')
// workflows only: a tree-report workflow whose head run is still going runs its heavy job, as before, after five reads.
test('a tree-report workflow whose head run is still in flight runs, as before; the in-flight reading is the gate\'s alone', async () => {
  const fake = api(proof(), { 4: { total_count: 1, workflow_runs: [{ ...proof().run, status: 'in_progress', conclusion: null }] } });
  assert.deepEqual(await evaluatePush(env, fake.fetch), { run_heavy: true, reason: 'pr_run_not_passed', current_sha_pass: false });
  assert.equal(fake.calls.length, 5);
});

test('the existing executor bot can reuse an Owner PR without widening runner trust', async () => {
  const p = proof(); p.pr.merged_by = { login: 'whimwren-admission[bot]', id: 337003645, type: 'Bot' };
  assert.equal((await evaluatePush({ ...env, GITHUB_ACTOR: 'whimwren-admission[bot]' }, api(p).fetch)).run_heavy, false);
  p.pr.merged_by.id = 1;
  assert.equal((await evaluatePush({ ...env, GITHUB_ACTOR: 'whimwren-admission[bot]' }, api(p).fetch)).run_heavy, true);
});

test('closed-PR empty platform association still requires the exact report PR', async () => {
  const p = proof(); p.run.pull_requests = [];
  assert.equal((await evaluatePush(env, api(p).fetch)).run_heavy, false);
  p.report.pr_number = 99;
  assert.equal((await evaluatePush(env, api(p).fetch)).run_heavy, true);
});

test('Information Flow keeps its run-only isolation qualification while G4 binds each attempt', () => {
  const p = proof();
  p.workflow = 'information-flow-e2e.yml';
  p.run.path = `.github/workflows/${p.workflow}`;
  p.jobs.jobs[0].name = TARGETS[p.workflow].job;
  p.jobs.jobs[0].steps = [...TARGETS[p.workflow].steps, 'Checkout', 'Set up Node', 'Install', 'Stop runtime']
    .map((name) => ({ name, conclusion: 'success' }));
  p.report.workflow = p.workflow;
  p.report.isolation.profile = 'fixed-seven-ports/1';
  delete p.report.isolation.run_attempt;
  assert.equal(validateEvidence(p).run_heavy, false);
  p.report.isolation.profile = 'fixed-seven-ports/2';
  assert.throws(() => validateEvidence(p));
});

test('PR, dispatch, untrusted, other branch and unknown target always execute with zero requests', async () => {
  for (const delta of [{ GITHUB_EVENT_NAME: 'pull_request' }, { GITHUB_EVENT_NAME: 'workflow_dispatch' },
    { GITHUB_ACTOR: 'someone' }, { GITHUB_REF: 'refs/heads/feature' }, { REUSE_WORKFLOW: 'public-mcp-behavior.yml' }]) {
    assert.equal((await evaluatePush({ ...env, ...delta }, () => { throw new Error('called'); })).run_heavy, true);
  }
});

// 双认: every table lookup goes through the registered name, so the renamed file walks the whole chain
// (gate, merged run, artifact, report) exactly as the old one does; the artifact and report keep the actual name.
test('双认: the main push of whimwren-g4-database.yml reuses tree-report evidence under the new file name', async () => {
  const name = 'whimwren-g4-database.yml';
  const p = proof(); p.workflow = name; p.run.path = `.github/workflows/${name}`; p.report.workflow = name;
  const fake = api(p, {}, name); const result = await evaluatePush({ ...env, REUSE_WORKFLOW: name }, fake.fetch);
  assert.equal(result.run_heavy, false); assert.equal(result.qualification, 'PR_EVIDENCE_ONLY');
  assert.equal(result.current_sha_pass, false); assert.equal(fake.calls.length, 9);
  assert.ok(fake.calls.some((url) => url.includes(`/actions/workflows/${name}/runs`)), fake.calls.join('\n'));
  // The artifact and report keep the actual name: a report still naming the old alias never validates under the new one.
  const stale = proof(); stale.workflow = name; stale.run.path = `.github/workflows/${name}`;
  stale.report.workflow = 'whimwren-g4-database.yml';
  assert.throws(() => validateEvidence(stale), /tested_tree_identity/);
});

test('wrong source, tree, workflow, attempt, PR or missing actual tests never reuse', () => {
  const mutations = [p => p.merge.parents.pop(), p => p.merge.commit.tree.sha = M,
    p => p.pr.head.repo.full_name = 'fork/repo', p => p.pr.merged_by.login = 'other',
    p => p.pr.base.ref = 'dev', p => p.pr.merge_commit_sha = H,
    p => p.run.head_sha = M, p => p.run.event = 'push', p => p.run.actor.login = 'other',
    p => p.run.conclusion = 'cancelled', p => p.run.status = 'in_progress',
    p => p.run.path = '.github/workflows/other.yml', p => p.run.pull_requests = [{ number: 99 }],
    p => p.report.run_attempt = 1, p => p.report.tree = H, p => p.report.checkout_sha = H,
    p => p.report.pr_head_sha = M, p => p.jobs.total_count = 100,
    p => p.report.isolation.profile = 'fixed-seven-ports/1', p => p.report.isolation.run_attempt = 1,
    p => p.jobs.jobs[0].steps[0].conclusion = 'skipped', p => p.jobs.jobs[0].steps[0].conclusion = 'failure',
    p => p.jobs.jobs[0].steps[0].name = 'Verify fresh migration initialization',
    p => p.jobs.jobs[0].conclusion = 'skipped', p => p.jobs.jobs[0].steps = []];
  for (const mutate of mutations) { const p = proof(); mutate(p); assert.throws(() => validateEvidence(p)); }
});

test('archive parser rejects multiple entries, wrong names, truncated and inflated archives', () => {
  assert.deepEqual(readReportZip(zip(proof().report)), proof().report);
  assert.deepEqual(readReportZip(zip(proof().report, REPORT_NAME, 8)), proof().report);
  assert.throws(() => readReportZip(zip({}, '../bad.json')));
  assert.throws(() => readReportZip(Buffer.alloc(10)));
  const two = zip({}); two.writeUInt16LE(2, two.length - 12); assert.throws(() => readReportZip(two));
  assert.throws(() => readReportZip(zip({ value: 'a'.repeat(70000) }, REPORT_NAME, 8)));
  // 改名过渡：改名前的 PR 运行，工件里的文件名是 whimwren-tested-tree.json，照样认；新名在前。别的名字、两处名字不一致都不认。
  assert.equal(REPORT_NAME, 'whimwren-tested-tree.json');
  assert.deepEqual(readReportZip(zip(proof().report, 'whimwren-tested-tree.json')), proof().report);
  assert.deepEqual(readReportZip(zip(proof().report, 'whimwren-tested-tree.json', 8)), proof().report);
  assert.throws(() => readReportZip(zip({}, 'tested-tree.json')));
  const mixed = zip(proof().report, 'whimwren-tested-tree.json');
  mixed.write('whimwren', 30); assert.throws(() => readReportZip(mixed));
});

// R3b (FABLE-tree-reuse-close-out 12.2 #1): the reads of the tested-tree proof are the step "report".
test('a failed read of the tested-tree proof names the step report and the HTTP status', async () => {
  for (const [index, status] of [[6, 503], [7, 404]]) {
    const fake = api();
    let count = 0;
    const result = await evaluatePush(env, async (url) => (count++ === index ? { ok: false, status } : fake.fetch(url)));
    assert.deepEqual(result, { run_heavy: true, reason: `github_request_failed@report:${status}`, current_sha_pass: false });
  }
});
test('API failure, pagination, stale retry and archive digest mismatch fall back to actual work', async () => {
  for (const override of [{ 0: new Error('offline') }, { 1: Array(100).fill(proof().pr) },
    { 4: { total_count: 100, workflow_runs: [] } },
    { 4: { total_count: 2, workflow_runs: [proof().run, { ...proof().run, id: 200, run_number: 4, conclusion: 'failure' }] } },
    { 7: zip({}) },
    { 8: { total_count: 1, workflow_runs: [{ ...proof().run, run_attempt: 3, status: 'in_progress', conclusion: null }] } },
    { 8: { total_count: 2, workflow_runs: [proof().run, { ...proof().run, id: 200, run_number: 4, conclusion: 'failure' }] } }]) {
    assert.equal((await evaluatePush(env, api(proof(), override).fetch)).run_heavy, true);
  }
});

test('only the exact registered listener and run-specific project changes qualify, never arbitrary dirty configuration', () => {
  const source = G4_CONFIG;
  const expected = 'project_id = "whimwren-g4-100-2"\n[api]\nport = 17617\n[db]\nport = 17618\nshadow_port = 17616\nmajor_version = 17\n[studio]\nport = 17619\n[local_smtp]\nport = 17620\n[analytics]\nport = 17623\n[db.pooler]\nport = 17625\n[edge_runtime]\ninspector_port = 17626\n[db.seed]\nenabled = false\n';
  assert.equal(isolatedConfig(source, file, 100, 2), expected);
  const event = { pull_request: { number: 12, user: { login: 'owner' }, head: { sha: H, repo: { full_name: 'owner/repo' } } } };
  const prEnv = { ...env, GITHUB_EVENT_NAME: 'pull_request', GITHUB_SHA: C, GITHUB_RUN_ID: '100', GITHUB_RUN_ATTEMPT: '2' };
  const git = (verb, ref) => verb === 'status' ? 'M apps/clued-cloud/supabase/config.toml' :
    verb === 'show' ? source : ref === 'HEAD' ? C : T;
  const marker = { schema: 'whimwren.g4.fresh-start/2', ...identity(prEnv), prepared: true, port_base: 17616,
    daemon_id: 'fixture-daemon-identity', ports: freshPortMap(source, 17616),
    port_policy: { ephemeral: [32768, 60999], reserved: [] }, migrations: [],
    source_config_sha256: createHash('sha256').update(source).digest('hex'),
    config_sha256: createHash('sha256').update(expected).digest('hex') };
  const result = testedTreeReport(prEnv, event, git, () => expected, () => marker);
  assert.equal(result.isolation.profile, 'selected-seven-ports/3');
  assert.equal(result.isolation.run_attempt, 2);
  assert.throws(() => testedTreeReport(prEnv, event, git, () => expected.replace('major_version = 17', 'major_version = 18'), () => marker));
  assert.throws(() => testedTreeReport(prEnv, event, git, () => expected.replace('17617', '17618'), () => marker));
  assert.throws(() => testedTreeReport(prEnv, event, (verb, ref) => verb === 'status' ? '' : git(verb, ref), () => expected, () => marker));
  assert.throws(() => isolatedConfig(source.replace('port = 54329\n', ''), file, 100, 2));
  assert.throws(() => isolatedConfig(source, file, 100));
  const ifConfig = isolatedConfig(source, 'information-flow-e2e.yml', 100);
  assert.match(ifConfig, /project_id = "whimwren-ife2e-100"/);
  assert.match(ifConfig, /port = 46001/);
});

test('workflow integration leaves the registered admission gate unchanged and records proof after tests', () => {
  for (const file of Object.keys(TARGETS).filter((name) => TARGETS[name].proof === 'tree-report')) {
    const text = fs.readFileSync(fixtureFile(`.github/workflows/${file}`), 'utf8');
    assert.match(text, /needs: \[admission-gate, push-reuse\]/);
    assert.match(text, /needs\.admission-gate\.outputs\.admitted == 'true' &&\s+\(!cancelled\(\) && needs\.admission-gate\.result == 'success'/);
    assert.match(text, /github\.event_name != 'push' \|\| needs\.push-reuse\.result != 'success' \|\|\s+needs\.push-reuse\.outputs\.run_heavy != 'false'/);
    assert.match(text, /if: needs\.admission-gate\.outputs\.admitted == 'true' && \(github\.event_name == 'push'\)/);
    const jobs = [...text.slice(text.indexOf('\njobs:\n')).matchAll(/^  [\w-]+:[ \t]*$/gm)];
    const start = text.indexOf('\njobs:\n');
    const trusted = text.slice(start + jobs[2].index, start + jobs[3].index);
    for (const required of TARGETS[file].steps) {
      assert.ok(trusted.includes(required), `${file}: actual required step ${required} exists`);
      assert.ok(trusted.lastIndexOf(required) < trusted.indexOf('Record the actual PR test tree'));
    }
    assert.match(text, /scripts\/ci\/whimwren-g4-fresh-start\.mjs/);
    assert.ok(text.indexOf('Record the actual PR test tree') > text.indexOf('Check out repository'));
    assert.match(text, /retention-days: 7/);
    assert.match(text, /if: success\(\) && github\.event_name == 'pull_request'/);
    assert.match(text, /node-version: 22\.23\.3/);
  }
});

test('PORT6: the actual prepared alternate block produces a marker-bound tree report', async () => {
  const source = G4_CONFIG;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whimwren-g4-reuse-test-'));
  const app = path.join(root, 'apps/clued-cloud/supabase');
  fs.mkdirSync(path.join(app, 'migrations'), { recursive: true });
  fs.writeFileSync(path.join(app, 'config.toml'), source);
  fs.writeFileSync(path.join(app, 'migrations/202608230001_first.sql'), 'select 1;\n');
  const prEnv = { ...env, GITHUB_EVENT_NAME: 'pull_request', GITHUB_SHA: C, GITHUB_RUN_ID: '100', GITHUB_RUN_ATTEMPT: '2',
    RUNNER_TEMP: root, GITHUB_ENV: path.join(root, 'github-env'), WHIMWREN_G4_FRESH_PROJECT: 'whimwren-g4-100-2' };
  const event = { pull_request: { number: 12, user: { login: 'owner' }, head: { sha: H, repo: { full_name: 'owner/repo' } } } };
  const readConfig = () => fs.readFileSync(path.join(app, 'config.toml'), 'utf8');
  const git = (verb, ref) => verb === 'show' ? source : verb === 'status' ?
    (readConfig() === source ? '' : 'M apps/clued-cloud/supabase/config.toml') : ref === 'HEAD' ? C : ref === 'HEAD^{tree}' ? T : root;
  let probes = 0;
  try {
    await prepare(prEnv, { git, platform: 'linux', portProbe: async () => ++probes > 1,
      startLock: () => {}, portPolicy: () => ({ ephemeral: [32768, 60999], reserved: [] }),
      docker: (...args) => args[0] === 'context' ? JSON.stringify('unix:///var/run/docker.sock')
        : args[0] === 'info' ? JSON.stringify('fixture-daemon-identity') : '' });
    const report = testedTreeReport(prEnv, event, git, readConfig); // Default actual marker read.
    assert.equal(report.isolation.profile, 'selected-seven-ports/3');
    assert.equal(report.isolation.port_base, 17632);
    assert.match(report.isolation.fresh_marker_digest, /^sha256:[a-f0-9]{64}$/);
    assert.equal(readConfig(), isolatedConfig(source, file, 100, 2, report.isolation.port_base));
    const p = proof(); p.report = report; assert.equal(validateEvidence(p).run_heavy, false);
    fs.appendFileSync(path.join(app, 'config.toml'), '# arbitrary tracked edit\n');
    assert.throws(() => testedTreeReport(prEnv, event, git, readConfig), /fresh_configuration_changed/);
    fs.writeFileSync(path.join(app, 'config.toml'), isolatedConfig(source, file, 100, 2, 17632));
    const markerFile = path.join(root, 'whimwren-g4-fresh-100-2.json');
    const marker = JSON.parse(fs.readFileSync(markerFile, 'utf8'));
    for (const mutate of [m => m.port_base = 17616, m => m.config_sha256 = '0'.repeat(64), m => m.source_config_sha256 = '0'.repeat(64),
      m => m.run_attempt = 1, m => m.prepared = false]) {
      const altered = structuredClone(marker); mutate(altered); fs.writeFileSync(markerFile, JSON.stringify(altered));
      assert.throws(() => testedTreeReport(prEnv, event, git, readConfig));
    }
  } finally { fs.rmSync(root, { recursive: true }); }
});

test('PORT7: selected-block evidence remains bounded and malformed or stale proof still requires real work', async () => {
  const p = proof();
  Object.assign(p.report.isolation, { profile: 'selected-seven-ports/3', port_base: 17632, fresh_marker_digest: 'sha256:' + '3'.repeat(64) });
  assert.equal(validateEvidence(p).run_heavy, false);
  assert.equal((await evaluatePush(env, api(p).fetch)).run_heavy, false);
  for (const mutate of [x => x.port_base = '17632', x => x.port_base = 17625, x => x.port_base = 45000, x => x.port_base = 46020,
    x => delete x.port_base, x => x.fresh_marker_digest = 'invalid', x => x.run_attempt = 1,
    x => x.source_config_digest = 'invalid', x => x.tested_config_digest = 'invalid']) {
    const q = structuredClone(p); mutate(q.report.isolation);
    assert.throws(() => validateEvidence(q));
    assert.equal((await evaluatePush(env, api(q).fetch)).run_heavy, true);
  }
  // Historical fixed-block evidence retains its original source/identity gates.
  assert.equal(validateEvidence(proof()).run_heavy, false);
});

// V15: the report is an auxiliary artifact. Any refusal or error in the CLI only skips it (exit 0, written=false).
function runReportCli(actor) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whimwren-report-cli-'));
  try {
    const eventPath = path.join(dir, 'event.json'), out = path.join(dir, 'output'), report = path.join(dir, 'report.json');
    fs.writeFileSync(eventPath, JSON.stringify({ pull_request: { number: 1663, user: { login: 'owner' },
      head: { sha: H, repo: { full_name: 'owner/repo' } } } }));
    fs.writeFileSync(out, '');
    const modulePath = process.env.WHIMWREN_PUSH_REUSE_TEST_MODULE_PATH || fileURLToPath(new URL('./whimwren-push-reuse.mjs', import.meta.url));
    const result = spawnSync(process.execPath, [modulePath, '--report'], { cwd: dir, encoding: 'utf8', env: { ...process.env,
      GITHUB_EVENT_NAME: 'pull_request', GITHUB_ACTOR: actor, GITHUB_REPOSITORY_OWNER: 'owner', GITHUB_REPOSITORY: 'owner/repo',
      REUSE_WORKFLOW: 'whimwren-g4-database.yml', GITHUB_SHA: C, GITHUB_RUN_ID: '48769464253', GITHUB_RUN_ATTEMPT: '1',
      GITHUB_EVENT_PATH: eventPath, REUSE_REPORT_PATH: report, GITHUB_OUTPUT: out } });
    return { status: result.status, text: result.stdout + result.stderr, written: fs.existsSync(report), output: fs.readFileSync(out, 'utf8') };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test('report CLI: the bot actor only skips the report instead of failing the job', () => {
  const r = runReportCli('whimwren-admission[bot]');
  assert.equal(r.status, 0, r.text);
  assert.equal(r.written, false);
  assert.match(r.output, /written=false/);
  assert.match(r.text, /report_context/);
});

test('report CLI: any other unexpected error is also only skipped', () => {
  const r = runReportCli('owner'); // cwd is not a git repository, so git rev-parse throws a plain Error
  assert.equal(r.status, 0, r.text);
  assert.equal(r.written, false);
  assert.match(r.output, /written=false/);
});

test('workflow wiring: the upload runs only when a report was written and never fails the job', () => {
  // Both workflows record the tested tree on PRs, and the bot can reach that step in either one.
  for (const name of ['whimwren-g4-database.yml', 'information-flow-e2e.yml']) {
    const text = fs.readFileSync(fixtureFile(`.github/workflows/${name}`), 'utf8');
    const record = text.slice(text.indexOf('- name: Record the actual PR test tree'), text.indexOf('- name: Upload the actual PR test tree'));
    const upload = text.slice(text.indexOf('- name: Upload the actual PR test tree')).split('\n\n')[0];
    assert.match(record, /id: tested-tree/, name);
    assert.match(upload, /if: success\(\) && github\.event_name == 'pull_request' && steps\.tested-tree\.outputs\.written == 'true'/, name);
    assert.match(upload, /continue-on-error: true/, name);
  }
});

test('B4 rename: a tested-tree report is read under the new schema name and the old one; any other is refused', async () => {
  for (const schema of ['whimwren.tested-tree/1', 'whimwren.tested-tree/1']) {
    const p = proof(); p.report.schema = schema;
    const result = await evaluatePush(env, api(p).fetch);
    assert.equal(result.run_heavy, false, schema); assert.equal(result.qualification, 'PR_EVIDENCE_ONLY', schema);
  }
  const p = proof(); p.report.schema = 'other.tested-tree/1';
  assert.equal((await evaluatePush(env, api(p).fetch)).run_heavy, true);
});
