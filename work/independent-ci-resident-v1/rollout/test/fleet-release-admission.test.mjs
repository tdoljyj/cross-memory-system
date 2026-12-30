import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import fs from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { DEFAULT_REPO, prepareCommit } from '../fleet/publish.mjs';
import * as releaseAdmission from '../fleet/release-admission.mjs';
import { fleetReleaseWorkflow } from '../fleet/release-migration-workflow.mjs';
import { missingMigrations, readbackSql, readProduction, releaseRequirements, requirementsDigest, SNAPSHOT_LABEL } from '../fleet/release-migrations.mjs';
import { prepWorld } from '../fleet/test/publish-fixtures.mjs';
import { CLOUD_APP_DIRS, cloudPathOnDisk } from '../../src/cloud-app-dir.mjs';

// The migration list comes from the manifest itself, so a new migration needs no edit here.
const files = JSON.parse(readFileSync(new URL('../fleet/release-migrations.json', import.meta.url), 'utf8')).map(row => row.file);
const recordMigration = '20261130100000_fleet_previous_interface_record_v1.sql';
const INTERFACES_LABEL = 'WHIMWREN_FLEET_PREVIOUS_INTERFACES_V1';
const workflowPath = '.github/workflows/whimwren-cloud-production-release.yml';
const root = new URL('../../../../', import.meta.url);
const planOf = commit => releaseRequirements(commit, file => readFileSync(new URL(file, root)));
const actionsChecks = ['hosted-ci-suites', 'hosted-ci-suites-windows', 'hosted-whimwren-cloud-tests', 'hosted-migration-verify',
  'hosted-gitleaks', 'hosted-trivy', 'hosted-contract-placement'].map(context => ({ context, integration_id: 15368 }));
const admissionCheck = { context: 'whimwren-work-admission', integration_id: 5368905 };
const requiredStatusRule = (...checks) => ({ type: 'required_status_checks', parameters: { required_status_checks: checks } });
const rules = [requiredStatusRule(...actionsChecks.slice(0, 4)), requiredStatusRule(...actionsChecks.slice(3), admissionCheck)];
async function fixture(t, options = {}) {
  const w = await prepWorld(t, { version: 'g000025', released: false, spawnGh: false });
  const commit = w.source.commit;
  const plan = planOf(commit);
  const effects = [], runs = [];
  const runReads = [], logReads = [], pauses = [];
  const settings = { ...options };
  const ledger = new Set(settings.applied ?? []);
  const index = await fs.readFile(w.index);
  const reply = value => ({ status: 0, stdout: JSON.stringify(value) });
  const head = 'd'.repeat(40), tree = 'e'.repeat(40);
  // A train S (壬′): main's commit is S itself; its second parent has the same tree only for a single member that contained the tip.
  const train = settings.train;
  const second = settings.wrongParent ? 'b'.repeat(40) : head;
  const landedAt = train ? '2026-11-27T02:00:00Z' : '2026-11-27T01:00:00Z';
  const checks = (settings.noAdmissionCheck ? actionsChecks : [...actionsChecks, admissionCheck])
    .map(({ context, integration_id }, id) => ({ name: context, id: id + 1, app: { id: integration_id }, head_sha: head,
      started_at: '2026-11-27T00:30:00Z', status: 'completed', conclusion: 'success' }));
  const trainRow = sha => ([name, conclusion = 'success', id, started_at = '2026-11-27T02:00:30Z', status = 'completed']) =>
    ({ name, id, app: { id: 15368 }, head_sha: sha, started_at, status, conclusion: status === 'completed' ? conclusion : null });
  // Scheduled checks keep landing on main's tip: unfiltered, S lists far more than 1000 check runs.
  const noise = sha => Array.from({ length: train?.noise ?? 0 }, (_, i) => ({ name: 'scheduled-probe', id: 10_000 + i, app: { id: 15368 },
    head_sha: sha, started_at: '2026-11-27T03:00:00Z', status: 'completed', conclusion: 'success' }));
  const checkRunsOn = sha => train ? [...(sha === commit ? (train.s ?? []).map(trainRow(commit)).concat(noise(commit))
    : sha === second ? (train.second ?? []).map(trainRow(second)) : [])]
    : sha !== head ? []
    : settings.skippedAfterMerge ? [...checks, ...checks.filter(row => row.app.id === 15368)
      .map(row => ({ ...row, id: row.id + 80, started_at: '2026-11-27T01:00:01Z', conclusion: 'skipped' }))]
    : settings.red ? [...checks, { ...checks[0], id: 80, started_at: '2026-11-27T00:59:59Z',
      ...(settings.red === 'queued' ? { status: 'queued', conclusion: null } : { conclusion: settings.red }) }]
    : settings.badCheckApp ? [{ ...checks[0], app: { id: 123 } }, ...checks.slice(1)]
    : settings.otherCheckSha ? [{ ...checks[0], head_sha: '0'.repeat(40) }, ...checks.slice(1)]
    : settings.noMergeChecks ? [] : checks;
  const publisherStateDirectory = join(w.d, 'publisher-state');
  const snapshot = () => ({ base: true, applied: plan.flatMap((row, i) => ledger.has(row.file) ? [{ name: row.name,
    version: `20261127160${String(i + 1).padStart(3, "0")}`, digest: settings.badDigest && i === 0 ? 'f'.repeat(64) : row.digest }] : []),
    interfaces: Object.fromEntries(plan.map(row => [row.probe, ledger.has(row.file) && settings.brokenInterface !== row.probe])) });
  let operations = 0;
  const requests = [];
  const runGh = args => {
    const repo = `repos/${DEFAULT_REPO}`;
    if (args[0] === 'api' && args.length === 4) requests.push(args[1]);
    if (args[1] === 'user') return reply({ login: settings.actor ?? 'tdoljyj' });
    if (args[1] === `${repo}/git/ref/heads/main`) {
      const sha = settings.wrongTip || (settings.changeBeforeMigrate && runs.length) ? '0'.repeat(40) : commit;
      return reply({ ref: 'refs/heads/main', object: { type: 'commit', sha } });
    }
    if (args[1] === `${repo}/compare/main...${commit}`) return reply({ status: settings.mainStatus ?? 'behind' });
    // 任务 9d29171f：运行头与候选提交的关系，只在配了 headRelation 时有这条路由；没配时落到末尾的未知路由抛错（读失败）。
    if (settings.headRelation !== undefined && args[1]?.startsWith(`${repo}/compare/${commit}...`)) return reply({ status: settings.headRelation });
    if (args[1] === `${repo}/commits/${commit}`) return reply({
      sha: commit, parents: [{ sha: 'a'.repeat(40) }, { sha: second }], commit: { tree: { sha: tree }, committer: { date: landedAt } },
    });
    if (args[1] === `${repo}/commits/${second}`) return reply({
      sha: second, commit: { tree: { sha: settings.otherTree || (train && !train.sameTree) ? 'f'.repeat(40) : tree } },
    });
    if (args[1]?.startsWith(`${repo}/rules/branches/main?per_page=100&page=`)) {
      const offset = (Number(args[1].split('=').at(-1)) - 1) * 100;
      return settings.noRules ? { status: 1 } : reply((settings.rules ?? rules).slice(offset, offset + 100));
    }
    if (args[1]?.includes('/check-runs?')) {
      // GitHub's own filters: check_name and app_id narrow the list, page and per_page cut it.
      const [route, query] = args[1].split('?');
      const params = new URLSearchParams(query);
      const at = /\/commits\/([0-9a-f]{40})\/check-runs$/.exec(route)?.[1];
      const name = params.get('check_name'), app = params.get('app_id');
      const all = checkRunsOn(at).filter(row => (name === null || row.name === name) && (app === null || String(row.app.id) === app));
      const page = Number(params.get('page') ?? 1), size = Number(params.get('per_page') ?? 30);
      return reply({ total_count: all.length, check_runs: all.slice((page - 1) * size, page * size) });
    }
    if (args[1]?.includes('/runs?')) return reply({ workflow_runs: settings.hideRun ? [] : runs });
    if (args[1]?.match(/\/runs\/\d+$/)) {
      const id = Number(args[1].split('/').at(-1));
      runReads.push(id);
      const run = runs.find(run => run.id === id);
      return settings.readRun?.(run, runReads.length, reply) ?? reply(run);
    }
    if (args[0] === 'run' && args[1] === 'view') {
      const run = runs.find(run => run.id === Number(args[2]));
      assert.ok(args.includes('--log'));
      logReads.push(run.id);
      const read = settings.readLog?.(run, logReads.length);
      if (read) return read;
      const replay = run.replay ? `job\tstep\tdate ${INTERFACES_LABEL} ${JSON.stringify(run.replay)}\n` : '';
      return { status: 0, stdout: `${replay}job\tstep\tdate ${SNAPSHOT_LABEL} ${JSON.stringify(run.result)}\n` };
    }
    if (args[0] === 'api' && args[2] === 'POST') {
      assert.equal(args[4], 'X-GitHub-Api-Version: 2026-03-10');
      assert.ok(args.includes('ref=main'));
      const input = Object.fromEntries(args.flatMap(value => {
        const match = /^inputs\[(\w+)\]=(.*)$/.exec(value);
        return match ? [[match[1], match[2]]] : [];
      }));
      assert.equal(input.expected_release_sha, commit);
      const mode = input.mode, id = runs.length + 1;
      let conclusion = 'success', head = commit;
      if (mode === 'migrate') {
        const missing = input.migrations.split(',');
        effects.push(['migrate', ...missing]);
        assert.deepEqual(missing, plan.filter(row => !ledger.has(row.file)).map(row => row.file));
        const failure = settings.migrateFailure;
        if (failure === 'wrong-sha') head = '0'.repeat(40);
        if (failure) conclusion = 'failure';
        for (const file of failure === 'partial' ? missing.slice(0, 1) : failure ? [] : missing) {
          effects.push(['apply', file]);
          ledger.add(file);
        }
      } else {
        assert.equal(mode, 'preflight');
        assert.equal(input.migrations, undefined);
        effects.push(['read']);
        if (settings.replay === 'failed') conclusion = 'failure';
      }
      // The preflight run replays the previous package before any migration and records the result when the table exists.
      const replay = mode !== 'preflight' || ['missing', 'failed'].includes(settings.replay) ? null
        : { commit: settings.replay === 'other-commit' ? '0'.repeat(40) : commit, runId: String(id), migrationsSha256: 'a'.repeat(64),
          recorded: settings.replay !== 'unrecorded' && ledger.has(recordMigration) };
      const subjectOff = settings.badReadback === 'subject' && mode === 'migrate';
      const result = { commit: subjectOff ? '0'.repeat(40) : commit, runId: subjectOff ? '999' : String(id),
        requirementsSha256: settings.badReadback === true && mode === 'migrate' ? 'z' : requirementsDigest(plan), snapshot: snapshot() };
      const repository = { full_name: DEFAULT_REPO };
      runs.push({ id, display_title: `fleet-release-${mode}-${input.fleet_release_run}`, path: workflowPath, head_branch: 'main', head_sha: head,
        event: 'workflow_dispatch', run_attempt: 1, status: 'completed', conclusion, repository, head_repository: repository,
        actor: { login: 'tdoljyj' }, triggering_actor: { login: 'tdoljyj' }, result, replay });
      if (mode === 'migrate' && settings.lostDispatch) return { status: 1 };
      return reply({ workflow_run_id: id });
    }
    throw new Error(`unexpected fixture call: ${args.join(' ')}`);
  };
  let advanceMain = false;
  const prepare = (dir = w.build) => {
    const release = fleetReleaseWorkflow({ repository: DEFAULT_REPO, commit, directory: dir, publisherStateDirectory, runGh,
      pause: async ms => { pauses.push(ms); },
      requirements: planOf, keyOf: () => `00000000-0000-4000-8000-${String(++operations).padStart(12, '0')}` });
    const ghCommand = args => {
      if (args[1]?.includes('/compare/main...')) return reply({ status: advanceMain ? (settings.mainStatus ?? 'behind') : 'identical' });
      return w.gh(args);
    };
    const read = async plan => {
      const observed = await release.read(plan);
      await settings.afterRead?.();
      return observed;
    };
    const versionTags = { ...w.deps.versionTags,
      list: () => {
        if (settings.advanceDuringInventory) advanceMain = true;
        return w.deps.versionTags.list();
      },
      read: name => {
        if (settings.advanceBeforeRelease) advanceMain = true;
        return w.deps.versionTags.read(name);
      },
      create: claim => { effects.push(['tag']); return w.deps.versionTags.create(claim); } };
    return prepareCommit({ commit, dir, out: w.out, images: [w.image], index: w.index, ghCommand,
      deps: { ...w.deps, release: { ...release, read }, versionTags } });
  };
  // The preflight run's own outcome, read directly (PLAN-seal-preflight-dryrun-20261204 T2): the run's conclusion is no longer the
  // only thing the client looks at, so the snapshot line it logged must come back even when that run failed.
  const readRelease = async () => fleetReleaseWorkflow({ repository: DEFAULT_REPO, commit, directory: w.build, publisherStateDirectory,
    runGh, pause: async ms => { pauses.push(ms); }, requirements: planOf,
    keyOf: () => `00000000-0000-4000-8000-${String(++operations).padStart(12, '0')}` }).read(planOf(commit));
  const noRelease = async () => {
    assert.deepEqual(await w.assets(), []);
    assert.ok(!(await w.calls()).some(({ args }) => args[0] === 'release' && args[1] === 'create'));
    assert.deepEqual(await fs.readFile(w.index), index);
    assert.ok(!effects.some(([effect]) => effect === 'tag'));
  };
  // 直接调准入（exact 模式，任务 9d29171f）：不经 prepare，只看 admit 自己的拒绝。
  const admit = options => fleetReleaseWorkflow({ repository: DEFAULT_REPO, commit, directory: w.build, publisherStateDirectory,
    runGh, pause: async ms => { pauses.push(ms); }, requirements: planOf, keyOf: () => '00000000-0000-4000-8000-000000000000' }).admit(options);
  return { w, commit, plan, effects, settings, prepare, noRelease, readRelease, runReads, logReads, pauses, requests, admit };
}

const fixturePassword = 'fixture!@ secret';
const fixtureDbUrl = `postgresql://postgres.ccxsikzwxlolxqlosril:${encodeURIComponent(fixturePassword)}@aws-0-test.pooler.supabase.com:5432/postgres`;
const snapshotOptions = run => ({ run, uid: 1001, gid: 1002 });

for (const [name, query] of [
  ['默认连接', ''],
  ['密钥指定系统证书', '?sslrootcert=system&sslrootcert=%2Fother.crt&SSLROOTCERT=system&sslmode=require'],
]) {
  test(`迁移回读为${name}挂载官方根证书并保持 verify-full`, t => {
    const ca = fileURLToPath(new URL('scripts/ci/resources/supabase-official-prod-ca-2021.crt', root));
    assert.equal(statSync(ca).mode & 0o444, 0o444);
    const run = t.mock.fn(() => Buffer.from('{"base":true}'));
    assert.deepEqual(readProduction(planOf('a'.repeat(40)), fixtureDbUrl + query, snapshotOptions(run)), { base: true });
    assert.equal(run.mock.callCount(), 1);
    const [command, args, options] = run.mock.calls[0].arguments;
    assert.equal(command, 'docker');
    assert.equal(args[args.indexOf('--user') + 1], '1001:1002');
    const url = new URL(options.env.DATABASE_URL);
    assert.deepEqual(url.searchParams.getAll('sslrootcert'), ['/ca/supabase.crt']);
    assert.equal(url.searchParams.has('SSLROOTCERT'), false);
    assert.equal(url.searchParams.get('sslmode'), 'verify-full');
    assert.equal(args[args.indexOf('-v') + 1], `${ca}:/ca/supabase.crt:ro`);
    assert.match(args.at(-1), /test -r \/ca\/supabase\.crt/);
  });
}

test('迁移回读报告 Docker/psql 退出码和脱敏首行', t => {
  const run = t.mock.fn((_command, _args, options) => {
    throw Object.assign(new Error('执行失败'), { status: 2, stderr: Buffer.from(
      `psql: certificate verify failed (${fixturePassword}) for ${options.env.DATABASE_URL} password='other secret'\n后续行`,
    ) });
  });
  assert.throws(() => readProduction(planOf('a'.repeat(40)), fixtureDbUrl, snapshotOptions(run)), error => {
    assert.equal(error.code, 'FLEET_MIGRATION_SNAPSHOT_UNREADABLE');
    assert.ok(error.detail, '迁移回读失败缺少诊断');
    assert.equal(error.detail.kind, 'docker_psql_exit');
    assert.equal(error.detail.exitCode, 2);
    assert.match(error.detail.stderr, /^psql: certificate verify failed/);
    assert.doesNotMatch(JSON.stringify(error.detail), /:\/\/|fixture|other secret|后续行/);
    assert.equal(run.mock.calls[0].arguments[2].stdio[2], 'pipe');
    return true;
  });
});

test('迁移回读区分超时和无效 JSON', () => {
  const read = run => readProduction(planOf('a'.repeat(40)), fixtureDbUrl, snapshotOptions(run));
  assert.throws(() => read(() => { throw Object.assign(new Error(fixtureDbUrl), { code: 'ETIMEDOUT' }); }),
    { code: 'FLEET_MIGRATION_SNAPSHOT_UNREADABLE', detail: { kind: 'docker_psql_timeout' } });
  assert.throws(() => read(() => Buffer.from(fixtureDbUrl)),
    { code: 'FLEET_MIGRATION_SNAPSHOT_UNREADABLE', detail: { kind: 'invalid_json' } });
});

test('发布准入 CLI 钉住返回 merge_commit_sha 的 GitHub API 版本', () => {
  const source = readFileSync(new URL('../fleet/release-admission.mjs', import.meta.url), 'utf8');
  assert.ok(!source.includes('2026-03-10'), '发布准入源码仍包含不返回 merge_commit_sha 的版本 2026-03-10');
  assert.equal(releaseAdmission.RELEASE_API_VERSION, '2022-11-28');
  assert.match(source, /'X-GitHub-Api-Version':\s*RELEASE_API_VERSION\b/);
});

test('切换前：落地合并提交无需自身有检查，读取树相同的第二父', async t => {
  const w = await fixture(t, { applied: files });
  assert.equal((await w.prepare()).status, 'FLEET_ACCEPTANCE_REQUEST_WRITTEN');
});

test('七项 Actions 必需检查全绿且缺少 5368905 的检查时仍可发布', async t => {
  const w = await fixture(t, { applied: files, noAdmissionCheck: true });
  assert.equal((await w.prepare()).status, 'FLEET_ACCEPTANCE_REQUEST_WRITTEN');
});

test('规则集没有钉到 Actions 的必需检查时拒绝发布', async t => {
  const w = await fixture(t, { applied: files, rules: [requiredStatusRule(admissionCheck, { context: actionsChecks[0].context })] });
  await assert.rejects(w.prepare(), { code: 'FLEET_RELEASE_CHECKS_UNREADABLE' });
  await w.noRelease();
});

test('规则集新增 Actions 必需检查且 head 缺失该检查时拒绝发布', async t => {
  const extra = { context: 'additional-release-check', integration_id: 15368 };
  const w = await fixture(t, { applied: files, rules: [...rules, requiredStatusRule(extra), requiredStatusRule(extra)] });
  await assert.rejects(w.prepare(), { code: 'FLEET_RELEASE_CHECKS_NOT_GREEN',
    detail: { commit: w.commit, evidence: [w.commit, 'd'.repeat(40)], blocked: ['15368/additional-release-check'] } });
  await w.noRelease();
});

test('规则集后续页的 Actions 必需检查也参与发布准入', async t => {
  const firstPage = [...rules, ...Array.from({ length: 100 - rules.length }, () => ({ type: 'pull_request' }))];
  const extra = { context: 'second-page-check', integration_id: 15368 };
  const w = await fixture(t, { applied: files, rules: [...firstPage, requiredStatusRule(extra)] });
  await assert.rejects(w.prepare(), { code: 'FLEET_RELEASE_CHECKS_NOT_GREEN',
    detail: { commit: w.commit, evidence: [w.commit, 'd'.repeat(40)], blocked: ['15368/second-page-check'] } });
  await w.noRelease();
});

test('略过合入之后在同一 head 启动的七项 skipped 检查', async t => {
  const w = await fixture(t, { applied: files, skippedAfterMerge: true });
  assert.equal((await w.prepare()).status, 'FLEET_ACCEPTANCE_REQUEST_WRITTEN');
});

test('合入前启动且编号更新的 skipped 检查仍拒绝发布', async t => {
  const w = await fixture(t, { applied: files, red: 'skipped' });
  await assert.rejects(w.prepare(), { code: 'FLEET_RELEASE_CHECKS_NOT_GREEN' });
  assert.deepEqual(w.effects, []);
  await w.noRelease();
});

// 壬′ 之后：main 提交就是列车 S，四项重套件挂在 S 上；终版规则为四项加封口项。
const FOUR = ['hosted-ci-suites', 'hosted-ci-suites-windows', 'hosted-whimwren-cloud-tests', 'hosted-migration-verify'];
const finalRules = [requiredStatusRule(...FOUR.map(context => ({ context, integration_id: 15368 })),
  { context: 'whimwren-train-landed', integration_id: 5368905 })];
const fourGreen = FOUR.map((name, i) => [name, 'success', 100 + i]);
const beforeLanding = '2026-11-27T01:30:00Z';

test('必红1：多成员 S 第二父树不同、无 PR，四项在 S 上全绿且晚于提交时刻，未过滤超过 1000 条仍出包', async t => {
  const w = await fixture(t, { applied: files, rules: finalRules, train: { sameTree: false, s: fourGreen, noise: 1500 - FOUR.length } });
  assert.equal((await w.prepare()).status, 'FLEET_ACCEPTANCE_REQUEST_WRITTEN');
  const reads = w.requests.filter(route => route.includes('/check-runs?'));
  assert.ok(reads.length > 0);
  for (const route of reads) {
    const params = new URLSearchParams(route.split('?')[1]);
    assert.ok(FOUR.includes(params.get('check_name')), route);
    assert.equal(params.get('app_id'), '15368', route);
    assert.equal(params.get('filter'), 'all', route);
  }
});

test('必红2：单成员 S 第二父树相同但其上无四项，四项在 S 上全绿时出包', async t => {
  const w = await fixture(t, { applied: files, rules: finalRules,
    train: { sameTree: true, s: fourGreen, second: [['hosted-gitleaks', 'success', 1, beforeLanding]] } });
  assert.equal((await w.prepare()).status, 'FLEET_ACCEPTANCE_REQUEST_WRITTEN');
});

test('必红3：S 上一项失败、一项缺失时拒绝，blocked 一次列全恰为这两项', async t => {
  const w = await fixture(t, { applied: files, rules: finalRules,
    train: { sameTree: false, s: [fourGreen[0], [FOUR[1], 'failure', 101], fourGreen[3]] } });
  await assert.rejects(w.prepare(), { code: 'FLEET_RELEASE_CHECKS_NOT_GREEN',
    detail: { commit: w.commit, evidence: [w.commit], blocked: [`15368/${FOUR[1]}`, `15368/${FOUR[2]}`] } });
  assert.deepEqual(w.effects, []);
  await w.noRelease();
});

test('必红4：S 上绿之后有更新的同名失败时拒绝', async t => {
  const w = await fixture(t, { applied: files, rules: finalRules,
    train: { sameTree: false, s: [...fourGreen, [FOUR[0], 'failure', 200, '2026-11-27T02:10:00Z']] } });
  await assert.rejects(w.prepare(), { code: 'FLEET_RELEASE_CHECKS_NOT_GREEN',
    detail: { commit: w.commit, evidence: [w.commit], blocked: [`15368/${FOUR[0]}`] } });
  await w.noRelease();
});

test('必红5：四项只在树不同的第二父上绿时拒绝', async t => {
  const w = await fixture(t, { applied: files, rules: finalRules,
    train: { sameTree: false, second: fourGreen.map(([name, conclusion, id]) => [name, conclusion, id, beforeLanding]) } });
  await assert.rejects(w.prepare(), { code: 'FLEET_RELEASE_CHECKS_NOT_GREEN',
    detail: { commit: w.commit, evidence: [w.commit], blocked: FOUR.map(name => `15368/${name}`) } });
  await w.noRelease();
});

test('必红7：单成员同树，S 自身最新为失败时，第二父合入前的绿不能放行', async t => {
  const w = await fixture(t, { applied: files, rules: finalRules, train: { sameTree: true, s: [[FOUR[0], 'failure', 300]],
    second: fourGreen.map(([name, conclusion, id]) => [name, conclusion, id, beforeLanding]) } });
  await assert.rejects(w.prepare(), { code: 'FLEET_RELEASE_CHECKS_NOT_GREEN',
    detail: { commit: w.commit, evidence: [w.commit, 'd'.repeat(40)], blocked: [`15368/${FOUR[0]}`] } });
  await w.noRelease();
});

test('必红6：发布准入不读 PR，源码不含 /pulls、merge_commit_sha 与 MERGED_PR', () => {
  const source = readFileSync(new URL('../fleet/release-admission.mjs', import.meta.url), 'utf8');
  for (const word of ['/pulls', 'merge_commit_sha', 'MERGED_PR']) assert.ok(!source.includes(word), word);
});

test('规则集读取失败时，即使检查全绿也拒绝发布', async t => {
  const w = await fixture(t, { applied: files, noRules: true });
  await assert.rejects(w.prepare(), { code: 'FLEET_RELEASE_CHECKS_UNREADABLE' });
  await w.noRelease();
});

test('迁移有缺项且备份失败时，正式 prepare 必须零生产写入、零占号、零 Release', async t => {
  const w = await prepWorld(t, { version: 'g000025', released: false, spawnGh: false });
  const index = await fs.readFile(w.index);
  const plan = planOf(w.source.commit);
  const effects = [];
  const release = {
    admit: async () => {},
    requirements: async () => plan,
    read: async () => ({ runId: '1', recorded: true, snapshot: { base: true, applied: [], interfaces: Object.fromEntries(plan.map(({ probe }) => [probe, false])) } }),
    migrate: async missing => {
      effects.push(missing);
      throw Object.assign(new Error('备份失败'), { code: 'FLEET_MIGRATION_RUN_FAILED' });
    },
  };
  const tags = w.deps.versionTags;
  const ghCommand = args => args[1]?.includes('/compare/main...')
    ? { status: 0, stdout: JSON.stringify({ status: 'identical' }) } : w.gh(args);
  const outcome = await prepareCommit({ commit: w.source.commit, dir: w.build, out: w.out, images: [w.image], index: w.index, ghCommand,
    deps: { ...w.deps, release, versionTags: { ...tags, create: claim => { effects.push('tag'); return tags.create(claim); } } } })
    .then(result => ({ status: result.status, effects }), error => ({ code: error.code, effects }));
  assert.deepEqual(outcome, { code: 'FLEET_MIGRATION_RUN_FAILED', effects: [files] });
  assert.deepEqual(await w.assets(), []);
  assert.deepEqual(await fs.readFile(w.index), index);
});

test('准入环的错误没有 code 时，prepare 的拒绝仍带着原 message', async t => {
  const w = await prepWorld(t, { version: 'g000025', released: false, spawnGh: false });
  const release = { admit: async () => { throw new Error('boom-no-code-admit'); }, requirements: async () => [], read: async () => ({}), migrate: async () => {} };
  const ghCommand = args => args[1]?.includes('/compare/main...')
    ? { status: 0, stdout: JSON.stringify({ status: 'identical' }) } : w.gh(args);
  await assert.rejects(prepareCommit({ commit: w.source.commit, dir: w.build, out: w.out, images: [w.image], index: w.index, ghCommand,
    deps: { ...w.deps, release } }), error => /boom-no-code-admit/.test(error.message));
});

test('正式 prepare 一次派发全部迁移缺项，凭同提交回读出包，空缺项直接出包', async t => {
  const w = await fixture(t);
  const published = await w.prepare();
  assert.equal(published.status, 'FLEET_ACCEPTANCE_REQUEST_WRITTEN');
  assert.deepEqual(published.migrationAdmission, { commit: w.commit, requirementsSha256: requirementsDigest(w.plan), readRunId: '1',
    migrationRunId: '2', interfaceRunId: '3', dispatched: files });
  // The first run replayed before the evidence table existed, so one more preflight run records it after the migration.
  assert.deepEqual(w.effects, [['read'], ['migrate', ...files], ...files.map(file => ['apply', file]), ['read'], ['tag']]);
  assert.ok((await w.w.assets()).some(asset => asset.name.endsWith('.acceptance-request.json')));
  const complete = await fixture(t, { applied: files });
  assert.equal((await complete.prepare()).status, 'FLEET_ACCEPTANCE_REQUEST_WRITTEN');
  assert.deepEqual(complete.effects, [['read'], ['tag']]);
});

test('派发后运行先返回 404、再返回工作流名，完成绑定后 prepare 成功', async t => {
  const w = await fixture(t, { applied: files, readRun: (run, read, reply) => {
    if (read === 1) return { status: 1, stderr: 'gh: Not Found (HTTP 404)' };
    if (read === 2) return reply({ ...run, display_title: 'whimwren-cloud-production-release' });
    return reply(run);
  } });
  assert.equal((await w.prepare()).status, 'FLEET_ACCEPTANCE_REQUEST_WRITTEN');
  assert.deepEqual(w.runReads, [1, 1, 1]);
  assert.deepEqual(w.pauses, [5000, 5000]);
  assert.deepEqual(w.effects, [['read'], ['tag']]);
});

// 任务 ff0d17f6（PLAN-delivery-workflow-gh-transient-20261205 §4.1、§7 末行）：长轮询中途一次读到非零，不是整环拒——读没有副作用，
// 下一拍再读；明确拒绝（主体变更）仍立即停。
test('长轮询中途一次读失败，下一拍再读而不整环拒', async t => {
  const w = await fixture(t, { applied: files, readRun: (run, read, reply) => read === 1
    ? reply({ ...run, status: 'in_progress', conclusion: null })
    : read === 2 ? { status: 1, stderr: 'unexpected EOF' } : reply(run) });
  assert.equal((await w.prepare()).status, 'FLEET_ACCEPTANCE_REQUEST_WRITTEN');
  assert.deepEqual(w.runReads, [1, 1, 1]);
  assert.deepEqual(w.pauses, [5000, 5000]);
  assert.deepEqual(w.effects, [['read'], ['tag']]);
});

// 任务 9a53e7c8（D:/w/tmp/DIAG-9a53e7c8-runlog-ready-20261209.md）：运行刚完成时 gh 读日志可能还拿不到（log not found），
// 日志读与 wait() 同一规则，在 60 秒就绪窗口内每 5 秒重读；窗口用完仍读不到才拒，拒绝带上 gh 的现场。
test('预检运行刚完成时第一次读日志失败，就绪窗口内重读后照常判定', async t => {
  const w = await fixture(t, { applied: files, readLog: (_run, read) => read === 1
    ? { status: 1, stdout: '', stderr: 'failed to get run log: log not found' } : null });
  const observed = await w.readRelease();
  assert.equal(observed.interfaces?.value?.runId, '1', JSON.stringify(observed));
  assert.deepEqual(w.logReads, [1, 1]);
  assert.ok(w.pauses.includes(5000), JSON.stringify(w.pauses));
  const again = await fixture(t, { applied: files, readLog: (_run, read) => read === 1
    ? { status: 1, stdout: '', stderr: 'failed to get run log: log not found' } : null });
  const published = await again.prepare();
  assert.equal(published.status, 'FLEET_ACCEPTANCE_REQUEST_WRITTEN');
  assert.equal(published.migrationAdmission.interfaceRunId, '1', 'previous-interfaces 环 PASS');
});

test('日志一直读不到时就绪窗口用完才拒，拒绝带 gh 现场', async t => {
  const w = await fixture(t, { applied: files, readLog: () => ({ status: 1, stdout: '', stderr: 'failed to get run log: log not found' }) });
  await assert.rejects(w.readRelease(), error => {
    assert.equal(error.code, 'FLEET_RELEASE_GITHUB_UNREADABLE');
    assert.match(error.detail?.stderr ?? '', /log not found/);
    assert.equal(error.detail?.command, 'run view 1');
    return true;
  });
  assert.ok(w.logReads.length > 1, JSON.stringify(w.logReads));
  assert.ok(w.pauses.reduce((sum, ms) => sum + ms, 0) <= 60_000, JSON.stringify(w.pauses));
});

test('运行一旦绑定，下一次发现主体变更就立即拒绝', async t => {
  const w = await fixture(t, { applied: files, readRun: (run, read, reply) => read === 1
    ? reply({ ...run, status: 'in_progress', conclusion: null })
    : reply({ ...run, head_sha: '0'.repeat(40) }) });
  // 任务 9d29171f：逐项报全；头不符这一行读 compare 分过时与改写，fixture 未配该路由即读失败，relation 记 null、拒绝不变。
  await assert.rejects(w.prepare(), { code: 'FLEET_MIGRATION_RUN_SUBJECT_CHANGED', detail: { id: 1, checks: [
    { code: 'FLEET_MIGRATION_RUN_HEAD_CHANGED', field: 'head_sha', actual: '0'.repeat(40), expected: w.commit, relation: null }] } });
  assert.deepEqual(w.runReads, [1, 1]);
  assert.deepEqual(w.pauses, [5000]);
  await w.noRelease();
});

// Task 976a131c PR-2: the preflight is two jobs in a row (the hosted Windows replay, then the release job), so a run may
// still be going after 50 minutes. No poll count or wall-clock cap of its own: the jobs' timeout-minutes end the run.
test('运行超过 50 分钟仍在跑时不判失败，等到完成再读', async t => {
  const polls = 700;
  const w = await fixture(t, { applied: files, readRun: (run, read, reply) => read <= polls
    ? reply({ ...run, status: 'in_progress', conclusion: null }) : reply(run) });
  assert.equal((await w.prepare()).status, 'FLEET_ACCEPTANCE_REQUEST_WRITTEN');
  assert.equal(w.runReads.length, polls + 1);
  assert.ok(w.pauses.length >= polls && w.pauses.every(ms => ms === 5000));
  assert.ok(w.pauses.length * 5000 > 50 * 60_000);
  assert.deepEqual(w.effects, [['read'], ['tag']]);
});

test('派发后的就绪窗口用尽且主体仍不符时拒绝', async t => {
  const w = await fixture(t, { applied: files, readRun: (run, _read, reply) => reply({ ...run, path: null }) });
  await assert.rejects(w.prepare(), { code: 'FLEET_MIGRATION_RUN_SUBJECT_CHANGED', detail: { id: 1, checks: [
    { code: 'FLEET_MIGRATION_RUN_SUBJECT_CHANGED', field: 'path', actual: null, expected: workflowPath }] } });
  assert.deepEqual(w.runReads, Array(13).fill(1));
  assert.deepEqual(w.pauses, Array(12).fill(5000));
  await w.noRelease();
});

test('红灯、跳过、第二父不符、错误身份、换头、备份失败与账本冲突均不出包', async t => {
  for (const [options, code, effectNames] of [
    [{ red: 'failure' }, 'FLEET_RELEASE_CHECKS_NOT_GREEN', []],
    [{ red: 'queued' }, 'FLEET_RELEASE_CHECKS_NOT_GREEN', []],
    [{ wrongParent: true }, 'FLEET_RELEASE_CHECKS_NOT_GREEN', []],
    [{ otherTree: true }, 'FLEET_RELEASE_CHECKS_NOT_GREEN', []],
    [{ noMergeChecks: true }, 'FLEET_RELEASE_CHECKS_NOT_GREEN', []],
    [{ badCheckApp: true }, 'FLEET_RELEASE_CHECKS_NOT_GREEN', []],
    [{ otherCheckSha: true }, 'FLEET_RELEASE_CHECKS_UNREADABLE', []],
    [{ wrongTip: true }, 'FLEET_RELEASE_MAIN_CHANGED', []],
    [{ changeBeforeMigrate: true }, 'FLEET_RELEASE_MAIN_CHANGED', ['read']],
    [{ actor: 'untrusted-actor' }, 'FLEET_RELEASE_PUBLISHER_REFUSED', []],
    [{ migrateFailure: 'wrong-sha' }, 'FLEET_MIGRATION_RUN_SUBJECT_CHANGED', ['read', 'migrate']],
    [{ migrateFailure: 'backup' }, 'FLEET_MIGRATION_RUN_FAILED', ['read', 'migrate']],
    [{ applied: files, badDigest: true }, 'FLEET_MIGRATION_LEDGER_CONFLICT', ['read']],
    [{ applied: files, brokenInterface: 'delivery' }, 'FLEET_MIGRATION_INTERFACE_MISMATCH', ['read']],
    [{ badReadback: true }, 'FLEET_MIGRATION_READBACK_REFUSED', ['read', 'migrate', ...files.map(() => 'apply')]],
  ]) await t.test(JSON.stringify(options), async t => {
    const w = await fixture(t, options);
    await assert.rejects(w.prepare(), { code });
    assert.deepEqual(w.effects.map(([effect]) => effect), effectNames);
    await w.noRelease();
  });
});

test('预检运行的上一包回放缺失、失败或不属于该提交时不派 migrate、不出包', async t => {
  for (const [replay, code, effectNames] of [
    ['missing', 'FLEET_PREVIOUS_INTERFACES_READBACK_REFUSED', ['read']],
    ['other-commit', 'FLEET_PREVIOUS_INTERFACES_READBACK_REFUSED', ['read']],
    ['failed', 'FLEET_MIGRATION_RUN_FAILED', ['read']],
    ['unrecorded', 'FLEET_PREVIOUS_INTERFACES_NOT_RECORDED', ['read', 'migrate', ...files.map(() => 'apply'), 'read']],
  ]) await t.test(replay, async t => {
    const w = await fixture(t, { replay });
    await assert.rejects(w.prepare(), { code });
    assert.deepEqual(w.effects.map(([effect]) => effect), effectNames);
    await w.noRelease();
  });
});

// PLAN-seal-preflight-dryrun-20261204 T2. The run that replays the previous package failed (its replay refused), but it still logged
// the migration snapshot line, so the ledger it read is there: read must hand back that snapshot and the missing files it implies
// instead of stopping at the run's conclusion, and a failed replay still dispatches no migrate.
test('预检运行失败但日志含迁移快照行时，仍交回快照与缺项，不派 migrate、不出包', async t => {
  const w = await fixture(t, { replay: 'failed' });
  const observed = await w.readRelease();
  assert.equal(observed.snapshot.base, true, JSON.stringify(observed));
  assert.deepEqual(observed.snapshot.applied, []);
  assert.deepEqual(missingMigrations(w.plan, observed.snapshot), files, '缺项照账本算，不因运行失败而丢');
  await assert.rejects(w.prepare());
  assert.deepEqual(w.effects, [['read'], ['read']]);
  assert.ok(!w.effects.some(([effect]) => effect === 'migrate'), '失败的回放不派 migrate');
  await w.noRelease();
});

test('派发回执丢失时保留未决操作，重新发现部分成功的运行后只派剩余项', async t => {
  const w = await fixture(t, { lostDispatch: true, migrateFailure: 'partial' });
  const secondBuild = join(w.w.d, 'second-build');
  await fs.cp(w.w.build, secondBuild, { recursive: true });
  await assert.rejects(w.prepare(), { code: 'FLEET_MIGRATION_DISPATCH_UNKNOWN' });
  await w.noRelease();
  w.settings.hideRun = true;
  await assert.rejects(w.prepare(secondBuild), { code: 'FLEET_MIGRATION_RUN_UNRESOLVED' });
  assert.deepEqual(w.effects, [['read'], ['migrate', ...files], ['apply', files[0]]]);
  Object.assign(w.settings, { lostDispatch: false, hideRun: false, migrateFailure: null });
  assert.equal((await w.prepare(secondBuild)).status, 'FLEET_ACCEPTANCE_REQUEST_WRITTEN');
  assert.deepEqual(w.effects.slice(3), [['read'], ['migrate', ...files.slice(1)], ...files.slice(1).map(file => ['apply', file]), ['read'], ['tag']]);
});

test('同一发布者从两个构建目录并发，首次迁移只 POST 一次', async t => {
  const bothRead = Promise.withResolvers();
  let reads = 0;
  const w = await fixture(t, { migrateFailure: 'backup', afterRead: () => {
    if (++reads === 2) bothRead.resolve();
    return bothRead.promise;
  } });
  const secondBuild = join(w.w.d, 'second-build');
  await fs.cp(w.w.build, secondBuild, { recursive: true });
  const attempts = await Promise.allSettled([w.prepare(), w.prepare(secondBuild)]);
  assert.ok(attempts.every(result => result.status === 'rejected'));
  assert.deepEqual(w.effects.filter(([effect]) => effect === 'migrate'), [['migrate', ...files]]);
  await w.noRelease();
});

test('976a131c：正式准入后，版本库存读取期间 main 前进（候选仍是祖先）照常占号出包', async t => {
  const w = await fixture(t, { applied: files, advanceDuringInventory: true });
  assert.equal((await w.prepare()).status, 'FLEET_ACCEPTANCE_REQUEST_WRITTEN');
  assert.deepEqual(w.effects, [['read'], ['tag']]);
});

test('976a131c：tag 回读后 main 前进（候选仍是祖先）照常建 Release，不留无 Release 的 tag', async t => {
  const w = await fixture(t, { applied: files, advanceBeforeRelease: true });
  assert.equal((await w.prepare()).status, 'FLEET_ACCEPTANCE_REQUEST_WRITTEN');
  assert.deepEqual(w.effects, [['read'], ['tag']]);
  assert.ok((await w.w.calls()).some(({ args }) => args[0] === 'release' && args[1] === 'create'));
});

test('976a131c：main 被改写或分叉时，占号前拒，零 tag、Release 和索引写入', async t => {
  for (const mainStatus of ['diverged', 'ahead']) await t.test(mainStatus, async t => {
    const w = await fixture(t, { applied: files, advanceDuringInventory: true, mainStatus });
    await assert.rejects(w.prepare(), { code: 'SEAL_COMMIT_NOT_ON_MAIN' });
    await w.noRelease();
  });
});

test('976a131c：预检运行期间 main 前进（候选仍是祖先）时，收尾准入放行并出包', async t => {
  const w = await fixture(t, { applied: files, changeBeforeMigrate: true });
  assert.equal((await w.prepare()).status, 'FLEET_ACCEPTANCE_REQUEST_WRITTEN');
  assert.deepEqual(w.effects, [['read'], ['tag']]);
  assert.ok(w.requests.includes(`repos/${DEFAULT_REPO}/compare/main...${w.commit}`));
});

test('976a131c：预检运行期间 main 被改写或分叉时，收尾准入仍拒', async t => {
  for (const mainStatus of ['diverged', 'ahead']) await t.test(mainStatus, async t => {
    const w = await fixture(t, { applied: files, changeBeforeMigrate: true, mainStatus });
    await assert.rejects(w.prepare(), { code: 'FLEET_RELEASE_MAIN_CHANGED' });
    await w.noRelease();
  });
});

test('976a131c：运行内的准入 CLI 接受 main 前进，仍要求运行钉在候选提交', () => {
  const source = readFileSync(new URL('../fleet/release-admission.mjs', import.meta.url), 'utf8');
  assert.match(source, /admitFleetRelease\(\{ repository: env\.GITHUB_REPOSITORY, commit, api, behind: true \}\)/);
  assert.match(source, /env\.GITHUB_SHA === commit/);
});

test('账本中的后项已应用而前项缺失时拒绝续跑', () => {
  const plan = planOf('a'.repeat(40));
  assert.deepEqual(plan.map(row => row.file), files);
  const row = plan[1];
  assert.throws(() => missingMigrations(plan, { base: true, applied: [{ name: row.name, version: row.version, digest: row.digest }],
    interfaces: { train: false, landing: true, delivery: false, pendingDelivery: false, deliveryRecipients: false, deliveryPeerRecipients: false } }), { code: 'FLEET_MIGRATION_DEPENDENCY_MISMATCH' });
});

// 任务 aca4ffd1：清单顺序校验。清单必须按版本升序，每条 requires 的版本必须小于依赖方；违反一次报全，不在第一项就抛。
const manifestRows = JSON.parse(readFileSync(new URL('../fleet/release-migrations.json', import.meta.url), 'utf8'));
const planFromRows = rows => releaseRequirements('a'.repeat(40), file => file === 'work/independent-ci-resident-v1/rollout/fleet/release-migrations.json'
  ? Buffer.from(JSON.stringify(rows)) : readFileSync(new URL(file, root)));
test('aca4ffd1：当前真实清单按版本升序，requires 都指向更小版本，准入通过', () => {
  const plan = planOf('a'.repeat(40));
  assert.equal(plan.length, manifestRows.length);
  const versions = plan.map(row => row.version);
  assert.deepEqual(versions, [...versions].sort());
  const byFile = new Map(plan.map(row => [row.file, row]));
  for (const row of plan) for (const dep of row.requires) assert.ok(byFile.get(dep).version < row.version, `${row.file} requires ${dep}`);
});
test('aca4ffd1：清单乱序或 requires 指向更大版本，抛 FLEET_MIGRATION_REQUIREMENTS_REFUSED，各项违反一次列全', () => {
  const [first, second, third, ...rest] = manifestRows;
  assert.deepEqual(third.requires, []);
  assert.ok(first.file < second.file && second.file < third.file);
  // third（版本更大）排到最前：first 成了乱序；first 还 requires third（出现过，旧检查放行，但版本更大）。两项违反都要列出。
  const rows = [third, { ...first, requires: [third.file] }, second, ...rest];
  assert.throws(() => planFromRows(rows), error => {
    assert.equal(error.code, 'FLEET_MIGRATION_REQUIREMENTS_REFUSED');
    assert.deepEqual(error.detail.checks.map(check => [check.code, check.field]),
      [['MIGRATION_ORDER', first.file], ['MIGRATION_REQUIRES_NOT_EARLIER', first.file]], JSON.stringify(error.detail));
    return true;
  });
});

// 25282558：新迁移 20261212010000 单独登记、配新探针 residentHeartbeat；旧探针 deliveryResidentRows、nodeFacts 不得因新函数体而变，
// 否则生产（旧两条已登记、函数体还没有 lastHeartbeatAt）读回旧探针为 false，与账本 true 相悖，发布在迁移前就被拒而自锁。
test('25282558：生产现状快照（旧迁移已登记、新迁移未登记）只缺新迁移一条，不因旧探针不符而拒', () => {
  const heartbeat = '20261212010000_fleet_delivery_resident_heartbeat_v1.sql';
  const plan = planOf('a'.repeat(40));
  const row = plan.find(entry => entry.file === heartbeat);
  assert.ok(row, '清单里有这条迁移');
  assert.ok(row.requires.includes('20261205203000_fleet_delivery_resident_rows_v1.sql'));
  assert.ok(row.requires.includes('20261210200000_fleet_node_facts_v1.sql'));
  const productionNow = {
    base: true,
    applied: plan.filter(row => row.file !== heartbeat).map(({ name, version, digest }) => ({ name, version, digest })),
    // 生产函数体还没有 lastHeartbeatAt：旧探针读回 true，新探针读回 false
    interfaces: Object.fromEntries(plan.map(row => [row.probe, row.file !== heartbeat])),
  };
  assert.deepEqual(missingMigrations(plan, productionNow), [heartbeat]);
  const after = { base: true, applied: plan.map(({ name, version, digest }) => ({ name, version, digest })),
    interfaces: Object.fromEntries(plan.map(row => [row.probe, true])) };
  assert.deepEqual(missingMigrations(plan, after), []);
});

// 任务 b886f783 PR-A：服务端双收节点版本串的迁移登记为必需。旧库的证据校验把 schemaVersion 2 判为 false，心跳整条被拒；
// 迁移没应用就发布，整队节点会静默掉班，所以发布闸门要核到它已应用、探针读回真。去掉登记，这两条都红。
test('b886f783 PR-A：20261212060000 登记为必需，探针读证据校验函数体；生产没应用时被点名缺，应用后不缺', () => {
  const file = '20261212060000_fleet_version_v2.sql';
  const plan = planOf('a'.repeat(40));
  const row = plan.find(entry => entry.file === file);
  assert.ok(row, '清单里有这条迁移');
  assert.equal(row.probe, 'fleetVersionV2');
  assert.ok(row.requires.includes('20261205030000_fleet_package_timestamp_v1.sql'));
  const sql = readbackSql(plan);
  const start = sql.indexOf("'fleetVersionV2', (");
  assert.ok(start >= 0);
  const probe = sql.slice(start).split(/\n'[A-Za-z]+', \(/)[0];
  assert.match(probe, /fleet_delivery_evidence_ok_v1\(jsonb\)/);
  assert.match(probe, /packageVersion/);
  assert.match(probe, /fleet_version_order_v1\(text\)/);
  assert.match(probe, /fleet_version_prefix_v1\(\)/);
  // 20261212080000、20261213120000（PR-G）与 20261213130000（PR-D）都依赖本条，本条没应用时它们也不可能已应用，所以生产现状里四条一起缺。
  const gates = '20261212080000_fleet_version_gates_v1.sql';
  const drop = '20261213120000_drop_fleet_evidence_v1_branch.sql';
  const prefix = '20261213130000_fleet_version_prefix_public_v1.sql';
  const absent = new Set([file, gates, drop, prefix]);
  const applied = plan.filter(entry => !absent.has(entry.file)).map(({ name, version, digest }) => ({ name, version, digest }));
  // 生产现状：别的迁移都在，这条（和依赖它的三条）没应用，探针读回假。缺项按清单顺序 [file, gates, drop, prefix]。
  assert.deepEqual(missingMigrations(plan, { base: true, applied, interfaces: Object.fromEntries(plan.map(entry => [entry.probe, !absent.has(entry.file)])) }), [file, gates, drop, prefix]);
  assert.deepEqual(missingMigrations(plan, { base: true, applied: plan.map(({ name, version, digest }) => ({ name, version, digest })),
    interfaces: Object.fromEntries(plan.map(entry => [entry.probe, true])) }), []);
  const notRequired = JSON.parse(readFileSync(new URL('../fleet/release-migrations-not-required.json', import.meta.url), 'utf8'));
  assert.equal(notRequired.some(entry => entry.file === file), false, '登记为必需，不再声明“不需要发布”');
});

// 任务 b886f783 PR-A2：服务端门槛切到版本比较键的迁移登记为必需，配新探针 fleetVersionGates。三个旧探针（delivery、packageTimestamp、
// previousInterfaceGate）读的函数体被这条迁移改写。生产早已应用它（PR-G 起探针只认新文本）：已应用而旧探针读回假，
// 发布会被 FLEET_MIGRATION_INTERFACE_MISMATCH 拒绝，自己把自己锁死。
test('b886f783 PR-A2：20261212080000 登记为必需；生产现状快照只缺它一条，不因旧探针不符而拒；应用后不缺', () => {
  const file = '20261212080000_fleet_version_gates_v1.sql';
  const plan = planOf('a'.repeat(40));
  const row = plan.find(entry => entry.file === file);
  assert.ok(row, '清单里有这条迁移');
  assert.equal(row.probe, 'fleetVersionGates');
  assert.ok(row.requires.includes('20261212060000_fleet_version_v2.sql'));
  // 通知标题与标签函数的补丁锚点来自 20261208010000：不登记它，A2 在生产上找不到锚点；登记了而不依赖它，顺序无保证。
  assert.ok(row.requires.includes('20261208010000_owner_notice_package_label_v1.sql'));
  const drop = '20261213120000_drop_fleet_evidence_v1_branch.sql';
  const prefixFile = '20261213130000_fleet_version_prefix_public_v1.sql';
  assert.ok(plan.findIndex(entry => entry.file === file) < plan.findIndex(entry => entry.file === drop), '排在 PR-G 之前');
  assert.ok(plan.findIndex(entry => entry.file === file) < plan.findIndex(entry => entry.file === prefixFile), '排在 20261213130000 之前');
  const ledger = entries => entries.map(({ name, version, digest }) => ({ name, version, digest }));
  // 假想的“A2 之前”的生产：别的迁移都在、函数体是旧文本。A2、PR-G 与 PR-D 读回假；三个旧探针按新文本读也读回假，所以那样的库发布会被拒。
  const gone = new Set([file, drop, prefixFile]);
  const before = { base: true, applied: ledger(plan.filter(entry => !gone.has(entry.file))),
    interfaces: Object.fromEntries(plan.map(entry => [entry.probe, !gone.has(entry.file)])) };
  assert.deepEqual(missingMigrations(plan, before), [file, drop, prefixFile]);
  // 生产现状：A2 已应用，只缺 PR-G 与 PR-D（两条都排在 A2 之后）。
  const productionNow = { base: true, applied: ledger(plan.filter(entry => entry.file !== drop && entry.file !== prefixFile)),
    interfaces: Object.fromEntries(plan.map(entry => [entry.probe, entry.file !== drop && entry.file !== prefixFile])) };
  assert.deepEqual(missingMigrations(plan, productionNow), [drop, prefixFile]);
  const after = { base: true, applied: ledger(plan), interfaces: Object.fromEntries(plan.map(entry => [entry.probe, true])) };
  assert.deepEqual(missingMigrations(plan, after), []);
  // 自锁的样子：迁移已应用，而某个旧探针读回假（旧探针只认旧文本时的情形），发布闸门整条拒。
  for (const probe of ['delivery', 'packageTimestamp', 'previousInterfaceGate']) {
    assert.ok(plan.some(entry => entry.probe === probe), probe);
    assert.throws(() => missingMigrations(plan, { ...after, interfaces: { ...after.interfaces, [probe]: false } }),
      { code: 'FLEET_MIGRATION_INTERFACE_MISMATCH' }, probe);
  }
  const notRequired = JSON.parse(readFileSync(new URL('../fleet/release-migrations-not-required.json', import.meta.url), 'utf8'));
  assert.equal(notRequired.some(entry => entry.file === file), false, '登记为必需，不再声明“不需要发布”');
});

// 任务 b886f783 PR-D：前缀的公开只读入口迁移登记为必需，配探针 fleetVersionPrefixPublic。没应用时发布端只退回 g、不出错，
// 登记是为了让发布门与迁移一致、列车对账不再报未登记。探针核私有判定、公开函数的 definer 与匿名可执行。
test('b886f783 PR-D：20261213130000 登记为必需，排在证据窗口之前；生产现状只缺它一条，应用后不缺', () => {
  const file = '20261213130000_fleet_version_prefix_public_v1.sql';
  const plan = planOf('a'.repeat(40));
  const row = plan.find(entry => entry.file === file);
  assert.ok(row, '清单里有这条迁移');
  assert.equal(row.probe, 'fleetVersionPrefixPublic');
  assert.deepEqual(row.requires, ['20261212060000_fleet_version_v2.sql']);
  assert.equal(plan[plan.indexOf(row) + 1].file, '20261213150000_fleet_evidence_window_v1.sql', '后面紧跟 b684bc4d 的证据窗口');
  const sql = readbackSql(plan);
  const start = sql.indexOf("'fleetVersionPrefixPublic', (");
  assert.ok(start >= 0);
  const probe = sql.slice(start).split(/\n'[A-Za-z]+', \(/)[0];
  assert.match(probe, /whimwren_private\.fleet_version_prefix_v1\(\)/);
  assert.match(probe, /public\.whimwren_fleet_version_prefix_v1\(\)/);
  assert.match(probe, /p\.prosecdef/);
  assert.match(probe, /has_function_privilege\('anon'/);
  const ledger = entries => entries.map(({ name, version, digest }) => ({ name, version, digest }));
  // PR-G 在 PR-D 之前且生产未应用时，缺项包含 PR-G 与 PR-D 两条。
  const dropFile = '20261213120000_drop_fleet_evidence_v1_branch.sql';
  const productionNow = { base: true, applied: ledger(plan.filter(entry => entry.file !== file && entry.file !== dropFile)),
    interfaces: Object.fromEntries(plan.map(entry => [entry.probe, entry.file !== file && entry.file !== dropFile])) };
  assert.deepEqual(missingMigrations(plan, productionNow), [dropFile, file]);
  const after = { base: true, applied: ledger(plan), interfaces: Object.fromEntries(plan.map(entry => [entry.probe, true])) };
  assert.deepEqual(missingMigrations(plan, after), []);
  assert.throws(() => missingMigrations(plan, { ...after, interfaces: { ...after.interfaces, fleetVersionPrefixPublic: false } }),
    { code: 'FLEET_MIGRATION_INTERFACE_MISMATCH' });
  const notRequired = JSON.parse(readFileSync(new URL('../fleet/release-migrations-not-required.json', import.meta.url), 'utf8'));
  assert.equal(notRequired.some(entry => entry.file === file), false, '登记为必需，不再声明“不需要发布”');
});

test('b886f783 PR-A2：fleetVersionGates 探针核十处新文本；三个旧探针只认新文本（PR-G 起）', () => {
  const sql = readbackSql(planOf('a'.repeat(40)));
  const probe = name => {
    const start = sql.indexOf(`'${name}', (`);
    assert.ok(start >= 0, name);
    return sql.slice(start).split(/\n'[A-Za-z]+', \(/)[0];
  };
  const gates = probe('fleetVersionGates');
  for (const fn of ['fleet_delivery_registry_v1(jsonb)', 'fleet_delivery_seal_v1(jsonb)', 'fleet_accept_door_v1(jsonb)',
    'fleet_previous_interface_record_v1(jsonb)', 'fleet_require_previous_interface_v1(jsonb,whimwren_private.fleet_accepted_v1)',
    'fleet_node_target_v1(uuid,uuid)', 'fleet_seals_v1(uuid,uuid)', 'fleet_previous_seal_v1(uuid,text,text)',
    'owner_request_notice_v1(whimwren_private.owner_requests_v1)']) assert.ok(gates.includes(fn), fn);
  assert.ok(gates.includes("if coalesce(whimwren_private.fleet_version_order_v1(v_parts[2]),0)>=25 then"));
  assert.ok(gates.includes('order by coalesce(whimwren_private.fleet_version_order_v1(version),0) desc limit 1;'));
  assert.ok(gates.includes('coalesce(whimwren_private.fleet_version_order_v1(prior.version),0)>=coalesce(whimwren_private.fleet_version_order_v1(p_accepted.version),0)'));
  // 通知标题的前缀在 PR-A2 写成“版本 <串>”，PR-G 并入 coalesce(标签,串)；探针只认前缀本身，两次改写前后都读回真。
  assert.ok(gates.includes("'版本 '||"));
  assert.doesNotMatch(gates, /fleet_package_(?!label)[a-z]+_v1/, '新探针不认旧版本数字函数的文本');
  // 旧探针只认新文本，不再有 or 连接的旧文本。
  const newGate = 'if coalesce(whimwren_private.fleet_version_order_v1(v_parts[2]),0)>=25 then';
  const delivery = probe('delivery');
  assert.ok(delivery.includes(newGate), 'delivery');
  assert.doesNotMatch(delivery, /fleet_package_(?!label)[a-z]+_v1/, 'delivery 不认旧文本');
  const newPrevious = 'order by coalesce(whimwren_private.fleet_version_order_v1(version),0) desc limit 1;';
  for (const name of ['previousInterfaceGate', 'packageTimestamp']) {
    assert.ok(probe(name).includes(newPrevious), name);
    assert.doesNotMatch(probe(name), /fleet_package_[a-z]+_v1\(version\)|order by version desc limit 1;/, `${name} 不认旧文本`);
  }
  // 其余探针不碰这两处文本（只改上面三个旧探针）。
  for (const name of ['train', 'landing', 'pendingDelivery', 'fleetVersionV2']) {
    assert.equal(probe(name).includes(newPrevious) || probe(name).includes(newGate), false, name);
  }
});

// 任务 b886f783 PR-A2：A2 迁移用补丁助手改 20261208010000 建的 fleet_package_label_v1 与重建的 owner_request_notice_v1，
// 所以 20261208010000 必须登记（发布清单覆盖测试把它判为“被登记项的锚点所需”，声明“不需要发布”也不行）。
// 它的探针只读各次补丁之外的文本：A2 与 PR-G 应用前后读回都真，否则发布会被自己的迁移锁死。
test('b886f783 PR-A2：20261208010000 登记为必需，排在 A2 之前；探针不含 A2 与 PR-G 改掉的文本；A2 与 PR-G 缺时读回仍真', () => {
  const file = '20261208010000_owner_notice_package_label_v1.sql';
  const gates = '20261212080000_fleet_version_gates_v1.sql';
  const drop = '20261213120000_drop_fleet_evidence_v1_branch.sql';
  const plan = planOf('a'.repeat(40));
  const row = plan.find(entry => entry.file === file);
  assert.ok(row, '清单里有这条迁移');
  assert.equal(row.probe, 'ownerNoticePackageLabel');
  assert.ok(row.requires.includes('20261205030000_fleet_package_timestamp_v1.sql'), '标签函数调旧版本数字函数');
  assert.ok(row.requires.includes('20261206100000_owner_request_notify_v1.sql'), '重建的是它建的 owner_request_notice_v1');
  assert.ok(plan.findIndex(entry => entry.file === file) < plan.findIndex(entry => entry.file === gates));
  const sql = readbackSql(plan);
  const start = sql.indexOf("'ownerNoticePackageLabel', (");
  assert.ok(start >= 0);
  const probe = sql.slice(start).split(/\n'[A-Za-z]+', \(/)[0];
  assert.match(probe, /fleet_package_label_v1\(text\)/);
  assert.match(probe, /owner_request_notice_v1\(whimwren_private\.owner_requests_v1\)/);
  // 探针不含 A2 换掉的文本（标签函数开头的 case 判断）与 A2 新写的文本；通知里 coalesce 那一句在 A2 之后仍原样留在 else 分支，所以前后都认。
  assert.doesNotMatch(probe, /fleet_package_[a-z]+_v1\(p_version\)=0/);
  assert.doesNotMatch(probe, /fleet_version_order_v1|'版本 '/);
  assert.doesNotMatch(probe, /'通用/, 'PR-G 去掉了通知里的旧前缀，探针不能再认它');
  const ledger = entries => entries.map(({ name, version, digest }) => ({ name, version, digest }));
  const gone = new Set([gates, drop]);
  const productionNow = { base: true, applied: ledger(plan.filter(entry => !gone.has(entry.file))),
    interfaces: Object.fromEntries(plan.map(entry => [entry.probe, !gone.has(entry.file)])) };
  assert.deepEqual(missingMigrations(plan, productionNow), [gates, drop]);
  assert.throws(() => missingMigrations(plan, { ...productionNow, interfaces: { ...productionNow.interfaces, [row.probe]: false } }),
    { code: 'FLEET_MIGRATION_INTERFACE_MISMATCH' });
  const notRequired = JSON.parse(readFileSync(new URL('../fleet/release-migrations-not-required.json', import.meta.url), 'utf8'));
  assert.equal(notRequired.some(entry => entry.file === file), false, '登记为必需，不再声明“不需要发布”');
});

// 任务 b886f783 PR-G：删证据 schemaVersion 1 接受分支与旧版本数字函数的迁移登记为必需，配新探针 fleetEvidenceCleanup。
// 旧库的证据校验仍收 v1，节点端已不再发 v1 却不影响旧库；迁移没应用就发布，旧版本数字函数还在、读回假，闸门点名缺它。
// 它的补丁锚点来自 20261212060000 与 20261212080000，所以必须依赖这两条。
test('b886f783 PR-G：20261213120000 登记为必需、排在 PR-D 条目之前；探针读新文本与旧函数已 drop；生产现状只缺它一条；应用后不缺', () => {
  const file = '20261213120000_drop_fleet_evidence_v1_branch.sql';
  const plan = planOf('a'.repeat(40));
  const row = plan.find(entry => entry.file === file);
  assert.ok(row, '清单里有这条迁移');
  assert.equal(row.probe, 'fleetEvidenceCleanup');
  assert.deepEqual(row.requires, ['20261212060000_fleet_version_v2.sql', '20261212080000_fleet_version_gates_v1.sql']);
  assert.equal(plan[plan.indexOf(row) + 1].file, '20261213130000_fleet_version_prefix_public_v1.sql', '紧挨在 PR-D 的前缀入口之前');
  const sql = readbackSql(plan);
  const start = sql.indexOf("'fleetEvidenceCleanup', (");
  assert.ok(start >= 0);
  const probe = sql.slice(start).split(/\n'[A-Za-z]+', \(/)[0];
  assert.match(probe, /fleet_delivery_evidence_ok_v1\(jsonb\)/);
  assert.ok(probe.includes("if e->'schemaVersion' is distinct from '2'::jsonb then return false; end if;"));
  assert.ok(probe.includes("fleet_node_package_at_v1(uuid,uuid,uuid)"));
  assert.ok(probe.includes("whimwren_private.fleet_version_order_v1(e.evidence->>'packageVersion')::text as held_order,"));
  assert.ok(probe.includes("ci_train_fleet_v1(uuid,uuid)"));
  assert.ok(probe.includes("'版本 '||coalesce(whimwren_private.fleet_package_label_v1(p.parts[2]),p.parts[2])"));
  // 旧函数已 drop：新名与旧名两处都不存在才为真（B5b 扩展期新旧名并存）。
  assert.ok(probe.includes("to_regprocedure('whimwren_private.fleet_package_generation_v1(text)') is null"));
  assert.ok(probe.includes("to_regprocedure('whimwren_private.fleet_package_version_v1(numeric)') is null"));
  const ledger = entries => entries.map(({ name, version, digest }) => ({ name, version, digest }));
  // 生产现状：别的迁移都在、旧函数还在。新探针读回假，其余探针（含读过旧函数的 packageTimestamp）读回真，只缺这一条。
  const productionNow = { base: true, applied: ledger(plan.filter(entry => entry.file !== file)),
    interfaces: Object.fromEntries(plan.map(entry => [entry.probe, entry.file !== file])) };
  assert.deepEqual(missingMigrations(plan, productionNow), [file]);
  const after = { base: true, applied: ledger(plan), interfaces: Object.fromEntries(plan.map(entry => [entry.probe, true])) };
  assert.deepEqual(missingMigrations(plan, after), []);
  // 自锁的样子：迁移已应用，而读过旧函数的探针读回假，发布闸门整条拒。packageTimestamp 不再读已 drop 的函数。
  assert.throws(() => missingMigrations(plan, { ...after, interfaces: { ...after.interfaces, packageTimestamp: false } }),
    { code: 'FLEET_MIGRATION_INTERFACE_MISMATCH' });
  // 旧探针里不再有对已 drop 函数的依赖。
  for (const name of ['packageTimestamp', 'fleetVersionV2', 'fleetVersionGates', 'ownerNoticePackageLabel', 'trainFleetPackage']) {
    const at = sql.indexOf(`'${name}', (`);
    if (at < 0) continue;
    const text = sql.slice(at).split(/\n'[A-Za-z]+', \(/)[0];
    assert.doesNotMatch(text, /fleet_package_(?!label)[a-z]+_v1/, `${name} 不读已 drop 的函数`);
  }
  const notRequired = JSON.parse(readFileSync(new URL('../fleet/release-migrations-not-required.json', import.meta.url), 'utf8'));
  assert.equal(notRequired.some(entry => entry.file === file), false, '登记为必需，不再声明“不需要发布”');
});

test('25282558：只有 residentHeartbeat 探针检 lastHeartbeatAt，旧探针原样', () => {
  const sql = readbackSql(planOf('a'.repeat(40)));
  const probe = name => {
    const start = sql.indexOf(`'${name}', (`);
    assert.ok(start >= 0, name);
    return sql.slice(start).split(/\n'[A-Za-z]+', \(/)[0];
  };
  assert.doesNotMatch(probe('deliveryResidentRows'), /lastHeartbeatAt/);
  assert.doesNotMatch(probe('nodeFacts'), /lastHeartbeatAt/);
  assert.match(probe('residentHeartbeat'), /lastHeartbeatAt/);
  assert.match(probe('residentHeartbeat'), /'facts',case when f\.node_id is null/);
});

// task b886f783 PR-B：节点从这一版起心跳证据发 schemaVersion 2，旧服务端（没有 *_fleet_version_v2.sql）会按 fleet_delivery_evidence_invalid
// 拒收整条心跳。发布门的必需迁移登记与探针由 PR-A 自己带；PR-B 只守一条：树里必须已有这条迁移，PR-B 才合得进去。
const FLEET_VERSION_MIGRATION = /^[0-9]{14}_fleet_version_v2\.sql$/;
test('b886f783：树里必须存在 *_fleet_version_v2.sql（PR-A 的迁移），否则节点发 schemaVersion 2 的这一版不得合入', () => {
  const dir = new URL(`${cloudPathOnDisk(fileURLToPath(root), 'apps/whimwren-cloud/supabase/migrations')}/`, root);
  const found = readdirSync(dir).filter(file => FLEET_VERSION_MIGRATION.test(file));
  assert.equal(found.length, 1, `树里没有 PR-A 的 *_fleet_version_v2.sql：先合 PR-A，再合这一版（现有：${found.join(',') || '无'}）`);
});

// PLAN-9a53e7c8 §四 case 8 (r3's shape): the admission's reads are reads. A look that drops is asked again, and FLEET_RELEASE_GITHUB_UNREADABLE
// ends the admission only when the 600 s backoff budget is spent. GitHub here is this fixture's command under publish.mjs's own gh()
// (prepareCommit's reconcile, no deps.release and no deps.admitRelease), so the refusing layer is the product's, and `retry` is
// publish-fixtures' fake wait recorder: nothing sleeps.
async function admissionWorld(t, drops) {
  const w = await prepWorld(t, { version: 'g000025', released: false, spawnGh: false });
  const repo = `repos/${DEFAULT_REPO}`, commit = w.source.commit, tree = 'e'.repeat(40), second = 'b'.repeat(40);
  const asked = [];
  let dropped = 0;
  // the admission's own routes answer as GitHub does; any other route is a definite refusal, so the run stops there at once
  const admissionRoute = route => route === `${repo}/git/ref/heads/main` || route.startsWith(`${repo}/rules/branches/main?`)
    || route.includes('/check-runs?') || new RegExp(`^${repo}/commits/[0-9a-f]{40}$`).test(route);
  const ghCommand = Object.assign(args => {
    const route = args[1] ?? '';
    asked.push(route);
    if (admissionRoute(route) && (drops === Infinity || dropped < drops)) {
      dropped++;
      return { status: 1, stdout: '', stderr: 'unexpected EOF' };
    }
    const reply = value => ({ status: 0, stdout: JSON.stringify(value), stderr: '' });
    if (route === `${repo}/git/ref/heads/main`) return reply({ ref: 'refs/heads/main', object: { type: 'commit', sha: commit } });
    if (route === `${repo}/compare/main...${commit}`) return reply({ status: 'identical' });
    if (route === `${repo}/commits/${commit}`) return reply({ sha: commit, parents: [{ sha: 'a'.repeat(40) }, { sha: second }],
      commit: { tree: { sha: tree }, committer: { date: '2026-11-27T01:00:00Z' } } });
    if (route === `${repo}/commits/${second}`) return reply({ sha: second, commit: { tree: { sha: tree } } });
    if (route.startsWith(`${repo}/rules/branches/main?`)) return reply(rules);
    if (route.includes('/check-runs?')) {
      const name = new URLSearchParams(route.split('?')[1]).get('check_name');
      return reply({ total_count: 1, check_runs: [{ name, id: 1, app: { id: 15368 }, head_sha: commit,
        started_at: '2026-11-27T00:30:00Z', status: 'completed', conclusion: 'success' }] });
    }
    // the release workflow's own runs: a definite refusal, so the run stops there at once instead of polling
    if (route.startsWith(`${repo}/actions/`)) return { status: 1, stdout: '', stderr: 'HTTP 422: fake refusal' };
    // everything else prepare asks (Release views, uploads, downloads, the commit) is the fixture's fake gh
    return w.gh(args);
  }, { retry: w.retry });
  const outcome = await prepareCommit({ commit, dir: w.build, out: w.out, images: [w.image], index: w.index, ghCommand, deps: { ...w.deps } })
    .then(result => result, error => error);
  return { w, asked, outcome, repo };
}

test('release admission reads GitHub again when a read drops; FLEET_RELEASE_GITHUB_UNREADABLE only after the backoff budget', async t => {
  // two dropped reads of main's ref: the admission goes on instead of refusing at the first one
  const once = await admissionWorld(t, 2);
  const refReads = once.asked.filter(route => route === `${once.repo}/git/ref/heads/main`).length;
  const admission = once.outcome?.rings?.admission ?? {};
  assert.ok(refReads >= 3, `main's ref was asked again after it dropped: ${refReads} reads, admission ${JSON.stringify(admission)}`);
  assert.notEqual(admission.code, 'FLEET_RELEASE_GITHUB_UNREADABLE', `the admission stopped at the dropped read: ${JSON.stringify(admission)}`);
  // reads that never answer are FLEET_RELEASE_GITHUB_UNREADABLE, but only after the 600 s budget, no single wait over 64 s
  const dead = await admissionWorld(t, Infinity);
  // the admission's own refusal, wherever the run surfaces it: the admission ring when the join reached its rings, the run's own error
  // (the same code, no rings) when it did not
  const refused = dead.outcome?.rings?.admission ?? dead.outcome ?? {};
  assert.equal(refused.code, 'FLEET_RELEASE_GITHUB_UNREADABLE',
    JSON.stringify({ code: dead.outcome?.code, detail: dead.outcome?.detail, rings: dead.outcome?.rings, asked: dead.asked.slice(-4) }));
  const waits = dead.w.retry.waits;
  const total = waits.reduce((sum, ms) => sum + ms, 0);
  assert.ok(total >= 600_000, `waited ${total} ms before refusing, not the 600 s budget`);
  assert.ok(waits.every(ms => ms <= 64_000), `no wait longer than 64 s: ${JSON.stringify(waits)}`);
});

// 任务 9d29171f（D:/w/tmp/PLAN-9d29171f-20261210.md 问题 3、问题 4）：发布准入链的合并判定逐项收集、一次报全；顶层码不变，
// 每项不符一行挂在 detail.checks；过时与篡改只在能从现场分开的两处（exact 准入、运行回读的头）分类，分类读失败不改拒绝。
const admissionCli = fileURLToPath(new URL('../fleet/release-admission.mjs', import.meta.url));
const runAdmissionCli = overrides => {
  const base = Object.fromEntries(['SystemRoot', 'SYSTEMROOT', 'PATH', 'Path'].filter(key => process.env[key] !== undefined)
    .map(key => [key, process.env[key]]));
  const env = { ...base, GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/main', EXPECTED_RELEASE_SHA: 'a'.repeat(40),
    GITHUB_SHA: 'a'.repeat(40), GITHUB_ACTOR: 'tdoljyj', GITHUB_TRIGGERING_ACTOR: 'tdoljyj', GITHUB_RUN_ATTEMPT: '1',
    GITHUB_REPOSITORY: DEFAULT_REPO, GH_TOKEN: '', ...overrides };
  return spawnSync(process.execPath, [admissionCli], { env, encoding: 'utf8' });
};
const cliRefusal = result => {
  const line = result.stderr.trim().split(/\r?\n/)[0];
  const space = line.indexOf(' ');
  return { code: line.slice(0, space), detail: JSON.parse(line.slice(space + 1)) };
};

test('9d29171f：运行内准入 CLI 身份多项不符时一次报全，token 只记有无', () => {
  const result = runAdmissionCli({ GITHUB_SHA: 'b'.repeat(40), GITHUB_TRIGGERING_ACTOR: 'someone-else', GITHUB_RUN_ATTEMPT: '2', GH_TOKEN: '' });
  assert.notEqual(result.status, 0, result.stderr);
  assert.match(result.stderr, /^FLEET_RELEASE_WORKFLOW_SUBJECT_REFUSED /);
  const { detail } = cliRefusal(result);
  assert.deepEqual(detail?.checks?.map(row => row.field), ['GITHUB_SHA', 'GITHUB_TRIGGERING_ACTOR', 'GITHUB_RUN_ATTEMPT', 'GH_TOKEN'], result.stderr);
  assert.deepEqual(detail.checks[0], { code: 'FLEET_RELEASE_WORKFLOW_SUBJECT_REFUSED', field: 'GITHUB_SHA', actual: 'b'.repeat(40), expected: 'a'.repeat(40) });
  assert.deepEqual([detail.checks[3].actual, detail.checks[3].expected], ['missing', 'set']);
});

test('9d29171f：运行内准入 CLI 拒绝时 stderr 不带 token 本身', () => {
  const sentinel = 'ghs_9d29171fSentinelTokenValue';
  const result = runAdmissionCli({ GH_TOKEN: sentinel, GITHUB_RUN_ATTEMPT: '2', GITHUB_ACTOR: 'someone-else' });
  assert.notEqual(result.status, 0, result.stderr);
  assert.match(result.stderr, /^FLEET_RELEASE_WORKFLOW_SUBJECT_REFUSED /);
  assert.ok(!result.stderr.includes(sentinel), result.stderr);
  assert.ok(!result.stdout.includes(sentinel));
});

test('9d29171f：exact 准入时 main 前进与改写可分，分类写进 detail.status，码仍是 MAIN_CHANGED', async t => {
  for (const [mainStatus, status] of [[undefined, 'behind'], ['diverged', 'diverged']]) await t.test(status, async t => {
    const w = await fixture(t, { applied: files, wrongTip: true, ...(mainStatus ? { mainStatus } : {}) });
    await assert.rejects(w.admit(), { code: 'FLEET_RELEASE_MAIN_CHANGED', detail: { expected: w.commit, actual: '0'.repeat(40), status } });
    assert.ok(w.requests.includes(`repos/${DEFAULT_REPO}/compare/main...${w.commit}`), JSON.stringify(w.requests));
  });
});

test('9d29171f：运行主体多项不符时一次报全，头是候选的后代记为 main 前进（过时）', async t => {
  const other = 'c'.repeat(40);
  const readRun = (run, _read, reply) => reply({ ...run, head_sha: other, triggering_actor: { login: 'someone-else' } });
  const ahead = await fixture(t, { applied: files, readRun, headRelation: 'ahead' });
  await assert.rejects(ahead.prepare(), { code: 'FLEET_MIGRATION_RUN_SUBJECT_CHANGED', detail: { id: 1, checks: [
    { code: 'FLEET_RELEASE_MAIN_ADVANCED', field: 'head_sha', actual: other, expected: ahead.commit, relation: 'ahead' },
    { code: 'FLEET_MIGRATION_RUN_SUBJECT_CHANGED', field: 'triggering_actor.login', actual: 'someone-else', expected: 'tdoljyj' }] } });
  assert.deepEqual(ahead.runReads, Array(13).fill(1), '就绪窗口内的重试不变');
  assert.ok(ahead.requests.includes(`repos/${DEFAULT_REPO}/compare/${ahead.commit}...${other}`), JSON.stringify(ahead.requests));
  await ahead.noRelease();
  const diverged = await fixture(t, { applied: files, readRun, headRelation: 'diverged' });
  await assert.rejects(diverged.prepare(), error => {
    assert.equal(error.code, 'FLEET_MIGRATION_RUN_SUBJECT_CHANGED');
    assert.deepEqual(error.detail.checks.map(row => [row.code, row.field, row.relation]),
      [['FLEET_MIGRATION_RUN_HEAD_CHANGED', 'head_sha', 'diverged'], ['FLEET_MIGRATION_RUN_SUBJECT_CHANGED', 'triggering_actor.login', undefined]]);
    return true;
  });
  // 分类读失败（fixture 未配 compare 路由）只是不分类：relation 为 null，拒绝码不变。
  const unread = await fixture(t, { applied: files, readRun });
  await assert.rejects(unread.prepare(), error => {
    assert.equal(error.code, 'FLEET_MIGRATION_RUN_SUBJECT_CHANGED');
    assert.ok(error.detail.checks.length >= 2, JSON.stringify(error.detail));
    assert.deepEqual(error.detail.checks[0], { code: 'FLEET_MIGRATION_RUN_HEAD_CHANGED', field: 'head_sha', actual: other, expected: unread.commit, relation: null });
    return true;
  });
  await unread.noRelease();
});

test('9d29171f：迁移回读的提交与运行号同时不符时一次报全', async t => {
  const w = await fixture(t, { badReadback: 'subject' });
  await assert.rejects(w.prepare(), error => {
    assert.equal(error.code, 'FLEET_MIGRATION_READBACK_REFUSED');
    assert.equal(error.detail?.id, 2, JSON.stringify(error.detail));
    assert.deepEqual(error.detail.checks?.map(row => row.field), ['commit', 'runId'], JSON.stringify(error.detail));
    assert.deepEqual(error.detail.checks[1], { code: 'FLEET_MIGRATION_READBACK_REFUSED', field: 'runId', actual: '999', expected: '2' });
    return true;
  });
  await w.noRelease();
});

test('9d29171f：publish 准入回执三项都不符时一次报全', async t => {
  const w = await prepWorld(t, { version: 'g000025', released: false, spawnGh: false });
  const ghCommand = args => args[1]?.includes('/compare/main...')
    ? { status: 0, stdout: JSON.stringify({ status: 'identical' }) } : w.gh(args);
  const error = await prepareCommit({ commit: w.source.commit, dir: w.build, out: w.out, images: [w.image], index: w.index, ghCommand,
    deps: { ...w.deps, admitRelease: async () => ({ status: 'FAIL', repository: 'x/y', commit: '0'.repeat(40) }) } }).then(() => null, e => e);
  const refused = error?.rings?.admission ?? error;
  assert.equal(refused?.code, 'FLEET_RELEASE_ADMISSION_REFUSED', JSON.stringify({ code: error?.code, rings: error?.rings }));
  assert.deepEqual(refused.detail?.checks?.map(row => [row.field, row.actual, row.expected]),
    [['status', 'FAIL', 'PASS'], ['repository', 'x/y', DEFAULT_REPO], ['commit', '0'.repeat(40), w.source.commit]], JSON.stringify(refused));
});

// 任务 b684bc4d：回岗证据窗口迁移登记为必需，配探针 fleetEvidenceWindow。没应用时旧库三处证据窗口硬写 5 分钟，回岗与维护准入会空等或误拒。
// 探针读窗口函数的函数体是 20 分钟（不直接调用，旧库没有该函数）、主函数与 inline 版都读它、窗口函数不对任何角色开放。
test('b684bc4d：20261213150000 登记为必需；生产现状只缺它一条，应用后不缺', () => {
  const file = '20261213150000_fleet_evidence_window_v1.sql';
  const plan = planOf('a'.repeat(40));
  const row = plan.find(entry => entry.file === file);
  assert.ok(row, '清单里有这条迁移');
  assert.equal(row.probe, 'fleetEvidenceWindow');
  assert.deepEqual(row.requires, ['20261130150000_train_executor_v1.sql']);
  const sql = readbackSql(plan);
  const start = sql.indexOf("'fleetEvidenceWindow', (");
  assert.ok(start >= 0);
  const probe = sql.slice(start).split(/\n'[A-Za-z]+', \(/)[0];
  assert.match(probe, /fleet_evidence_max_age_v1\(\)/);
  assert.ok(probe.includes("select interval '20 minutes'"));
  assert.ok(probe.includes('statement_timestamp()-whimwren_private.fleet_evidence_max_age_v1()'));
  assert.ok(probe.includes('clock_timestamp()-whimwren_private.fleet_evidence_max_age_v1()'));
  assert.match(probe, /has_function_privilege\(r\.oid, p\.oid, 'EXECUTE'\)/, '窗口函数不对任何角色开放');
  const ledger = entries => entries.map(({ name, version, digest }) => ({ name, version, digest }));
  const productionNow = { base: true, applied: ledger(plan.filter(entry => entry.file !== file)),
    interfaces: Object.fromEntries(plan.map(entry => [entry.probe, entry.file !== file])) };
  assert.deepEqual(missingMigrations(plan, productionNow), [file]);
  const after = { base: true, applied: ledger(plan), interfaces: Object.fromEntries(plan.map(entry => [entry.probe, true])) };
  assert.deepEqual(missingMigrations(plan, after), []);
  assert.throws(() => missingMigrations(plan, { ...after, interfaces: { ...after.interfaces, fleetEvidenceWindow: false } }),
    { code: 'FLEET_MIGRATION_INTERFACE_MISMATCH' });
  const notRequired = JSON.parse(readFileSync(new URL('../fleet/release-migrations-not-required.json', import.meta.url), 'utf8'));
  assert.equal(notRequired.some(entry => entry.file === file), false, '登记为必需，不再声明“不需要发布”');
});

// Whimwren 改名：节点和发布端只写 whimwren.independent-ci.* 合约名，只认旧名的库收不下，所以两名都认的那条迁移登记为必需。
// 它把旧函数体存进 20261224236000 建的备份表，那条也一起登记。
test('20261225020000 登记为必需，排在清单末尾，依赖 20261224236000；没应用就报缺，心跳探针不靠它', () => {
  const file = '20261225020000_whimwren_b8_ci_contract_ids_dual_v1.sql';
  const earlier = '20261224236000_whimwren_b8_fn14_contract_ids_v1.sql';
  const plan = planOf('a'.repeat(40));
  assert.deepEqual(plan.slice(-2).map(row => [row.file, row.probe]), [[earlier, 'nodeProfileId'], [file, 'ciContractIds']]);
  assert.ok(plan.at(-1).requires.includes(earlier));
  const sql = readbackSql(plan);
  const probeOf = name => sql.slice(sql.indexOf(`'${name}', (`)).split(/\n'[A-Za-z]+', \(/)[0];
  for (const id of ['fleet-facts/1', 'publication-identity/1', 'job/3', 'fleet-node-acceptance-request/1'])
    assert.ok(probeOf('ciContractIds').includes(`'whimwren.independent-ci.${id}'`), id);
  assert.doesNotMatch(probeOf('nodeFacts'), /whimwren\.independent-ci/);
  const ledger = entries => entries.map(({ name, version, digest }) => ({ name, version, digest }));
  const interfaces = missing => Object.fromEntries(plan.map(entry => [entry.probe, !missing.includes(entry.file)]));
  for (const missing of [[], [file], [earlier, file]])
    assert.deepEqual(missingMigrations(plan, { base: true, applied: ledger(plan.filter(entry => !missing.includes(entry.file))), interfaces: interfaces(missing) }), missing);
});

// 库对象改名：探针只认新名，不再配旧名一支。
test('探针只认新名：每个对象名直接写新名，不配备用名', () => {
  const sql = readbackSql(planOf('a'.repeat(40)));
  assert.match(sql, /to_regprocedure\('whimwren_private\.release_door_v1\(jsonb\)'\)/);
  assert.match(sql, /to_regclass\('whimwren_private\.ci_train_batches_v2'\)/);
  assert.match(sql, /to_regtype\('whimwren_private\.fleet_accepted_v1'\)/);
  assert.match(sql, /to_regprocedure\('public\.whimwren_ci_connection_renew_v1\(jsonb\)'\)/);
  assert.doesNotMatch(sql, /coalesce\(to_reg/);
  assert.match(sql, /strpos\(p\.prosrc, \$probe\$declare fresh jsonb:=whimwren_private\.fleet_delivery_registry_v1\(c\);\$probe\$\) > 0/);
  assert.match(sql, /strpos\(p\.prosrc, \$probe\$'generation'\$probe\$\) = 0/);
});

// B5 (the app's move): the plan reads each migration from the app directory the commit has, the new one first, and is the same plan
// either way (file names, digests); with neither directory the read error is the old path's, as before the move.
test('B5：迁移从提交里实际有的应用目录读，新目录优先；两种布局得出同一份计划', () => {
  const manifest = 'work/independent-ci-resident-v1/rollout/fleet/release-migrations.json';
  const real = planOf('a'.repeat(40));
  const bytesOf = new Map(real.map(row => [row.file, readFileSync(new URL(`${cloudPathOnDisk(fileURLToPath(root), 'apps/whimwren-cloud/supabase/migrations')}/${row.file}`, root))]));
  for (const dir of CLOUD_APP_DIRS) {
    const asked = [];
    const plan = releaseRequirements('a'.repeat(40), file => {
      asked.push(file);
      if (file === manifest) return readFileSync(new URL(file, root));
      const prefix = `${dir}/supabase/migrations/`;
      if (!file.startsWith(prefix)) throw Object.assign(new Error(`fatal: path '${file}' does not exist`), { status: 128 });
      return bytesOf.get(file.slice(prefix.length));
    });
    assert.deepEqual(plan, real, dir);
    assert.ok(asked.includes(`apps/whimwren-cloud/supabase/migrations/${real[0].file}`), 'the new directory is tried first');
  }
  assert.throws(() => releaseRequirements('a'.repeat(40), file => {
    if (file === manifest) return readFileSync(new URL(file, root));
    throw new Error(`missing ${file}`);
  }), { message: `missing apps/clued-cloud/supabase/migrations/${real[0].file}` });
});
