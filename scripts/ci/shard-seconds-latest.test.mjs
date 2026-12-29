// Block G1 (task 1c677eab): the shard seconds of one run come from the latest all-green staging run of the sharded required
// tests, not from a hand-made table. These tests use a fake fetchImpl (no network): the runs list, the jobs of one run, the
// job logs, the table writeShardSeconds reads out of them and the merge over the checked-in table. An aid that fails only
// does nothing: every failure here must give { table: null } and never throw.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { packShards, planShards, readShardSeconds, SHARD_SECONDS_PATH, shardSecondsFileFromEnv } from './ci-required-selection.mjs';
import { latestShardSeconds } from './shard-seconds-latest.mjs';

const log = () => {};

// One fake response: ok by status, and both readers, as the callers use either.
const response = ({ status = 200, json, body } = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => (json !== undefined ? json : JSON.parse(body ?? '')),
  text: async () => (body !== undefined ? body : JSON.stringify(json ?? '')),
});

// [url fragment, response]. The first fragment the URL contains wins; an unknown URL is a test error, not a 404.
const fetchOf = (routes) => {
  const calls = [];
  return {
    calls,
    fetchImpl: async (url) => {
      const asked = String(url);
      calls.push(asked);
      const hit = routes.find(([needle]) => asked.includes(needle));
      if (!hit) throw new Error(`unexpected request: ${asked}`);
      return hit[1];
    },
  };
};

const ask = (fetchImpl, baseTable) => latestShardSeconds({
  repo: 'whimwren/whimwren', workflow: 'whimwren-required-tests.yml', token: 'secret-token', fetchImpl, baseTable, log,
});

const runsOf = (branch) => `/actions/workflows/whimwren-required-tests.yml/runs?branch=${branch}&event=push&status=success&per_page=10`;
const RUNS = runsOf('clued-train/staging');
// B7-1b rename window: the module reads the newest all-green run of both the old and the new staging branch.
const NEW_RUNS = runsOf('whimwren-train/staging');
const noRuns = () => response({ json: { workflow_runs: [] } });

test('最近一次全绿运行：分片作业有 failure 的那条跳过，取下一条；日志算出的键覆盖仓库表，其余键留下', async () => {
  const routes = [
    [RUNS, response({ json: { workflow_runs: [
      { id: 200, created_at: '2026-12-02T10:00:00Z' },
      { id: 100, created_at: '2026-12-01T10:00:00Z' },
    ] } })],
    [NEW_RUNS, noRuns()],
    ['/actions/runs/200/jobs', response({ json: { jobs: [
      { id: 31, name: 'migration-verify-shard-1-of-4', conclusion: 'success' },
      { id: 32, name: 'migration-verify-shard-2-of-4', conclusion: 'failure' },
    ] } })],
    ['/actions/runs/100/jobs', response({ json: { jobs: [
      { id: 21, name: 'whimwren-cloud-tests-shard-1-of-2', conclusion: 'success' },
      { id: 22, name: 'whimwren-cloud-tests-shard-2-of-2', conclusion: 'success' },
    ] } })],
    ['/actions/jobs/21/logs', response({ body: '2026-12-01T10:01:00.0000000Z whimwren-cloud-tests: file-seconds '
      + '{"apps/whimwren-cloud/tests/a.test.mjs":30,"apps/whimwren-cloud/tests/b.test.mjs":12} metronome null\n' })],
    ['/actions/jobs/22/logs', response({ body: '2026-12-01T10:02:00.0000000Z whimwren-cloud-tests: whole-seconds '
      + '{"whimwren-cloud (apps/whimwren-cloud) node scripts/run-tests.mjs --test {unit-concurrency} {unit-tests}":45}\n' })],
  ];
  const { fetchImpl, calls } = fetchOf(routes);
  const base = { 'apps/whimwren-cloud/tests/a.test.mjs': 3, 'scripts/ci/kept.test.mjs': 30 };
  const { table, reason } = await ask(fetchImpl, base);
  assert.ok(table, reason);
  assert.match(reason, /100/, 'taken run 100 (run 200 has a failed shard job)');
  assert.equal(table['apps/whimwren-cloud/tests/a.test.mjs'], 30, 'the measured value wins over the repository table');
  assert.equal(table['apps/whimwren-cloud/tests/b.test.mjs'], 12);
  assert.equal(table['whimwren-cloud (apps/whimwren-cloud) node scripts/run-tests.mjs --test {unit-concurrency} {unit-tests}'], 45);
  assert.equal(table['scripts/ci/kept.test.mjs'], 30, 'the repository table keeps its other keys');
  assert.ok(!calls.some((url) => url.includes('/actions/jobs/31/logs')), 'no log of the run with a failed shard job');
});

// B7-1b rename window: the runs list is read from both staging branch names, explicitly enumerated (the old
// clued-train/staging and the new whimwren-train/staging). A run of another suffix (staging.tmp) is neither asked for nor taken.
test('改名窗口：新旧暂存分支的运行都读并合并；别的后缀（staging.tmp）不问也不取', async () => {
  const decoy = runsOf('whimwren-train/staging.tmp');
  const routes = [
    [RUNS, response({ json: { workflow_runs: [{ id: 100, created_at: '2026-12-01T10:00:00Z', head_branch: 'clued-train/staging' }] } })],
    [NEW_RUNS, response({ json: { workflow_runs: [
      { id: 200, created_at: '2026-12-02T10:00:00Z', head_branch: 'whimwren-train/staging' },
      { id: 300, created_at: '2026-12-03T10:00:00Z', head_branch: 'whimwren-train/staging.tmp' },
    ] } })],
    [decoy, response({ json: { workflow_runs: [{ id: 400, created_at: '2026-12-04T10:00:00Z', head_branch: 'whimwren-train/staging.tmp' }] } })],
    ['/actions/runs/200/jobs', response({ json: { jobs: [{ id: 21, name: 'ci-suites-shard-1-of-4', conclusion: 'success' }] } })],
    ['/actions/jobs/21/logs', response({ body: 'ci-suites: file-seconds {"apps/whimwren-cloud/tests/a.test.mjs":30} metronome null\n' })],
  ];
  const { fetchImpl, calls } = fetchOf(routes);
  const { table, reason } = await ask(fetchImpl, { 'scripts/ci/kept.test.mjs': 30 });
  assert.ok(table, reason);
  assert.match(reason, /200/, 'taken run 200 on the new branch');
  assert.equal(table['apps/whimwren-cloud/tests/a.test.mjs'], 30);
  assert.equal(table['scripts/ci/kept.test.mjs'], 30);
  assert.deepEqual(calls.filter((url) => url.includes('/runs?')).map((url) => new URL(url).searchParams.get('branch')),
    ['clued-train/staging', 'whimwren-train/staging'], 'only the two enumerated branches are asked for');
  assert.ok(!calls.some((url) => url.includes('staging.tmp')), 'no .tmp request');
  assert.ok(!calls.some((url) => url.includes('/actions/runs/300/')), 'a .tmp run is never read');
});

test('装箱均衡：偏斜时长装 4 片，最长片等于最大单元（900 秒独占一片），各片并集等于全集且互不相交', () => {
  const weights = { 't/huge.test.mjs': 900, 't/a.test.mjs': 300, 't/b.test.mjs': 220, 't/c.test.mjs': 180, 't/d.test.mjs': 150,
    't/e.test.mjs': 120, 't/f.test.mjs': 90, 't/g.test.mjs': 60, 't/h.test.mjs': 30 };
  const units = packedUnits(weights, 4);
  const loads = shardLoads(units, 4, weights);
  const sum = Object.values(weights).reduce((a, b) => a + b, 0);
  const heaviest = Math.max(...Object.values(weights));
  assert.equal(Math.max(...loads), heaviest, `shards ${loads}: a unit never splits, so the heaviest unit is the floor`);
  assert.ok(Math.max(...loads) <= Math.max(1.15 * (sum / 4), heaviest), `shards ${loads}, mean ${sum / 4}`);
  assertEveryUnitOnce(units, Object.keys(weights));
});

test('装箱均衡：能均衡的偏斜时长装 4 片，最长片不超平均的 1.15 倍', () => {
  const weights = { 't/a.test.mjs': 300, 't/b.test.mjs': 220, 't/c.test.mjs': 180, 't/d.test.mjs': 150,
    't/e.test.mjs': 120, 't/f.test.mjs': 90, 't/g.test.mjs': 60, 't/h.test.mjs': 30 };
  const units = packedUnits(weights, 4);
  const loads = shardLoads(units, 4, weights);
  const sum = Object.values(weights).reduce((a, b) => a + b, 0);
  assert.ok(Math.max(...loads) <= 1.15 * (sum / 4), `shards ${loads}, mean ${sum / 4}`);
  assertEveryUnitOnce(units, Object.keys(weights));
});

test('失败只是不做：fetch 抛错、HTTP 500、没有运行、日志里没有时长行，都是 table 为 null 且不抛', async () => {
  const cases = [
    ['fetch 抛错', [[RUNS, () => { throw new Error('network down'); }]]],
    ['HTTP 500', [[RUNS, response({ status: 500, json: { message: 'boom' } })]]],
    ['没有运行', [[RUNS, response({ json: { workflow_runs: [] } })]]],
    ['日志里没有时长行', [
      [RUNS, response({ json: { workflow_runs: [{ id: 100, created_at: '2026-12-01T10:00:00Z' }] } })],
      ['/actions/runs/100/jobs', response({ json: { jobs: [{ id: 21, name: 'ci-suites-shard-1-of-4', conclusion: 'success' }] } })],
      ['/actions/jobs/21/logs', response({ body: '2026-12-01T10:01:00.0000000Z ci-suites: shard 1/4; 按秒数分片，表 0 条（e3b0c44298fc）\n' })],
    ]],
  ];
  for (const [name, routes] of cases) {
    const { fetchImpl } = fetchOf([...routes, [NEW_RUNS, noRuns()]]);
    const { table, reason } = await ask(fetchImpl, { 'scripts/ci/kept.test.mjs': 30 });
    assert.equal(table, null, name);
    assert.ok(typeof reason === 'string' && reason.length > 0, `${name}: one line of reason`);
  }
  // A run whose shard jobs are not all green is not taken either: ten of those, and nothing is measured.
  const { fetchImpl } = fetchOf([[RUNS, response({ json: { workflow_runs: [{ id: 100, created_at: '2026-12-01T10:00:00Z' }] } })],
    [NEW_RUNS, noRuns()],
    ['/actions/runs/100/jobs', response({ json: { jobs: [{ id: 21, name: 'ci-suites-shard-1-of-4', conclusion: 'cancelled' }] } })]]);
  assert.equal((await ask(fetchImpl, {})).table, null);
});

test('没 token 时不请求、不抛，只返回原因', async () => {
  const { fetchImpl, calls } = fetchOf([[RUNS, response({ json: { workflow_runs: [] } })], [NEW_RUNS, noRuns()]]);
  const { table, reason } = await latestShardSeconds({ repo: 'whimwren/whimwren', workflow: 'whimwren-required-tests.yml', token: '',
    fetchImpl, baseTable: {}, log });
  assert.equal(table, null);
  assert.ok(reason.length > 0);
  assert.deepEqual(calls, [], 'nothing asked');
});

test('env 覆盖：WHIMWREN_SHARD_SECONDS_JSON（旧名 WHIMWREN_ 兜底）合格就写成临时表并用它，不合格或为空回退仓库表（打印原因，不失败），未设照旧不发声', (t) => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'whimwren-shard-seconds-env-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const lines = [];
  const logged = (line) => lines.push(line);
  const good = '{"apps/clued-cloud/tests/a.test.mjs":40,"w/b.test.mjs":7}';
  const file = shardSecondsFileFromEnv({ WHIMWREN_SHARD_SECONDS_JSON: good }, temp, logged);
  assert.notEqual(file, SHARD_SECONDS_PATH, 'the measured table is used');
  assert.ok(file.startsWith(temp), `written under the temporary directory: ${file}`);
  assert.deepEqual([...readShardSeconds(file).table], [['apps/clued-cloud/tests/a.test.mjs', 40], ['w/b.test.mjs', 7]]);
  // Whimwren 改名 B4：旧名兜底；新名非空时新名说了算（新名不合格就回退仓库表，不再看旧名）。
  const legacy = shardSecondsFileFromEnv({ WHIMWREN_SHARD_SECONDS_JSON: good }, temp, logged);
  assert.deepEqual([...readShardSeconds(legacy).table], [['apps/clued-cloud/tests/a.test.mjs', 40], ['w/b.test.mjs', 7]], 'old name still read');
  assert.equal(shardSecondsFileFromEnv({ WHIMWREN_SHARD_SECONDS_JSON: 'not json', WHIMWREN_SHARD_SECONDS_JSON: good }, temp, logged),
    SHARD_SECONDS_PATH, 'a non-empty new name wins');
  assert.match(lines.at(-1), /WHIMWREN_SHARD_SECONDS_JSON 不是 JSON/);
  for (const value of ['{"a":-1}', '{"t/a.test.mjs":3.5}', '{"t/a.test.mjs":"9"}', '{"/t/a.test.mjs":9}', '{"t\\\\a.test.mjs":9}',
    'not json', '[1]', '{}']) {
    const before = lines.length;
    assert.equal(shardSecondsFileFromEnv({ WHIMWREN_SHARD_SECONDS_JSON: value }, temp, logged), SHARD_SECONDS_PATH, String(value));
    assert.ok(lines.length > before, `${String(value)}: says why`);
  }
  for (const value of ['', '   ', undefined]) {
    const before = lines.length;
    assert.equal(shardSecondsFileFromEnv({ WHIMWREN_SHARD_SECONDS_JSON: value }, temp, logged), SHARD_SECONDS_PATH, String(value));
    assert.equal(lines.length, before + 1, `${String(value)}: nothing handed over, one line names the source (493d9237)`);
  }
});

// One command whose operands are its units, packed as --shard packs them (packShards reads the same table).
const packedUnits = (weights, total) => {
  const files = Object.keys(weights);
  const argv = ['node', '--test', '--test-concurrency=2', ...files];
  const [step] = packShards([{ id: 'fixture', command: { cwd: '.', argv }, argv }], { total, seconds: new Map(Object.entries(weights)) });
  return step.units;
};

const shardLoads = (units, total, weights) => {
  const loads = new Array(total).fill(0);
  for (const unit of units) loads[unit.shard - 1] += weights[unit.key] ?? 1;
  return loads;
};

const assertEveryUnitOnce = (units, files) => {
  assert.deepEqual(units.map((unit) => unit.key).sort(), [...files].sort(), 'every unit exactly once');
  for (const unit of units) assert.ok(unit.shard >= 1 && unit.shard <= 4, `${unit.key} in shard ${unit.shard}`);
};

// The checked-in table is only the base of the merge: the run's own table never rewrites it.
test('仓库表只作合并的底：算完表后 scripts/ci/ci-shard-seconds.json 原样不动', async () => {
  const before = readFileSync(SHARD_SECONDS_PATH, 'utf8');
  const { fetchImpl } = fetchOf([
    [RUNS, response({ json: { workflow_runs: [{ id: 100, created_at: '2026-12-01T10:00:00Z' }] } })],
    [NEW_RUNS, noRuns()],
    ['/actions/runs/100/jobs', response({ json: { jobs: [{ id: 21, name: 'ci-suites-shard-1-of-4', conclusion: 'success' }] } })],
    ['/actions/jobs/21/logs', response({ body: 'ci-suites: file-seconds {"apps/whimwren-cloud/tests/a.test.mjs":30} metronome null\n' })],
  ]);
  const { table, reason } = await latestShardSeconds({ repo: 'whimwren/whimwren', workflow: 'whimwren-required-tests.yml', token: 't',
    fetchImpl, baseTable: JSON.parse(before), log });
  assert.ok(table, reason);
  assert.equal(readFileSync(SHARD_SECONDS_PATH, 'utf8'), before, 'the repository table is not written');
});

// The command line the place job runs (block G2): one line of JSON for GITHUB_OUTPUT and one line of its own, exit 0 with or
// without a table. The fake fetch is a hook module in the temporary directory (--import), so the entry point really runs.
test('命令行：有表写 shard_seconds=<单行 JSON> 并打印 运行/键/摘要，无表写空值并打印原因，两种都退出 0', (t) => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'whimwren-shard-seconds-cli-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const routes = [
    [RUNS, 200, JSON.stringify({ workflow_runs: [{ id: 100, created_at: '2026-12-01T10:00:00Z' }] })],
    [NEW_RUNS, 200, JSON.stringify({ workflow_runs: [] })],
    ['/actions/runs/100/jobs', 200, JSON.stringify({ jobs: [{ id: 21, name: 'ci-suites-shard-1-of-4', conclusion: 'success' }] })],
    ['/actions/jobs/21/logs', 200, 'ci-suites: file-seconds {"apps/whimwren-cloud/tests/a.test.mjs":30} metronome null\n'],
  ];
  const hook = path.join(temp, 'fake-fetch.mjs');
  writeFileSync(hook, `globalThis.fetch = async (url) => {
  const routes = ${JSON.stringify(routes)};
  const hit = routes.find(([needle]) => String(url).includes(needle));
  if (!hit) throw new Error('unexpected request: ' + String(url));
  const [, status, body] = hit;
  return { ok: status >= 200 && status < 300, status, json: async () => JSON.parse(body), text: async () => body };
};
`);
  const script = fileURLToPath(new URL('./shard-seconds-latest.mjs', import.meta.url));
  const output = path.join(temp, 'output.txt');
  writeFileSync(output, '');
  const env = { ...process.env, GITHUB_OUTPUT: output, GITHUB_REPOSITORY: 'whimwren/whimwren',
    WHIMWREN_SHARD_WORKFLOW: 'whimwren-required-tests.yml', GITHUB_TOKEN: 'secret-token' };
  const run = spawnSync(process.execPath, ['--import', pathToFileURL(hook).href, script], { env, encoding: 'utf8' });
  assert.equal(run.status, 0, `${run.stdout}${run.stderr}`);
  const expected = { ...JSON.parse(readFileSync(SHARD_SECONDS_PATH, 'utf8')), 'apps/whimwren-cloud/tests/a.test.mjs': 30 };
  assert.equal(readFileSync(output, 'utf8'), `shard_seconds=${JSON.stringify(expected)}\n`, 'one line of JSON over the repository table');
  assert.match(run.stdout, /^shard-seconds-latest: 运行 100，\d+ 个键（摘要 [0-9a-f]{12}）$/m);
  // Whimwren 改名 B4：只设旧名 WHIMWREN_SHARD_WORKFLOW 照样读。
  writeFileSync(output, '');
  const { WHIMWREN_SHARD_WORKFLOW: workflowName, ...withoutNew } = env;
  const legacy = spawnSync(process.execPath, ['--import', pathToFileURL(hook).href, script],
    { env: { ...withoutNew, WHIMWREN_SHARD_WORKFLOW: workflowName }, encoding: 'utf8' });
  assert.equal(legacy.status, 0, `${legacy.stdout}${legacy.stderr}`);
  assert.equal(readFileSync(output, 'utf8'), `shard_seconds=${JSON.stringify(expected)}\n`, 'the old name is still read');
  // No token: no request, an empty value and the reason, still exit 0.
  writeFileSync(output, '');
  const without = spawnSync(process.execPath, ['--import', pathToFileURL(hook).href, script],
    { env: { ...env, GITHUB_TOKEN: '' }, encoding: 'utf8' });
  assert.equal(without.status, 0, `${without.stdout}${without.stderr}`);
  assert.equal(readFileSync(output, 'utf8'), 'shard_seconds=\n', 'an empty value falls back to the repository table');
  assert.match(without.stdout, /^shard-seconds-latest: 没有 GITHUB_TOKEN/m);
});

// The jobs and steps of one workflow, read as text (no YAML parser, no new dependency): a job starts at a two-space key, a
// step at a six-space list item.
const workflowJobs = (text) => {
  const jobs = new Map();
  let id = null;
  const lines = [];
  for (const line of text.split('\n')) {
    const key = /^ {2}([a-z][a-z0-9-]*):\s*$/.exec(line);
    if (key) {
      if (id) jobs.set(id, lines.join('\n'));
      id = key[1];
      lines.length = 0;
    }
    if (id) lines.push(line);
  }
  if (id) jobs.set(id, lines.join('\n'));
  return jobs;
};
const stepsOf = (job) => job.split(/\n {6}- /).slice(1);

// Block G2 (task 1c677eab): both sharded required-test workflows compute the shard seconds table once, in the place job,
// publish it as a place output and hand it to the step that runs --run-selected in every shard job. Before the wiring these
// assertions hold in neither file.
test('两份必需检查工作流：place 一步算出 shard_seconds 并由 outputs 传出，每个跑 --run-selected 的步骤都取 needs.place 的表', () => {
  const cases = [
    ['.github/workflows/whimwren-required-tests.yml', 'whimwren-required-tests.yml',
      ['whimwren-cloud-tests', 'ci-suites', 'migration-verify']],
    ['.github/workflows/whimwren-required-tests-windows.yml', 'whimwren-required-tests-windows.yml', ['ci-suites-windows']],
  ];
  for (const [file, workflow, sharded] of cases) {
    const text = readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8');
    const jobs = workflowJobs(text);
    const place = jobs.get('place');
    assert.ok(place, `${file}: the place job`);
    // One auxiliary step that computes the table, may fail without failing the job, and reads this workflow's own runs.
    const compute = stepsOf(place).find((step) => /(?:^|\n) *id: shard_seconds\n/.test(step));
    assert.ok(compute, `${file}: place has a step with id: shard_seconds`);
    assert.match(compute, /\n {8}continue-on-error: true\n/, `${file}: the auxiliary step never fails the job`);
    // The workflow file comes from GITHUB_WORKFLOW_REF (owner/repo/.github/workflows/<file>@<ref>), so both place jobs stay
    // byte for byte the same (ci-required-selection.test.mjs) and each still reads its own runs, here ${workflow}.
    assert.ok(!/(?:WHIMWREN|WHIMWREN)_SHARD_WORKFLOW:/.test(compute), `${file}: no literal workflow name in place`);
    // Whimwren 改名 B4：新名先导出，旧名同值留给 main 上改名前的 shard-seconds-latest.mjs（place 检出的是默认分支）。
    assert.ok(compute.includes('wf="${GITHUB_WORKFLOW_REF%@*}"; export WHIMWREN_SHARD_WORKFLOW="${wf##*/}" WHIMWREN_SHARD_WORKFLOW="${wf##*/}"\n'),
      `${file}: it reads ${workflow} runs`);
    // The table is published once, as a place output every shard job takes from needs.place.
    assert.ok(place.includes('\n      shard_seconds: ${{ steps.shard_seconds.outputs.shard_seconds }}\n'),
      `${file}: place.outputs has shard_seconds`);
    // Not one --run-selected step may be left out.
    const wired = [];
    for (const [id, job] of jobs) {
      for (const step of stepsOf(job)) {
        if (!/--run-selected /.test(step)) continue;
        wired.push(id);
        for (const name of ['WHIMWREN_SHARD_SECONDS_JSON', 'WHIMWREN_SHARD_SECONDS_JSON']) {
          assert.ok(step.includes(`\n          ${name}: \${{ needs.place.outputs.shard_seconds }}\n`),
            `${file}/${id}: the --run-selected step takes the table place computed (${name})`);
        }
      }
    }
    assert.deepEqual([...new Set(wired)].sort(), [...sharded].sort(), `${file}: every shard job is wired, and nothing else`);
  }
});

// K8 (task 699798c0): the three sharded required suites pack by the checked-in seconds so that the longest shard stays within
// 8 minutes. The shard counts of the two workflows are the packing result: the fewest shards whose longest one fits (a unit
// never splits, so a unit alone over 8 minutes sets the floor and is only reported). Every unit the reporter times has an
// entry in the table; coverage is no longer required (12-11 e5ba3cb9): the 12-02 #1468 problem (migration-verify 15.4 minutes
// against 4.4, a whole suite without seconds) is now removed by the measured seconds table of the place job (task 1c677eab),
// and a missing entry weighs 1 second, the median of the table, so a stray new file does not change the packing. The units of
// `python -m unittest <files>` have no per-file timing in any log either.
// whimwren-cloud-tests (2 shards) is outside this block. The Windows suite keeps 7 shards: the same files take about 2.7 times
// as long there as the Linux seconds the shared table holds (the 12-03 Windows runs), so the table alone sizes it too small.
const SHARD_BUDGET_SECONDS = 8 * 60;
const SHARDED = [
  // [check, platform, workflow file, shard job name, shards kept whatever the table says]
  ['ci-suites', 'linux', 'whimwren-required-tests.yml', 'ci-suites-shard', 1],
  ['migration-verify', 'linux', 'whimwren-required-tests.yml', 'migration-verify-shard', 1],
  ['ci-suites', 'win32', 'whimwren-required-tests-windows.yml', 'ci-suites-windows-shard', 7],
];
const repoRoot = fileURLToPath(new URL('../../', import.meta.url));

// The shard count a workflow job declares for a hosted machine: the longest [1,2,...] list in its matrix expression.
const declaredShards = (file, name) => {
  const text = readFileSync(new URL(`../../.github/workflows/${file}`, import.meta.url), 'utf8');
  const job = [...workflowJobs(text)].find(([, body]) => body.includes(`name: \${{ format('${name}-{0}', matrix.shard) }}`))?.[1];
  assert.ok(job, `${file}: the job named ${name}-<n>`);
  const lists = [...job.matchAll(/'\[(1(?:,\d+)*)\]'/g)].map((m) => m[1].split(',').length);
  assert.ok(lists.length > 0, `${file}/${name}: a shard list in the matrix`);
  return Math.max(...lists);
};

const planOf = (check, platform, total, seconds = readShardSeconds().table) => {
  const plans = planShards(check, { root: repoRoot, platform, total, seconds,
    env: { ...process.env, RUNNER_TEMP: os.tmpdir(), CI_BASE_SHA: 'a'.repeat(40) } });
  const units = [...plans.values()].flat().flatMap((step) => step.units);
  const loads = new Array(total).fill(0);
  for (const unit of units) loads[unit.shard - 1] += unit.weight;
  return { units, loads };
};

const fitsBudget = ({ units, loads }) => Math.max(...loads) <= Math.max(SHARD_BUDGET_SECONDS, ...units.map((unit) => unit.weight));

test('K8 装箱：按仓库秒数表，三个套件在工作流声明的分片数下最长一份不超过 8 分钟（单个单元自身超限的只报告）', () => {
  for (const [check, platform, file, name] of SHARDED) {
    const total = declaredShards(file, name);
    const plan = planOf(check, platform, total);
    assert.ok(fitsBudget(plan), `${check}/${platform} in ${total} shards: longest ${Math.max(...plan.loads)}s, loads ${plan.loads}`);
  }
});

// The seconds-table verdict shared by the test below and the new-file test: every suite has at least one entry.
const tableVerdict = (check, platform, seconds) => {
  const { units } = planOf(check, platform, 1, seconds);
  const timeable = units.filter((unit) => !unit.key.endsWith('.py'));
  const covered = timeable.filter((unit) => unit.timed).length;
  return covered > 0;
};

test('K8 秒数表：每个套件在 ci-shard-seconds.json 里都有条目（新文件缺条目不挡：运行时用最近全绿暂存运行的实测秒数，缺的按 1 秒装箱）', () => {
  for (const [check, platform] of SHARDED) {
    assert.ok(tableVerdict(check, platform, readShardSeconds().table), `${check}/${platform}: seconds table coverage`);
  }
});

test('K8 新测试文件不用补秒数表：每个套件去掉五分之一现有单元的条目（等同合并树新增这么多无条目文件），秒数表判定与装箱判定照样过', () => {
  for (const [check, platform, file, name] of SHARDED) {
    const table = readShardSeconds().table;
    const timed = planOf(check, platform, 1, table).units
      .filter((u) => u.timed && !u.key.endsWith('.py'))
      .sort((a, b) => a.weight - b.weight || (a.key < b.key ? -1 : 1));
    const dropped = new Map(table);
    for (const u of timed.slice(0, Math.ceil(timed.length / 5))) dropped.delete(u.key);
    assert.ok(tableVerdict(check, platform, dropped), `${check}/${platform}: 去掉 ${Math.ceil(timed.length / 5)} 条后秒数表判定变红`);
    assert.ok(fitsBudget(planOf(check, platform, declaredShards(file, name), dropped)), `${check}/${platform}: 装箱超 8 分钟`);
  }
});

test('K8 分片数：工作流声明的分片数不少于按表打包所需的最少片数（最长一份装进 8 分钟）', () => {
  for (const [check, platform, file, name, kept] of SHARDED) {
    let fewest = null;
    for (let total = 1; total <= 20 && fewest === null; total += 1) {
      if (fitsBudget(planOf(check, platform, total))) fewest = total;
    }
    assert.ok(fewest !== null, `${check}/${platform}: no count up to 20 fits`);
    assert.ok(declaredShards(file, name) >= fewest, `${file}/${name}: declares ${declaredShards(file, name)}, packing needs ${fewest}`);
  }
});
