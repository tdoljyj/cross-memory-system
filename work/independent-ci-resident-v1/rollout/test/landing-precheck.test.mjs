// Fable 11-21 T4: the push-landing precheck (rollout/landing-precheck.mjs) against a fixture GitHub, node and checkout. Read-only: the
// gh port only ever runs `gh api <route>` (a GET), and the one file written is the --before snapshot.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { clickPrecheck, FINAL_REQUIRED, ghPort, landingPrecheck, MAIN_RULESET_ID, SNAPSHOT_CONTRACT } from '../landing-precheck.mjs';

const REPO = 'o/r', APP = 5368905, GHA = 15368, FF = 27500001;
const sha = n => n.toString(16).padStart(40, '0');
const hash = b => createHash('sha256').update(b).digest('hex');
const NOW = Date.parse('2026-11-21T08:00:00Z'), iso = ms => new Date(ms).toISOString();
const RESIDENT = ['kooyumi-work-admission', 'gitleaks', 'trivy', 'contract-placement', 'kooyumi-admission-verified', 'kooyumi-merge-slot'];
const FOUR = ['ci-suites', 'clued-cloud-tests', 'migration-verify', 'ci-suites-windows'];
const CLOSURE = 'work/actions-hosted-migration/independent-ci-v1/src/resident-v2/source-closure.json';

function world() {
  const required = [...RESIDENT.map(context => ({ context, integration_id: APP })), ...FOUR.map(context => ({ context, integration_id: GHA }))];
  const main = { id: MAIN_RULESET_ID, name: 'main write policy', target: 'branch', enforcement: 'active',
    conditions: { ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] } }, bypass_actors: [], current_user_can_bypass: 'never',
    rules: [{ type: 'deletion' }, { type: 'non_fast_forward' }, { type: 'pull_request', parameters: { allowed_merge_methods: ['merge'] } },
      { type: 'required_status_checks', parameters: { strict_required_status_checks_policy: true, required_status_checks: required } }] };
  const ff = { id: FF, name: 'main fast-forward only', target: 'branch', enforcement: 'active',
    conditions: { ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] } }, bypass_actors: [], rules: [{ type: 'deletion' }, { type: 'non_fast_forward' }] };
  const w = { rulesets: new Map([[MAIN_RULESET_ID, main], [FF, ff]]), runs: [], checks: new Map(), annotations: new Map(), mainSha: sha(0xabc),
    files: new Map(), checkoutFiles: new Map(), head: sha(0xabc), snapshot: null, calls: [], nextId: 1, fleetTrain: { enabled: 'on', landing: 'push' } };
  // three S on staging, newest first: S1 and S2 all four green (S2 pending at stage 8's moment, green after), S3 Windows refused by the hook
  const S = [sha(0x51), sha(0x52), sha(0x53)];
  S.forEach((s, i) => w.runs.push({ id: 900 - i, head_sha: s, created_at: iso(NOW - (i + 1) * 3_600_000) }));
  const add = (s, name, o = {}) => { const id = w.nextId++; (w.checks.get(s) ?? w.checks.set(s, []).get(s)).push({ id, name, head_sha: s, app: { id: GHA }, status: 'completed', conclusion: 'success',
    completed_at: iso(NOW - 2 * 3_600_000), ...o }); return id; };
  w.add = add; w.truncated = new Set();
  for (const n of FOUR) add(S[0], n);
  for (const n of FOUR) add(S[1], n, { status: 'in_progress', conclusion: null });
  for (const n of FOUR) add(S[1], n);
  for (const n of FOUR.filter(n => n !== 'ci-suites-windows')) add(S[2], n);
  const refused = add(S[2], 'ci-suites-windows', { conclusion: 'failure', output: { title: 'Job refused', summary: 'staging admission: member PR moved or closed' } });
  w.annotations.set(refused, [{ message: 'clued-runner-job-started: staging admission refused: main moved' }]);
  add(S[2], 'ci-suites-windows-skipped', { name: 'ci-suites-windows-skipped' });
  w.S = S;
  // this node and the checkout: one Source
  const pins = [['x/a.mjs', 'A'], ['x/b.mjs', 'B']];
  for (const [p, body] of pins) w.checkoutFiles.set(p, Buffer.from(body));
  w.checkoutFiles.set(CLOSURE, Buffer.from(JSON.stringify({ contract: 'clued.independent-ci.source-closure/2', paths: pins.map(p => p[0]) })));
  const sourceFiles = pins.map(([p, b]) => ({ path: p, sha256: hash(Buffer.from(b)) }));
  w.record = Buffer.from(JSON.stringify({ schema: 'x', sourceSha: w.head, roles: { scanner: { sourceFiles }, control: { sourceFiles } } }));
  w.source = hash(w.record);
  // the node's installed policy (Fable 11-21 open points §3): the train on, landing push (the stage file stage 10 reads comes from it)
  w.status = { node: { name: 'TURING', mode: 'ACTIVE' }, versions: { windows: { ciSourceManifestSha256: w.source } },
    train: { enabled: 'on', landing: 'push', nodes: { at: iso(NOW - 60_000), sourceManifestSha256: w.source, dropped: 0, nodes: [
      { node: 'TURING', sourceManifestSha256: w.source, state: 'online', lastHeartbeatAt: iso(NOW - 60_000) },
      { node: 'DESK', sourceManifestSha256: w.source, state: 'online', lastHeartbeatAt: iso(NOW - 120_000) }] },
    // stage 10's newest round (open points §5): its landing carries both bypass states, read without elevation
    last: { at: iso(NOW - 60_000), mode: 'on', wouldDo: 'NO_FRONT', decision: 'NO_FRONT', onDuty: true,
      landing: { route: 'github-merge', missing: ['train_landed_check_missing', 'main_app_cannot_bypass'], bypass: { main: 'never', independent: 'never' } } } } };
  return w;
}
// The fixture gh: the routes the precheck reads, by path; there is no write route at all.
function ports(w) {
  const route = r => r.replace(/[?&]per_page=100&page=\d+$/, '');
  const answer = r => {
    w.calls.push(r);
    let m;
    if (r === `repos/${REPO}/rules/branches/main`) return [...w.rulesets.values()].flatMap(rs => rs.enforcement === 'active' && rs.conditions.ref_name.include.includes('~DEFAULT_BRANCH')
      ? rs.rules.map(x => ({ ...x, ruleset_id: rs.id })) : []);
    if (r === `repos/${REPO}/rulesets?includes_parents=true`) return [...w.rulesets.values()].map(({ id, name, target, enforcement }) => ({ id, name, target, enforcement }));
    if ((m = /^repos\/o\/r\/rulesets\/(\d+)$/.exec(r))) return structuredClone(w.rulesets.get(Number(m[1])));
    if (r.startsWith(`repos/${REPO}/actions/runs?branch=clued-train%2Fstaging&event=push`)) return { workflow_runs: w.runs };
    if ((m = /^repos\/o\/r\/commits\/([0-9a-f]{40})\/check-runs\?filter=all$/.exec(r))) return { check_runs: w.checks.get(m[1]) ?? [] };
    if ((m = /^repos\/o\/r\/check-runs\/(\d+)\/annotations$/.exec(r))) return w.annotations.get(Number(m[1])) ?? [];
    if (r === `repos/${REPO}/branches/main`) return { commit: { sha: w.mainSha } };
    throw new Error(`unexpected route ${r}`);
  };
  const gh = { get: async r => answer(route(r)), paged: async (r, key, o = {}) => {
    const b = answer(route(r)), rows = key ? b[key] : b;
    if (!o.whole) return rows;
    const m = /commits\/([0-9a-f]{40})\/check-runs/.exec(r);
    return { rows, complete: !(m && w.truncated.has(m[1])) };
  } };
  // the receipts directory (C:\ProgramData\CluedIndependentCI\state\v2\receipts) is denied without elevation, as on desk-w-591
  const denied = f => { throw Object.assign(new Error(`EPERM: operation not permitted, ${f}`), { code: 'EPERM' }); };
  const files = { receipts: 'R:\\receipts', status: 'N:\\state\\status.json', sourceManifest: 'N:\\record\\source-manifest.json',
    read: async f => f === 'N:\\state\\status.json' ? Buffer.from(JSON.stringify(w.status)) : f === 'N:\\record\\source-manifest.json' ? w.record
      : f.startsWith('R:\\') ? denied(f) : (() => { throw new Error(`ENOENT ${f}`); })(),
    list: async d => denied(d),
    readSnapshot: async () => { if (!w.snapshot) throw new Error('ENOENT'); return structuredClone(w.snapshot); },
    writeSnapshot: async v => { w.snapshot = structuredClone(v); } };
  const checkout = { fleetTrain: async () => structuredClone(w.fleetTrain), head: async () => w.head, read: async p => { if (!w.checkoutFiles.has(p)) throw new Error(`ENOENT ${p}`); return w.checkoutFiles.get(p); } };
  return { gh, files, checkout };
}
const run = (w, mode, o = {}) => landingPrecheck({ mode, repo: REPO, clock: () => o.now ?? NOW, only: o.only ?? null, ...ports(w) });
const failedOf = (r, i) => r.items[i].failed ?? [];
// The Owner's one save (C): the App on main's bypass list (always), kooyumi-train-landed pinned to it.
const saveC = w => { const m = w.rulesets.get(MAIN_RULESET_ID); m.bypass_actors = [{ actor_id: APP, actor_type: 'Integration', bypass_mode: 'always' }];
  m.rules.find(r => r.type === 'required_status_checks').parameters.required_status_checks.push({ context: 'kooyumi-train-landed', integration_id: APP }); };

test('T4 --before: GO on today\'s fixture; P1 counts the Actions checks of the live rules on the newest S of staging; the snapshot is written', async () => {
  const w = world();
  const r = await run(w, 'before');
  assert.equal(r.verdict, 'GO', JSON.stringify(r));
  assert.deepEqual(Object.keys(r.items), ['P1', 'P2', 'P3', 'P4', 'P5']);
  assert.deepEqual(r.items.P1.names, [...FOUR].sort());
  assert.deepEqual(r.items.P1.fullyGreen, [w.S[0], w.S[1]], 'S2: pending at the moment stage 8 published, green after: counted');
  assert.equal(r.items.P1.successes['ci-suites-windows'], 2);
  assert.deepEqual(r.items.P3.bypass, { main: 'never', independent: 'never' }, 'P3 from status.json; the receipts directory is denied');
  assert.equal(r.items.P4.id, FF);
  assert.deepEqual([w.snapshot.contract, w.snapshot.readAt, w.snapshot.required.length], [SNAPSHOT_CONTRACT, iso(NOW), 10]);
  // read-only: only reads, and no rehearsal is asked about S's checks
  assert.ok(w.calls.every(c => !/\/(merges|git\/refs|pulls\/\d+\/merge)/.test(c)), JSON.stringify(w.calls));
});

test('T4 P1: a required check never seen on any S -> NO-GO naming it, every S listed; all on 2 S but never all on one -> NO-GO with the hook\'s refusal', async () => {
  let w = world();
  for (const [s, list] of w.checks) w.checks.set(s, list.filter(c => c.name !== 'migration-verify'));
  let r = await run(w, 'before');
  assert.equal(r.verdict, 'NO-GO');
  assert.deepEqual(r.items.P1.fewerThanTwo, ['migration-verify']);
  assert.equal(r.items.P1.perS.length, 3);
  assert.deepEqual(r.items.P1.perS.map(s => s.checks['migration-verify'].state), ['absent', 'absent', 'absent']);
  assert.equal(w.snapshot, null, 'no snapshot from a NO-GO');
  // b: every check green on 2 S, no S with all four
  w = world();
  w.checks.set(w.S[0], w.checks.get(w.S[0]).map(c => c.name === 'ci-suites' ? { ...c, conclusion: 'failure' } : c));
  w.checks.set(w.S[1], w.checks.get(w.S[1]).map(c => c.name === 'ci-suites-windows' ? { ...c, conclusion: 'cancelled' } : c));
  w.checks.get(w.S[2]).push({ id: 99, name: 'ci-suites-windows', head_sha: w.S[2], app: { id: GHA }, status: 'completed', conclusion: 'success' });
  w.checks.set(w.S[2], w.checks.get(w.S[2]).map(c => c.name === 'clued-cloud-tests' ? { ...c, conclusion: 'failure' } : c));
  r = await run(w, 'before');
  assert.equal(r.verdict, 'NO-GO', JSON.stringify(r.items.P1));
  assert.deepEqual(r.items.P1.fullyGreen, []);
  assert.equal(r.items.P1.fewerThanTwo, undefined, 'a holds');
  // the detail: the hook refusal of the S3 Windows job is not shown (S3 got a later success); a failure's annotations are
  const s1 = r.items.P1.perS.find(s => s.testSha === w.S[0]).checks['ci-suites'];
  assert.equal(s1.state, 'failure');
  assert.ok(Array.isArray(s1.annotations));
  // a check named *-skipped never counts, and another App's check of the same name never does
  w = world();
  for (const s of w.S) w.checks.set(s, w.checks.get(s).map(c => c.name === 'ci-suites' ? { ...c, app: { id: APP } } : c));
  r = await run(w, 'before', { only: ['P1'] });
  assert.deepEqual(r.items.P1.fewerThanTwo, ['ci-suites']);
  w = world();
  const s3 = w.checks.get(w.S[2]).find(c => c.name === 'ci-suites-windows');
  assert.deepEqual(w.annotations.get(s3.id), [{ message: 'clued-runner-job-started: staging admission refused: main moved' }]);
  w.checks.set(w.S[1], w.checks.get(w.S[1]).filter(c => c.name !== 'ci-suites-windows'));
  r = await run(w, 'before', { only: ['P1'] });
  assert.deepEqual(r.items.P1.fewerThanTwo, ['ci-suites-windows']);
  const refusal = r.items.P1.perS.find(s => s.testSha === w.S[2]).checks['ci-suites-windows'];
  assert.deepEqual([refusal.state, refusal.summary, refusal.annotations], ['failure', 'staging admission: member PR moved or closed',
    ['clued-runner-job-started: staging admission refused: main moved']]);
});

// Independent review A, B (Fable 11-21 open points §9): P1's list and condition b are push's own (train-landing.mjs#externalChecksDecision):
// every required check of the live rules not pinned to App 5368905 (pinned to another App: that App's runs only; not pinned: any App's),
// and an S is all green only when externalChecksDecision answers null for it (each check's newest run, by id, a completed success).
test('T4 P1 (review A): a check that succeeded and then failed on its newest run is not green on that S; the reverse is', async () => {
  let w = world();
  for (const s of [w.S[0], w.S[1]]) w.add(s, 'ci-suites', { conclusion: 'failure' });
  let r = await run(w, 'before', { only: ['P1'] });
  assert.equal(r.verdict, 'NO-GO', JSON.stringify(r.items.P1));
  assert.deepEqual(r.items.P1.fullyGreen, [], 'S1 and S2: ci-suites newest run failed');
  w = world();
  w.add(w.S[2], 'ci-suites-windows'); // S3: the refused Windows job ran again and succeeded
  r = await run(w, 'before', { only: ['P1'] });
  assert.deepEqual(r.items.P1.fullyGreen, w.S, 'S3 counts once its newest Windows run succeeded');
  // a check list GitHub did not give whole is never all green
  w = world(); w.truncated.add(w.S[0]);
  r = await run(w, 'before', { only: ['P1'] });
  assert.deepEqual(r.items.P1.fullyGreen, [w.S[1]]);
});

test('T4 P1 (review B): required checks pinned to another App or to none are on the list; never seen on S -> NO-GO naming both', async () => {
  const more = w => w.rulesets.get(MAIN_RULESET_ID).rules.find(r => r.type === 'required_status_checks').parameters.required_status_checks
    .push({ context: 'other-app-check', integration_id: 99999 }, { context: 'any-app-check' });
  let w = world(); more(w);
  let r = await run(w, 'before', { only: ['P1'] });
  assert.equal(r.verdict, 'NO-GO', JSON.stringify(r.items.P1));
  assert.deepEqual(r.items.P1.names, ['any-app-check', ...FOUR, 'other-app-check'].sort());
  assert.deepEqual(r.items.P1.fewerThanTwo, ['any-app-check', 'other-app-check']);
  // produced on S: the pinned one by its App only, the unpinned one by any App
  w = world(); more(w);
  for (const s of w.S) { w.add(s, 'other-app-check', { app: { id: 99999 } }); w.add(s, 'any-app-check', { app: { id: 4242 } }); }
  w.add(w.S[0], 'other-app-check', { app: { id: 77 } });
  r = await run(w, 'before', { only: ['P1'] });
  assert.equal(r.items.P1.pass, true, JSON.stringify(r.items.P1));
  w = world(); more(w);
  for (const s of w.S) { w.add(s, 'other-app-check', { app: { id: 77 } }); w.add(s, 'any-app-check', { app: { id: 4242 } }); }
  r = await run(w, 'before', { only: ['P1'] });
  assert.deepEqual(r.items.P1.fewerThanTwo, ['other-app-check'], 'another App\'s check of a pinned name never counts');
  // nothing required outside App 5368905: NO-GO (nothing proves S can be produced)
  w = world();
  const req = w.rulesets.get(MAIN_RULESET_ID).rules.find(x => x.type === 'required_status_checks').parameters;
  req.required_status_checks = req.required_status_checks.filter(c => c.integration_id === APP);
  r = await run(w, 'before', { only: ['P1'] });
  assert.deepEqual(failedOf(r, 'P1'), ['NO_EXTERNAL_REQUIRED_CHECKS']);
});

test('T4 P4: no independent ruleset, a second one, a bypass actor on it, other rules on it, not active, or a list the identity cannot read -> NO-GO', async () => {
  const cases = [
    ['no independent ruleset', w => w.rulesets.delete(FF), 'NO_INDEPENDENT_RULESET'],
    ['a bypass actor', w => { w.rulesets.get(FF).bypass_actors = [{ actor_id: 1, actor_type: 'RepositoryRole', bypass_mode: 'always' }]; }, 'BYPASS_ACTORS_NOT_EMPTY'],
    ['bypass list not shown (not an administrator)', w => { delete w.rulesets.get(FF).bypass_actors; }, 'BYPASS_ACTORS_UNREADABLE'],
    // task 04f9b91b: the guard ruleset is known by its shape; another shape, or one not active, is no guard ruleset at all
    ['another rule', w => { w.rulesets.get(FF).rules.push({ type: 'creation' }); }, 'NO_INDEPENDENT_RULESET'],
    ['evaluate only', w => { w.rulesets.get(FF).enforcement = 'evaluate'; }, 'NO_INDEPENDENT_RULESET'],
  ];
  for (const [label, change, code] of cases) {
    const w = world(); change(w);
    const r = await run(w, 'before', { only: ['P4'] });
    assert.equal(r.verdict, 'NO-GO', label);
    assert.ok(failedOf(r, 'P4').includes(code), `${label}: ${JSON.stringify(r.items.P4)}`);
    assert.equal(w.snapshot, null);
  }
  // task 04f9b91b: two guard rulesets both clean pass (the count was only there to find the one to check); one clean is enough
  for (const [label, change] of [['two clean', () => {}], ['two, one with a bypass actor', r => { r.bypass_actors = [{ actor_id: 1, actor_type: 'RepositoryRole', bypass_mode: 'always' }]; }]]) {
    const w = world(); const second = { ...structuredClone(w.rulesets.get(FF)), id: FF + 1 }; change(second); w.rulesets.set(FF + 1, second);
    const r = await run(w, 'before', { only: ['P4'] });
    assert.equal(r.verdict, 'PARTIAL-PASS', `${label}: ${JSON.stringify(r.items.P4)}`);
  }
  const w = world();
  assert.equal((await run(w, 'before', { only: ['P4'] })).verdict, 'PARTIAL-PASS', 'review optional 2: a subset that passes is never GO');
  assert.equal(w.snapshot, null, 'a subset (R1) writes no snapshot');
});

test('T4 P2: a node heard within 24 hours on another Source, a record of another checkout, a checkout that is not main -> NO-GO', async () => {
  const cases = [
    ['another node on another Source', w => { w.status.train.nodes.nodes[1].sourceManifestSha256 = 'e'.repeat(64); }, 'FLEET_MISMATCH'],
    ['this checkout changed a Source file', w => { w.checkoutFiles.set('x/b.mjs', Buffer.from('B2')); }, 'SOURCE_RECORD_NOT_THIS_CHECKOUT'],
    ['this checkout is not origin main', w => { w.mainSha = sha(0xdef); }, 'CHECKOUT_NOT_MAIN'],
    ['the status names another installed Source', w => { w.status.versions.windows.ciSourceManifestSha256 = 'f'.repeat(64); }, 'SOURCE_RECORD_NOT_THIS_NODE'],
    ['this node not on duty', w => { w.status.node.mode = 'STANDBY'; }, 'FLEET_UNVERIFIED_NOT_ON_DUTY'],
  ];
  for (const [label, change, code] of cases) {
    const w = world(); change(w);
    const r = await run(w, 'before', { only: ['P2'] });
    assert.equal(r.verdict, 'NO-GO', label);
    assert.ok(failedOf(r, 'P2').includes(code), `${label}: ${JSON.stringify(r.items.P2)}`);
  }
  // a node last heard more than 24 hours ago is not compared (as stage 10)
  const w = world();
  Object.assign(w.status.train.nodes.nodes[1], { sourceManifestSha256: 'e'.repeat(64), lastHeartbeatAt: iso(NOW - 25 * 3_600_000) });
  assert.equal((await run(w, 'before', { only: ['P2'] })).verdict, 'PARTIAL-PASS');
});

// Fable 11-21 open points §3: the stage file must read push on the node before C is saved. Four items read off the objects: the train on
// and landing push in this node's status (its installed policy, which writes the stage file), stage 10's newest round within 60 minutes
// with landing.route (only written while push is in force) reading github-merge before C, and this checkout's FLEET_TRAIN landing push.
// Independent review C and optional 1 (half), as ruled (open points §9): a node heard within 24 hours that reports no Source is not
// proven on this Source (FLEET_NODE_SOURCE_UNREPORTED; the shared fleetSourceCheck is unchanged), and a node view that dropped entries
// is not whole (FLEET_NODES_DROPPED). A node last heard over 24 hours ago without a Source is not looked at.
test('T4 P2 (review C, optional 1): a node heard 2 minutes ago with no Source, or a node view with dropped entries -> NO-GO', async () => {
  let w = world(); w.status.train.nodes.nodes[1].sourceManifestSha256 = null;
  let r = await run(w, 'before', { only: ['P2'] });
  assert.deepEqual([r.verdict, failedOf(r, 'P2')], ['NO-GO', ['FLEET_NODE_SOURCE_UNREPORTED']], JSON.stringify(r.items.P2));
  assert.deepEqual(r.items.P2.sourceUnreported, ['DESK']);
  w = world(); w.status.train.nodes.dropped = 1;
  r = await run(w, 'before', { only: ['P2'] });
  assert.deepEqual([r.verdict, failedOf(r, 'P2')], ['NO-GO', ['FLEET_NODES_DROPPED']], JSON.stringify(r.items.P2));
  w = world(); Object.assign(w.status.train.nodes.nodes[1], { sourceManifestSha256: null, lastHeartbeatAt: iso(NOW - 25 * 3_600_000) });
  assert.equal((await run(w, 'before', { only: ['P2'] })).items.P2.pass, true);
});

// Review optional 3: the annotations are best effort (the network jitters): one that cannot be read leaves that check's annotations
// null, and every other detail of P1's NO-GO stays.
test('T4 P1 (review optional 3): annotations that cannot be read leave the rest of the NO-GO detail', async () => {
  const w = world();
  w.checks.set(w.S[1], w.checks.get(w.S[1]).filter(c => c.name !== 'ci-suites-windows'));
  const { gh, files, checkout } = ports(w);
  const paged = gh.paged;
  gh.paged = async (route, key, o) => { if (/annotations/.test(route)) throw Object.assign(new Error('github_http_502'), { code: 'github_http_502' }); return paged(route, key, o); };
  const r = await landingPrecheck({ mode: 'before', repo: REPO, clock: () => NOW, only: ['P1'], gh, files, checkout });
  assert.equal(r.verdict, 'NO-GO');
  assert.deepEqual(r.items.P1.fewerThanTwo, ['ci-suites-windows'], JSON.stringify(r.items.P1));
  const refusal = r.items.P1.perS.find(x => x.testSha === w.S[2]).checks['ci-suites-windows'];
  assert.deepEqual([refusal.state, refusal.summary, refusal.annotations], ['failure', 'staging admission: member PR moved or closed', null]);
});

// Review optional 6: a check named *-skipped is not the required check, even as a success on every S.
test('T4 P1 (review optional 6): ci-suites-windows-skipped never stands for ci-suites-windows', async () => {
  const w = world();
  for (const s of w.S) { w.checks.set(s, w.checks.get(s).filter(c => c.name !== 'ci-suites-windows')); w.add(s, 'ci-suites-windows-skipped'); }
  const r = await run(w, 'before', { only: ['P1'] });
  assert.equal(r.verdict, 'NO-GO');
  assert.deepEqual([r.items.P1.successes['ci-suites-windows'], r.items.P1.fewerThanTwo, r.items.P1.fullyGreen], [0, ['ci-suites-windows'], []]);
  assert.ok(!r.items.P1.names.includes('ci-suites-windows-skipped'));
});

test('T4 P2 (open points §3): the train not on, landing not push, no landing.route in the newest round, a round older than 60 minutes, a checkout whose FLEET_TRAIN is not push -> NO-GO', async () => {
  const cases = [
    ['train.enabled shadow', w => { w.status.train.enabled = 'shadow'; }, 'NODE_TRAIN_NOT_ON'],
    ['train.landing github-merge (desk-w-591 today)', w => { w.status.train.landing = 'github-merge'; }, 'NODE_LANDING_NOT_PUSH'],
    ['no landing.route in the newest round', w => { delete w.status.train.last.landing; }, 'STAGE10_ROUTE_NOT_READ'],
    ['the newest round older than 60 minutes', w => { w.status.train.last.at = iso(NOW - 61 * 60_000); }, 'STAGE10_ROUTE_NOT_READ'],
    ['the checkout FLEET_TRAIN without push', w => { w.fleetTrain = { enabled: 'on' }; }, 'CHECKOUT_FLEET_LANDING_NOT_PUSH'],
  ];
  const wrong = [];
  for (const [label, change, code] of cases) {
    const w = world(); change(w);
    const r = await run(w, 'before', { only: ['P2'] });
    if (r.verdict !== 'NO-GO' || !failedOf(r, 'P2').includes(code)) wrong.push([label, r.verdict, failedOf(r, 'P2')]);
  }
  assert.deepEqual(wrong, [], 'every case NO-GO naming its code');
  // --before wants the route github-merge exactly (C not saved yet): a round that already reads park is not before C
  const w = world(); w.status.train.last.landing = { route: 'park' };
  assert.ok(failedOf(await run(w, 'before', { only: ['P2'] }), 'P2').includes('STAGE10_ROUTE_NOT_READ'));
});

// Fable 11-21 open points §5: P3 reads stage 10's newest round in state\status.json (train.last.landing.bypass), never the receipts
// directory (denied without elevation). --before: both never.
test('T4 P3 (open points §5): the receipts directory denied, status.json with both bypass states never -> P3 passes; missing, unreadable, not_read, absent or always -> NO-GO', async () => {
  let w = world();
  let r = await run(w, 'before', { only: ['P3'] });
  assert.equal(r.items.P3.pass, true, JSON.stringify(r.items.P3));
  const cases = [
    ['no bypass', l => { delete l.bypass; }, 'BYPASS_NOT_READ'],
    ['no landing at all', (l, last) => { delete last.landing; }, 'BYPASS_NOT_READ'],
    ['main unreadable', l => { l.bypass.main = 'unreadable'; }, 'BYPASS_MAIN_NOT_NEVER'],
    ['main not read', l => { l.bypass.main = 'not_read'; }, 'BYPASS_MAIN_NOT_NEVER'],
    ['main always (before C)', l => { l.bypass.main = 'always'; }, 'BYPASS_MAIN_NOT_NEVER'],
    ['independent absent', l => { l.bypass.independent = 'absent'; }, 'BYPASS_INDEPENDENT_NOT_NEVER'],
    ['independent not read', l => { l.bypass.independent = 'not_read'; }, 'BYPASS_INDEPENDENT_NOT_NEVER'],
    ['independent unreadable', l => { l.bypass.independent = 'unreadable'; }, 'BYPASS_INDEPENDENT_NOT_NEVER'],
    ['independent always', l => { l.bypass.independent = 'always'; }, 'BYPASS_INDEPENDENT_NOT_NEVER'],
  ];
  const wrong = [];
  for (const [label, change, code] of cases) {
    w = world(); change(w.status.train.last.landing, w.status.train.last);
    r = await run(w, 'before', { only: ['P3'] });
    if (r.verdict === 'GO' || !failedOf(r, 'P3').includes(code)) wrong.push([label, r.verdict, failedOf(r, 'P3')]);
  }
  assert.deepEqual(wrong, [], 'every case NO-GO naming its code');
});

// Fable 11-21 open points §10 point 1 (P3's --after: main always, independent never) and point 2 (the resident keeps a bypass state it
// never heard of; P3 accepts only never and always, so an unknown value is NO-GO naming the ruleset, with the value shown).
test('T4 P3 (open points §10): --after main still never or independent always -> NO-GO; an unknown bypass state -> NO-GO naming it', async () => {
  const wrong = [];
  for (const [label, mode, bypass, code] of [
    ['after: main still never', 'after', { main: 'never', independent: 'never' }, 'BYPASS_MAIN_NOT_ALWAYS'],
    ['after: independent always', 'after', { main: 'always', independent: 'always' }, 'BYPASS_INDEPENDENT_NOT_NEVER'],
    ['before: main unknown', 'before', { main: 'some_new_state', independent: 'never' }, 'BYPASS_MAIN_NOT_NEVER'],
    ['after: main unknown', 'after', { main: 'some_new_state', independent: 'never' }, 'BYPASS_MAIN_NOT_ALWAYS'],
    ['before: independent unknown', 'before', { main: 'never', independent: 'some_new_state' }, 'BYPASS_INDEPENDENT_NOT_NEVER'],
  ]) {
    const w = world(); w.status.train.last.landing.bypass = bypass;
    const r = await run(w, mode, { only: ['P3'] });
    if (r.verdict !== 'NO-GO' || JSON.stringify(failedOf(r, 'P3')) !== JSON.stringify([code]) || JSON.stringify(r.items.P3.bypass) !== JSON.stringify(bypass))
      wrong.push([label, r.verdict, failedOf(r, 'P3'), r.items.P3.bypass]);
  }
  assert.deepEqual(wrong, [], 'every case NO-GO naming its code, the bypass as stage 10 wrote it');
  const w = world(); w.status.train.last.landing.bypass = { main: 'always', independent: 'never' };
  assert.equal((await run(w, 'after', { only: ['P3'] })).items.P3.pass, true);
});

test('T4 P5 and P6: --before refuses a main ruleset already changed; --after takes exactly the one save against the snapshot and a push round after it', async () => {
  // --before: an actor on main, or kooyumi-train-landed already there
  let w = world(); w.rulesets.get(MAIN_RULESET_ID).bypass_actors = [{ actor_id: 7, actor_type: 'User', bypass_mode: 'always' }];
  assert.deepEqual(failedOf(await run(w, 'before', { only: ['P5'] }), 'P5'), ['BYPASS_ACTORS_NOT_EMPTY']);
  w = world(); saveC(w); w.rulesets.get(MAIN_RULESET_ID).bypass_actors = [];
  assert.deepEqual(failedOf(await run(w, 'before', { only: ['P5'] }), 'P5'), ['TRAIN_LANDED_ALREADY_REQUIRED']);
  // the R2 -> R3 path: --before GO writes the snapshot; the Owner saves C; stage 10's next round reads push
  const after = async (change, status = s => { s.train.last = { ...s.train.last, at: iso(NOW + 600_000), landing: { route: 'push', bypass: { main: 'always', independent: 'never' } } }; }) => {
    const v = world();
    assert.equal((await run(v, 'before')).verdict, 'GO');
    saveC(v); change(v); status(v.status);
    return run(v, 'after', { now: NOW + 660_000 });
  };
  let r = await after(() => {});
  assert.equal(r.verdict, 'GO', JSON.stringify(r.items));
  assert.deepEqual(Object.keys(r.items), ['P1', 'P2', 'P3', 'P4', 'P5', 'P6']);
  assert.deepEqual(r.items.P5.added, [{ context: 'kooyumi-train-landed', integration_id: APP }]);
  const cases = [
    ['a second bypass actor', v => { v.rulesets.get(MAIN_RULESET_ID).bypass_actors.push({ actor_id: 5, actor_type: 'RepositoryRole', bypass_mode: 'always' }); }, 'P5', 'BYPASS_ACTORS_NOT_EXACTLY_THE_APP_ALWAYS'],
    ['the App for pull requests only', v => { v.rulesets.get(MAIN_RULESET_ID).bypass_actors[0].bypass_mode = 'pull_request'; }, 'P5', 'BYPASS_ACTORS_NOT_EXACTLY_THE_APP_ALWAYS'],
    ['train-landed from any source', v => { v.rulesets.get(MAIN_RULESET_ID).rules.at(-1).parameters.required_status_checks.at(-1).integration_id = null; }, 'P5', 'REQUIRED_CHECKS_NOT_SNAPSHOT_PLUS_TRAIN_LANDED'],
    ['a required check dropped', v => { v.rulesets.get(MAIN_RULESET_ID).rules.at(-1).parameters.required_status_checks.shift(); }, 'P5', 'REQUIRED_CHECKS_NOT_SNAPSHOT_PLUS_TRAIN_LANDED'],
    ['strict turned off', v => { v.rulesets.get(MAIN_RULESET_ID).rules.at(-1).parameters.strict_required_status_checks_policy = false; }, 'P5', 'OTHER_RULES_CHANGED'],
    ['squash allowed', v => { v.rulesets.get(MAIN_RULESET_ID).rules[2].parameters.allowed_merge_methods.push('squash'); }, 'P5', 'OTHER_RULES_CHANGED'],
    ['an actor on the independent ruleset', v => { v.rulesets.get(FF).bypass_actors = [{ actor_id: APP, actor_type: 'Integration', bypass_mode: 'always' }]; }, 'P4', 'BYPASS_ACTORS_NOT_EMPTY'],
  ];
  for (const [label, change, item, code] of cases) {
    r = await after(change);
    assert.equal(r.verdict, 'NO-GO', label);
    assert.ok(failedOf(r, item).includes(code), `${label}: ${JSON.stringify(r.items[item])}`);
  }
  r = await after(() => {}, s => { s.train.last = { ...s.train.last, at: iso(NOW + 600_000), landing: { route: 'park', bypass: { main: 'never', independent: 'never' } } }; });
  assert.deepEqual(failedOf(r, 'P6'), ['ROUTE_NOT_PUSH']);
  r = await after(() => {}, () => {});
  assert.deepEqual(failedOf(r, 'P6'), ['NO_ROUND_AFTER_THE_SNAPSHOT', 'ROUTE_NOT_PUSH']);
  // --after without the snapshot of a --before GO
  w = world(); saveC(w);
  r = await run(w, 'after');
  assert.deepEqual([r.verdict, failedOf(r, 'P5')], ['NO-GO', ['SNAPSHOT_MISSING']]);
});

test('T4: the real gh port only runs `gh api <route>`: no method, no field, no input (never a write)', async () => {
  const seen = [];
  const gh = ghPort({ run: async args => { seen.push(args); return { stdout: args.at(-1).includes('rulesets/') ? '{"id":1}' : '[]' }; } });
  await gh.get(`repos/${REPO}/rulesets/1`);
  await gh.paged(`repos/${REPO}/rules/branches/main`, null);
  await gh.paged(`repos/${REPO}/actions/runs?branch=x`, 'workflow_runs').catch(() => {});
  for (const args of seen) {
    assert.equal(args[0], 'api');
    assert.ok(!args.some(a => /^(-X|--method|-f|-F|--field|--raw-field|--input)$/.test(a)), JSON.stringify(args));
  }
  assert.ok(seen.some(a => a.at(-1) === `repos/${REPO}/rules/branches/main?per_page=100&page=1`));
});

// ---- Task 04f9b91b (Fable s7-landing-gaps 11-22, 改动 3): S7, #292 next to the scaffold ruleset ----
// The scaffold ruleset as read back live (27843120): deletion, non_fast_forward, a pull request, six hosted-* pinned to GitHub Actions and
// kooyumi-work-admission pinned to this App; in S7 its bypass list holds App 5368905, always. A disabled old ruleset on the default branch
// counts for nothing.
const SCAFFOLD = 27843120, OLD = 23000001;
const HOSTED = ['hosted-ci-suites', 'hosted-clued-cloud-tests', 'hosted-migration-verify', 'hosted-gitleaks', 'hosted-trivy', 'hosted-contract-placement'];
const THE_APP = [{ actor_id: APP, actor_type: 'Integration', bypass_mode: 'always' }];
function s7World() {
  const w = world();
  w.rulesets.set(SCAFFOLD, { id: SCAFFOLD, name: 'hosted scaffold (main)', target: 'branch', enforcement: 'active',
    conditions: { ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] } }, bypass_actors: structuredClone(THE_APP),
    rules: [{ type: 'deletion' }, { type: 'non_fast_forward' }, { type: 'pull_request', parameters: { allowed_merge_methods: ['merge'] } },
      { type: 'required_status_checks', parameters: { strict_required_status_checks_policy: true,
        required_status_checks: [...HOSTED.map(context => ({ context, integration_id: GHA })), { context: 'kooyumi-work-admission', integration_id: APP }] } }] });
  w.rulesets.set(OLD, { id: OLD, name: 'old main policy', target: 'branch', enforcement: 'disabled', conditions: { ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] } },
    bypass_actors: [], rules: [{ type: 'pull_request', parameters: {} }] });
  // the S7 fixture (11-22: the scaffold workflow ran on pushes to clued-train/staging): the hosted-* on the two newest S
  for (const s of [w.S[0], w.S[1]]) for (const n of HOSTED) w.add(s, n);
  return w;
}
test('S7 C1 (must-red): #292 and the scaffold ruleset enabled, the guard ruleset created, an old one disabled, the scaffold bypass exactly the App -> --before GO', async () => {
  const w = s7World();
  const r = await run(w, 'before');
  assert.equal(r.verdict, 'GO', JSON.stringify(r.items));
  assert.equal(r.items.P4.id, FF);
  assert.deepEqual(r.items.P1.names, [...FOUR, ...HOSTED].sort(), 'kooyumi-work-admission pinned to this App is never waited for on S');
  assert.equal(w.snapshot.required.length, 10, 'the snapshot is still #292 alone');
});

test('S7 C2 (must-red): the scaffold bypass list not exactly the App, or push lacking more than the save -> NO-GO naming it', async () => {
  const wrong = [];
  const NOT_THE_APP = `OTHER_RULESET_BYPASS_NOT_EXACTLY_THE_APP:${SCAFFOLD}`;
  for (const [label, change, item, code] of [
    ['bypass list empty (as read back live 11-22)', w => { w.rulesets.get(SCAFFOLD).bypass_actors = []; }, 'P4', NOT_THE_APP],
    ['the App for pull requests only', w => { w.rulesets.get(SCAFFOLD).bypass_actors = [{ ...THE_APP[0], bypass_mode: 'pull_request' }]; }, 'P4', NOT_THE_APP],
    ['the App and a role', w => { w.rulesets.get(SCAFFOLD).bypass_actors.push({ actor_id: 5, actor_type: 'RepositoryRole', bypass_mode: 'always' }); }, 'P4', NOT_THE_APP],
    ['bypass list not shown', w => { delete w.rulesets.get(SCAFFOLD).bypass_actors; }, 'P4', NOT_THE_APP],
    ['stage 10 says push lacks the scaffold too', w => { w.status.train.last.landing.missing.push(`ruleset_app_cannot_bypass:${SCAFFOLD}`); }, 'P3', 'PUSH_LACKS_MORE_THAN_THE_SAVE'],
    ['stage 10 says push lacks the guard ruleset too', w => { w.status.train.last.landing.missing.unshift('independent_ruleset_missing'); }, 'P3', 'PUSH_LACKS_MORE_THAN_THE_SAVE'],
    ['stage 10 wrote no missing items', w => { delete w.status.train.last.landing.missing; }, 'P3', 'PUSH_LACKS_NOT_READ'],
  ]) {
    const w = s7World(); change(w);
    const r = await run(w, 'before');
    if (r.verdict !== 'NO-GO' || !failedOf(r, item).includes(code) || w.snapshot !== null) wrong.push([label, r.verdict, failedOf(r, item)]);
  }
  assert.deepEqual(wrong, [], 'every case NO-GO naming its code, no snapshot');
  const w = s7World(); w.status.train.last.landing.missing.push(`ruleset_app_cannot_bypass:${SCAFFOLD}`);
  assert.deepEqual((await run(w, 'before', { only: ['P3'] })).items.P3.lacks, [`ruleset_app_cannot_bypass:${SCAFFOLD}`], 'the extra item named');
  // --after: P6 judges the route; P3 does not read the missing items there
  const after = s7World(); after.status.train.last.landing = { route: 'push', missing: [], bypass: { main: 'always', independent: 'never' } };
  assert.equal((await run(after, 'after', { only: ['P3'] })).items.P3.pass, true);
});

// ---- PLAN-cicd-endstate-s6-s8 PR-戊 4 (N11): the Owner's one click (enable #292, disable the scaffold). Before it: the draft of #292
// is the final ruleset word for word and the fast-forward-only ruleset is there with nobody on its bypass list. After it: the first
// pull request merged in hosted mode.
const HOSTED_APP = 5164952, SCAFFOLD_ID = 27843120, RELEASE_REPO = 'tdoljyj/cross-memory-system';
const STAGING_ID = 27437951;
const TRAIN_APPS = () => [APP, HOSTED_APP].map(actor_id => ({ actor_id, actor_type: 'Integration', bypass_mode: 'always' }));
function clickWorld() {
  const final = [...FINAL_REQUIRED.map(c => ({ ...c }))];
  const main = { id: MAIN_RULESET_ID, name: 'main write policy', target: 'branch', enforcement: 'disabled', updated_at: iso(NOW - 3_600_000),
    conditions: { ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] } }, bypass_actors: MAIN_BYPASS(),
    rules: [{ type: 'deletion' }, { type: 'pull_request', parameters: { allowed_merge_methods: ['merge'] } },
      { type: 'required_status_checks', parameters: { strict_required_status_checks_policy: true, required_status_checks: final } }] };
  const staging = { id: STAGING_ID, name: 'staging', target: 'branch', enforcement: 'active',
    conditions: { ref_name: { include: ['refs/heads/clued-staging/**'], exclude: [] } }, bypass_actors: TRAIN_APPS(), rules: [{ type: 'creation' }, { type: 'update' }] };
  const ff = { id: FF, name: 'main fast-forward only', target: 'branch', enforcement: 'active',
    conditions: { ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] } }, bypass_actors: [], rules: [{ type: 'deletion' }, { type: 'non_fast_forward' }] };
  const scaffold = { id: SCAFFOLD_ID, name: 'hosted scaffold', target: 'branch', enforcement: 'active',
    conditions: { ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] } }, bypass_actors: [], rules: [{ type: 'required_status_checks', parameters: { required_status_checks: [] } }] };
  const w = { rulesets: new Map([[MAIN_RULESET_ID, main], [FF, ff], [SCAFFOLD_ID, scaffold], [STAGING_ID, staging]]), pulls: [], checks: new Map(), calls: [] };
  w.required = () => w.rulesets.get(MAIN_RULESET_ID).rules.find(r => r.type === 'required_status_checks').parameters;
  // Release admission (task b4fc5159) reads main's tip, a train S whose second parent has another tree, and the live branch rules:
  // the four heavy suites of Actions plus the seal. The four are green on S.
  const S = sha(0x5), landedAt = iso(NOW - 600_000);
  w.tip = S;
  w.commits = new Map([[S, { sha: S, parents: [{ sha: sha(0x6) }, { sha: sha(0x7) }], commit: { tree: { sha: sha(0xe) }, committer: { date: landedAt } } }],
    [sha(0x7), { sha: sha(0x7), commit: { tree: { sha: sha(0xf) } } }]]);
  w.branchRules = [{ type: 'required_status_checks', ruleset_id: MAIN_RULESET_ID, parameters: { required_status_checks: [...FOUR.map(context => ({ context, integration_id: GHA })),
    { context: 'kooyumi-train-landed', integration_id: APP }] } }];
  w.checks.set(S, FOUR.map((name, i) => ({ id: 100 + i, name, head_sha: S, app: { id: GHA }, started_at: iso(NOW - 300_000), status: 'completed', conclusion: 'success' })));
  // PR-A ⑤（5.1）：main 上最近一次 clued-train-hosted 运行，默认成功且晚于 main 当前提交的提交时间。
  w.trainRuns = { workflow_runs: [{ id: 700, run_attempt: 1, conclusion: 'success', run_started_at: iso(NOW - 30_000),
    status: 'completed', head_branch: 'main', path: '.github/workflows/clued-train-hosted.yml' }] };
  const base = `repos/${RELEASE_REPO}/`;
  const answer = raw => {
    const r = raw.replace(/[?&]per_page=100&page=\d+$/, '');
    w.calls.push(r);
    if (!r.startsWith(base)) throw new Error(`unexpected route ${r}`);
    const rest = r.slice(base.length);
    let m;
    if (rest === 'rulesets?includes_parents=true') return [...w.rulesets.values()].map(({ id, name, target, enforcement }) => ({ id, name, target, enforcement }));
    if ((m = /^rulesets\/(\d+)$/.exec(rest))) { if (!w.rulesets.has(Number(m[1]))) throw new Error('HTTP 404'); return structuredClone(w.rulesets.get(Number(m[1]))); }
    if (rest === 'pulls?state=closed&base=main&sort=updated&direction=desc') return w.pulls;
    if (rest === 'git/ref/heads/main') return { ref: 'refs/heads/main', object: { type: 'commit', sha: w.tip } };
    if (rest === 'actions/workflows/clued-train-hosted.yml/runs?branch=main&per_page=1') return structuredClone(w.trainRuns);
    if (rest === 'rules/branches/main') return structuredClone(w.branchRules);
    if ((m = /^commits\/([0-9a-f]{40})$/.exec(rest)) && w.commits.has(m[1])) return structuredClone(w.commits.get(m[1]));
    if ((m = /^commits\/([0-9a-f]{40})\/check-runs\?(.*)$/.exec(rest))) {
      const q = new URLSearchParams(m[2]);
      assert.equal(q.get('filter'), 'all', rest);
      const rows = (w.checks.get(m[1]) ?? []).filter(c => c.name === q.get('check_name') && (!q.has('app_id') || String(c.app.id) === q.get('app_id')));
      return { total_count: rows.length, check_runs: structuredClone(rows) };
    }
    throw new Error(`unexpected route ${r}`);
  };
  w.gh = { get: async r => answer(r), paged: async (r, key) => { const b = answer(r); return key ? b[key] : b; } };
  w.run = mode => clickPrecheck({ mode, repo: RELEASE_REPO, gh: w.gh, clock: () => NOW });
  return w;
}

test('N11 pre-click: GO when the draft of #292 is the final ruleset and the fast-forward-only ruleset has no bypass; reads only', async () => {
  const w = clickWorld();
  const r = await w.run('pre-click');
  assert.equal(r.verdict, 'GO', JSON.stringify(r));
  assert.deepEqual(Object.keys(r.items), ['draft', 'fastForwardOnly', 'staging', 'trainTickGreen', 'trainTickAfterPush']);
  assert.deepEqual(FINAL_REQUIRED.map(c => `${c.context}@${c.integration_id}`), ['ci-suites@15368',
    'clued-cloud-tests@15368', 'migration-verify@15368', 'ci-suites-windows@15368', 'kooyumi-train-landed@5164952']);
});

test('PR-A ④ pre-click: main 上最近一次 clued-train-hosted 红 → NO-GO 且列出该项', async () => {
  const w = clickWorld();
  w.trainRuns.workflow_runs[0].conclusion = 'failure';
  const r = await w.run('pre-click');
  assert.equal(r.verdict, 'NO-GO', JSON.stringify(r));
  assert.ok(r.items.trainTickGreen?.failed?.includes('TRAIN_TICK_FAILURE'), JSON.stringify(r.items.trainTickGreen));
});

test('N11 pre-click: one check too many, one too few, one more on the bypass list and a bypass on the fast-forward-only ruleset are all listed at once', async () => {
  const w = clickWorld();
  const p = w.required();
  p.required_status_checks.push({ context: 'kooyumi-merge-slot', integration_id: APP });
  p.required_status_checks.splice(p.required_status_checks.findIndex(c => c.context === 'migration-verify'), 1);
  w.rulesets.get(MAIN_RULESET_ID).bypass_actors.push({ actor_id: 5, actor_type: 'RepositoryRole', bypass_mode: 'always' });
  w.rulesets.get(FF).bypass_actors.push({ actor_id: 1, actor_type: 'OrganizationAdmin', bypass_mode: 'always' });
  const r = await w.run('pre-click');
  assert.equal(r.verdict, 'NO-GO');
  assert.deepEqual(r.items.draft.failed, ['REQUIRED_EXTRA:kooyumi-merge-slot@5368905', 'REQUIRED_MISSING:migration-verify@15368', 'BYPASS_EXTRA:RepositoryRole:5:always']);
  assert.deepEqual(r.items.fastForwardOnly.failed, [`BYPASS_NOT_EMPTY:${FF}:OrganizationAdmin:1:always`]);
  // The rest of the draft word for word as well: strict off, the App missing from the bypass list, a check pinned to another App.
  const v = clickWorld();
  v.required().strict_required_status_checks_policy = false;
  v.rulesets.get(MAIN_RULESET_ID).bypass_actors = [];
  v.required().required_status_checks.find(c => c.context === 'kooyumi-train-landed').integration_id = APP;
  v.rulesets.delete(FF);
  const s = await v.run('pre-click');
  assert.deepEqual(s.items.draft.failed, ['REQUIRED_EXTRA:kooyumi-train-landed@5368905', 'REQUIRED_MISSING:kooyumi-train-landed@5164952',
    'BYPASS_MISSING:Integration:5164952:always', 'STRICT_OFF']);
  assert.deepEqual(s.items.fastForwardOnly.failed, ['NO_FAST_FORWARD_ONLY_RULESET']);
});

test('N11 pre-click (public train): #292 bypass has only 5164952, the staging ruleset lets the two train Apps through, nobody else', async () => {
  const w = clickWorld();
  assert.equal((await w.run('pre-click')).items.staging.pass, true);
  w.rulesets.get(MAIN_RULESET_ID).bypass_actors.pop();
  w.rulesets.get(STAGING_ID).bypass_actors = [{ actor_id: APP, actor_type: 'Integration', bypass_mode: 'always' }, { actor_id: 5, actor_type: 'RepositoryRole', bypass_mode: 'always' }];
  const r = await w.run('pre-click');
  assert.equal(r.verdict, 'NO-GO');
  assert.deepEqual(r.items.draft.failed, ['BYPASS_MISSING:Integration:5164952:always']);
  assert.deepEqual(r.items.staging.failed, ['BYPASS_EXTRA:RepositoryRole:5:always', 'BYPASS_MISSING:Integration:5164952:always']);
});

test('N11 post-click: GO once #292 is in force as the final ruleset, the scaffold is off, and a pull request has merged on a green hosted admission', async () => {
  const w = clickWorld();
  let r = await w.run('post-click');
  assert.deepEqual([r.verdict, r.items.switched.failed, r.items.firstHostedMerge.failed], ['NO-GO', ['MAIN_RULESET_NOT_ACTIVE', 'SCAFFOLD_STILL_ACTIVE'], ['NO_PULL_REQUEST_MERGED_SINCE_THE_CLICK']]);
  w.rulesets.get(MAIN_RULESET_ID).enforcement = 'active'; w.rulesets.get(SCAFFOLD_ID).enforcement = 'disabled';
  // merged before the click, closed without a merge, and merged after it on the unfinished (node mode) check: none is the one
  w.pulls.push({ number: 1, merged_at: iso(NOW - 2 * 3_600_000), head: { sha: sha(1) } }, { number: 2, merged_at: null, head: { sha: sha(2) } },
    { number: 3, merged_at: iso(NOW - 60_000), head: { sha: sha(3) } });
  w.checks.set(sha(1), [{ id: 1, name: 'kooyumi-admission-verified', head_sha: sha(1), app: { id: HOSTED_APP }, status: 'completed', conclusion: 'success' }]);
  w.checks.set(sha(3), [{ id: 3, name: 'kooyumi-admission-verified', head_sha: sha(3), app: { id: HOSTED_APP }, status: 'completed', conclusion: 'success' },
    { id: 4, name: 'kooyumi-admission-verified', head_sha: sha(3), app: { id: HOSTED_APP }, status: 'in_progress', conclusion: null }]);
  r = await w.run('post-click');
  assert.deepEqual([r.verdict, r.items.switched.pass, r.items.firstHostedMerge.failed], ['NO-GO', true, ['NO_PULL_REQUEST_MERGED_ON_A_GREEN_HOSTED_ADMISSION']]);
  w.pulls.push({ number: 4, merged_at: iso(NOW - 30_000), head: { sha: sha(4) } });
  w.checks.set(sha(4), [{ id: 5, name: 'kooyumi-admission-verified', head_sha: sha(4), app: { id: HOSTED_APP }, status: 'completed', conclusion: 'success' }]);
  r = await w.run('post-click');
  assert.deepEqual([r.verdict, r.items.firstHostedMerge.pr], ['GO', 4]);
});

// Task b4fc5159: post-click also asks the release admission of main's current tip (a train S), read-only, through the same gh port.
const clickSwitched = () => {
  const w = clickWorld();
  w.rulesets.get(MAIN_RULESET_ID).enforcement = 'active'; w.rulesets.get(SCAFFOLD_ID).enforcement = 'disabled';
  w.pulls.push({ number: 4, merged_at: iso(NOW - 30_000), head: { sha: sha(4) } });
  w.checks.set(sha(4), [{ id: 5, name: 'kooyumi-admission-verified', head_sha: sha(4), app: { id: HOSTED_APP }, status: 'completed', conclusion: 'success' }]);
  return w;
};

test('post-click releaseAdmission: GO when the four Actions suites are green on S itself', async () => {
  const w = clickSwitched();
  const r = await w.run('post-click');
  assert.equal(r.verdict, 'GO', JSON.stringify(r));
  assert.deepEqual(Object.keys(r.items), ['switched', 'firstHostedMerge', 'releaseAdmission']);
  assert.deepEqual(r.items.releaseAdmission, { pass: true, commit: sha(5), evidence: [sha(5)] });
});

test('post-click releaseAdmission: NO-GO listing what is not green when one of the four is missing on S', async () => {
  const w = clickSwitched();
  w.checks.set(sha(5), w.checks.get(sha(5)).filter(c => c.name !== 'migration-verify'));
  const r = await w.run('post-click');
  assert.equal(r.verdict, 'NO-GO');
  assert.deepEqual(r.items.releaseAdmission, { pass: false, failed: ['FLEET_RELEASE_CHECKS_NOT_GREEN'], commit: sha(5), evidence: [sha(5)],
    blocked: ['15368/migration-verify'] });
  assert.equal(r.items.switched.pass, true);
  assert.equal(r.items.firstHostedMerge.pass, true);
});

// ---- S6v3 壬′ must-red (PLAN-cicd-endstate-v3 §1.3, §2.2): the final ruleset is the five heavy checks plus the seal ----
const LIGHT_THREE = ['gitleaks', 'trivy', 'contract-placement'];
const FINAL_DRAFT = [
  { context: 'ci-suites', integration_id: GHA },
  { context: 'clued-cloud-tests', integration_id: GHA },
  { context: 'migration-verify', integration_id: GHA },
  { context: 'ci-suites-windows', integration_id: GHA },
  { context: 'kooyumi-train-landed', integration_id: HOSTED_APP },
];
const MAIN_BYPASS = () => [{ actor_id: HOSTED_APP, actor_type: 'Integration', bypass_mode: 'always' }];
const setFinalDraft = (w) => {
  w.required().required_status_checks = FINAL_DRAFT.map((c) => ({ ...c }));
  w.rulesets.get(MAIN_RULESET_ID).bypass_actors = MAIN_BYPASS();
};

test('S6v3 ①: 草稿含轻三项（或 kooyumi-admission-verified）→ --pre-click 报 REQUIRED_EXTRA', async () => {
  const w = clickWorld(); setFinalDraft(w);
  w.required().required_status_checks.push(...LIGHT_THREE.map((context) => ({ context, integration_id: GHA })));
  const r = await w.run('pre-click');
  assert.equal(r.verdict, 'NO-GO', JSON.stringify(r));
  for (const context of LIGHT_THREE) assert.ok(r.items.draft.failed.includes(`REQUIRED_EXTRA:${context}@${GHA}`), JSON.stringify(r.items.draft));
  const v = clickWorld(); setFinalDraft(v);
  v.required().required_status_checks.push({ context: 'kooyumi-admission-verified', integration_id: HOSTED_APP });
  const s = await v.run('pre-click');
  assert.ok(s.items.draft.failed.includes(`REQUIRED_EXTRA:kooyumi-admission-verified@${HOSTED_APP}`), JSON.stringify(s.items.draft));
});

test('S6v3 ②: #292 旁路含 5368905 → BYPASS_EXTRA', async () => {
  const w = clickWorld(); setFinalDraft(w);
  w.rulesets.get(MAIN_RULESET_ID).bypass_actors = [{ actor_id: HOSTED_APP, actor_type: 'Integration', bypass_mode: 'always' },
    { actor_id: APP, actor_type: 'Integration', bypass_mode: 'always' }];
  const r = await w.run('pre-click');
  assert.equal(r.verdict, 'NO-GO', JSON.stringify(r));
  assert.ok(r.items.draft.failed.includes(`BYPASS_EXTRA:Integration:${APP}:always`), JSON.stringify(r.items.draft));
});

test('S6v3 ③: 缺“只许快进”规则集 → 对应项不过', async () => {
  const w = clickWorld(); setFinalDraft(w); w.rulesets.delete(FF);
  const r = await w.run('pre-click');
  assert.equal(r.verdict, 'NO-GO', JSON.stringify(r));
  assert.deepEqual(r.items.fastForwardOnly.failed, ['NO_FAST_FORWARD_ONLY_RULESET']);
});

test('S6v3 ④: 三处同时不符 → 一次运行里三条都报出', async () => {
  const w = clickWorld(); setFinalDraft(w);
  w.required().required_status_checks.push(...LIGHT_THREE.map((context) => ({ context, integration_id: GHA })));
  w.rulesets.get(MAIN_RULESET_ID).bypass_actors = [{ actor_id: HOSTED_APP, actor_type: 'Integration', bypass_mode: 'always' },
    { actor_id: APP, actor_type: 'Integration', bypass_mode: 'always' }];
  w.rulesets.delete(FF);
  const r = await w.run('pre-click');
  assert.equal(r.verdict, 'NO-GO', JSON.stringify(r));
  for (const context of LIGHT_THREE) assert.ok(r.items.draft.failed.includes(`REQUIRED_EXTRA:${context}@${GHA}`), JSON.stringify(r.items.draft));
  assert.ok(r.items.draft.failed.includes(`BYPASS_EXTRA:Integration:${APP}:always`), JSON.stringify(r.items.draft));
  assert.ok(r.items.fastForwardOnly.failed.includes('NO_FAST_FORWARD_ONLY_RULESET'), JSON.stringify(r.items.fastForwardOnly));
});

test('S6v3 ⑤: 暂存规则集旁路缺 5164952 → 报出；只含 5164952、或 5164952 与 5368905 并列 → 都通过', async () => {
  const withStaging = (actors) => { const w = clickWorld(); setFinalDraft(w); w.rulesets.get(STAGING_ID).bypass_actors = actors; return w; };
  let w = withStaging([{ actor_id: APP, actor_type: 'Integration', bypass_mode: 'always' }]);
  let r = await w.run('pre-click');
  assert.equal(r.verdict, 'NO-GO', JSON.stringify(r));
  assert.ok(r.items.staging.failed.includes(`BYPASS_MISSING:Integration:${HOSTED_APP}:always`), JSON.stringify(r.items.staging));
  w = withStaging([{ actor_id: HOSTED_APP, actor_type: 'Integration', bypass_mode: 'always' }]);
  r = await w.run('pre-click');
  assert.equal(r.items.staging.pass, true, JSON.stringify(r.items.staging));
  assert.equal(r.verdict, 'GO', JSON.stringify(r));
  w = withStaging([{ actor_id: HOSTED_APP, actor_type: 'Integration', bypass_mode: 'always' }, { actor_id: APP, actor_type: 'Integration', bypass_mode: 'always' }]);
  r = await w.run('pre-click');
  assert.equal(r.items.staging.pass, true, JSON.stringify(r.items.staging));
  assert.equal(r.verdict, 'GO', JSON.stringify(r));
});

test('S6v3 ⑥: 全部是终版 → GO', async () => {
  const w = clickWorld(); setFinalDraft(w);
  w.rulesets.get(STAGING_ID).bypass_actors = [{ actor_id: HOSTED_APP, actor_type: 'Integration', bypass_mode: 'always' }];
  const r = await w.run('pre-click');
  assert.equal(r.verdict, 'GO', JSON.stringify(r));
});
