// 庚′ 尾段（PLAN-s6v3-geng-tail-20261201 §2、§5）：一拍给列车暂存分支 S 上跑完的重套件运行记账。对一个假 GitHub（两份重套件
// 工作流的运行、各次尝试、工件、工件 zip）和一个假服务端（ci_flaky_pending、ci_flaky_record）跑 recordTrainFlaky：
//   F1 S 上运行 42 重跑到第 2 次，两次尝试各有含多个 jsonl 条目的工件（另一份工作流的运行 77 夹在中间）：按尝试开始时间升序逐个记，
//      事件与文件逐行一致；
//   F2 运行没有 flaky 工件：照记，events 为空；
//   F3 工件摘要不符、已过期或下载失败：该 source 不记（留给下一拍），计 skipped，不抛；
//   F4 run_id／run_attempt／sha 不符、版本不对或不是 JSON 的行丢掉，其余照记；
//   F5 服务端答没有待记的：不读尝试、不下载、不记；
//   F6 不在 S 分支、不是 push、不是两份重套件工作流的运行不进 source 列表；
//   J  守护：两份必需检查工作流加上传步骤不触发准入门（gateFindings 为 []）。
// 修前模块不存在，F 组全红；J 修前修后都绿。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';
import { gateFindings } from './whimwren-work-admission.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const load = () => import('./whimwren-train-flaky.mjs');
const REPO = 'owner/repo';
const LINUX = '.github/workflows/whimwren-required-tests.yml', WINDOWS = '.github/workflows/whimwren-required-tests-windows.yml';
const S = 'clued-train/staging';
// B7: 旧前缀 clued-train/ 过渡期兼容，列车切换后删
const NEW_S = 'whimwren-train/staging';
const sha = text => createHash('sha1').update(text).digest('hex');
const digestOf = bytes => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
const at = minutes => new Date(Date.parse('2026-12-01T02:00:00.000Z') + minutes * 60_000).toISOString();

// 一个 zip：每个条目 [名字, 文本]，存储（0）或 deflate（8）。
function zip(entries, method = 8) {
  const locals = [], dirs = [];
  let offset = 0;
  for (const [name, text] of entries) {
    const raw = Buffer.from(text), payload = method === 0 ? raw : deflateRawSync(raw), filename = Buffer.from(name);
    const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50); local.writeUInt16LE(method, 8);
    local.writeUInt32LE(payload.length, 18); local.writeUInt32LE(raw.length, 22); local.writeUInt16LE(filename.length, 26);
    const dir = Buffer.alloc(46); dir.writeUInt32LE(0x02014b50); dir.writeUInt16LE(method, 10);
    dir.writeUInt32LE(payload.length, 20); dir.writeUInt32LE(raw.length, 24); dir.writeUInt16LE(filename.length, 28); dir.writeUInt32LE(offset, 42);
    locals.push(local, filename, payload); dirs.push(dir, filename);
    offset += 30 + filename.length + payload.length;
  }
  const directory = Buffer.concat(dirs);
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

const run = (id, attempts, workflow = LINUX, fields = {}) => ({ id, run_attempt: attempts, head_sha: sha(`S ${id}`), head_branch: S,
  event: 'push', status: 'completed', path: workflow, ...fields });
// recordTests（ci-required-selection.mjs）写的一行：环境变量原样是字符串。
const event = (n, fields = {}) => ({ kind: n % 2 ? 'flaky' : 'quarantined', suite: 'ci-suites', file: `scripts/ci/case-${n}.test.mjs`,
  path: [`case ${n}`], fingerprint: n.toString(16).padStart(16, '0'), ...fields });
const line = (r, attempt, e, fields = {}) => JSON.stringify({ v: 1, ...e, sha: r.head_sha, run_id: String(r.id), run_attempt: String(attempt),
  warning: 'flaky', ...fields });
const jsonl = lines => lines.map(text => `${text}\n`).join('');

// 假 GitHub 与假服务端。world: { runs: {file: [run]}, attempts: {'id:n': started}, artifacts: {id: [artifact]}, archives: {artifactId: bytes} }
function harness(world, { pending = null, failRuns = false } = {}) {
  const requests = [], rpcCalls = [], logs = [];
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    requests.push(u.pathname + u.search);
    assert.equal(init.headers?.authorization, 'Bearer run-token');
    const route = u.pathname.slice(`/repos/${REPO}`.length);
    let m;
    if ((m = /^\/actions\/workflows\/([^/]+)\/runs$/.exec(route))) {
      if (failRuns) return json({ message: 'boom' }, 502);
      const runs = world.runs[`.github/workflows/${m[1]}`] ?? [];
      return json({ total_count: runs.length, workflow_runs: runs });
    }
    if ((m = /^\/actions\/runs\/(\d+)\/attempts\/(\d+)$/.exec(route))) {
      const started = world.attempts[`${m[1]}:${m[2]}`];
      const conclusion = world.attemptConclusions?.[`${m[1]}:${m[2]}`] ?? null;
      return started ? json({ id: Number(m[1]), run_attempt: Number(m[2]), run_started_at: started, conclusion }) : json({}, 404);
    }
    if ((m = /^\/actions\/runs\/(\d+)\/artifacts$/.exec(route))) {
      const artifacts = world.artifacts[m[1]] ?? [];
      return json({ total_count: artifacts.length, artifacts });
    }
    if ((m = /^\/actions\/artifacts\/(\d+)\/zip$/.exec(route))) {
      const bytes = world.archives[m[1]];
      return bytes ? new Response(bytes, { status: 200 }) : json({ message: 'Not Found' }, 404);
    }
    return json({ message: `unexpected ${route}` }, 500);
  };
  const recorded = new Set();
  const rpc = async (name, input) => {
    assert.equal(name, 'whimwren_work_verify_v1');
    rpcCalls.push(structuredClone(input));
    if (input.action === 'ci_flaky_pending') return { status: 'ok', pending: pending ?? input.sources.filter(s => !recorded.has(s)) };
    if (input.action === 'ci_flaky_record') {
      const fresh = !recorded.has(input.source);
      recorded.add(input.source);
      return { status: fresh ? 'recorded' : 'replayed', source: input.source, entered: [], released: [] };
    }
    throw new Error(`unexpected action ${input.action}`);
  };
  const root = `https://api.github.com/repos/${REPO}`;
  const call = async (route, options = {}) => {
    const response = await fetchImpl(`${root}${route}`, { ...options, headers: { authorization: 'Bearer run-token' } });
    if (response.status !== 200) throw Object.assign(new Error(`actions_github_${response.status}`), { status: response.status });
    return response;
  };
  const actions = {
    getJson: async route => (await call(route)).json(),
    download: async route => Buffer.from(await (await call(route, { redirect: 'follow' })).arrayBuffer()),
  };
  return { requests, rpcCalls, logs, args: { actions, rpc, repository: REPO, log: text => logs.push(String(text)) },
    records: () => rpcCalls.filter(call => call.action === 'ci_flaky_record'),
    last: () => JSON.parse(logs.at(-1)) };
}

const artifact = (id, name, bytes, fields = {}) => ({ id, name, size_in_bytes: bytes.length, expired: false, digest: digestOf(bytes), ...fields });

test('F1 S 上运行 42 重跑到第 2 次，两次尝试各有多条目 jsonl 工件：按尝试开始时间升序逐个记，事件与文件逐行一致', async () => {
  const { recordTrainFlaky } = await load();
  const r42 = run(42, 2), r77 = run(77, 1, WINDOWS);
  const a1 = zip([['0f1e.jsonl', jsonl([line(r42, 1, event(1)), line(r42, 1, event(2))])], ['9a8b.jsonl', jsonl([line(r42, 1, event(3))])]]);
  const a2 = zip([['1111.jsonl', jsonl([line(r42, 2, event(4))])]], 0);
  const b2 = zip([['2222.jsonl', jsonl([line(r42, 2, event(5)), line(r42, 2, event(6))])], ['3333.jsonl', jsonl([line(r42, 2, event(7))])]]);
  const w1 = zip([['4444.jsonl', jsonl([line(r77, 1, event(8, { suite: 'ci-suites-windows' }))])]]);
  const tree = Buffer.from('{}');
  const h = harness({
    runs: { [LINUX]: [r42], [WINDOWS]: [r77] },
    attempts: { '42:1': at(0), '42:2': at(30), '77:1': at(10) },
    artifacts: {
      42: [artifact(501, 'whimwren-flaky-record-ci-suites-1', a1), artifact(502, 'whimwren-flaky-record-whimwren-cloud-tests-2', a2),
        artifact(503, 'whimwren-flaky-record-ci-suites-2', b2), artifact(504, 'whimwren-tested-tree-x-2', tree)],
      77: [artifact(601, 'whimwren-flaky-record-ci-suites-windows-1', w1)],
    },
    archives: { 501: a1, 502: a2, 503: b2, 504: tree, 601: w1 },
  });
  const counts = await recordTrainFlaky(h.args);
  assert.deepEqual(h.rpcCalls[0], { action: 'ci_flaky_pending', sources: ['run:42:1', 'run:42:2', 'run:77:1'] });
  assert.deepEqual(h.records(), [
    { action: 'ci_flaky_record', source: 'run:42:1', at: at(0), events: [event(1), event(2), event(3)] },
    { action: 'ci_flaky_record', source: 'run:77:1', at: at(10), events: [event(8, { suite: 'ci-suites-windows' })] },
    { action: 'ci_flaky_record', source: 'run:42:2', at: at(30), events: [event(4), event(5), event(6), event(7)] },
  ]);
  assert.ok(!h.requests.includes(`/repos/${REPO}/actions/artifacts/504/zip`), 'only the flaky record artifacts are downloaded');
  assert.deepEqual(counts, { pending: 3, recorded: 3, replayed: 0, skipped: 0 });
  assert.deepEqual(h.last(), { flaky: counts });
});

test('F2 运行没有 flaky 工件：照记，events 为空', async () => {
  const { recordTrainFlaky } = await load();
  const r = run(43, 1);
  const h = harness({ runs: { [LINUX]: [r] }, attempts: { '43:1': at(5) }, artifacts: {}, archives: {} });
  await recordTrainFlaky(h.args);
  assert.deepEqual(h.records(), [{ action: 'ci_flaky_record', source: 'run:43:1', at: at(5), events: [] }]);
  assert.deepEqual(h.last(), { flaky: { pending: 1, recorded: 1, replayed: 0, skipped: 0 } });
});

test('F3 工件摘要不符、已过期或下载失败：该 source 不记、计 skipped、不抛；别的照记', async () => {
  const { recordTrainFlaky } = await load();
  const r = run(44, 4);
  const good = zip([['a.jsonl', jsonl([line(r, 4, event(1))])]]);
  const bad = zip([['a.jsonl', jsonl([line(r, 1, event(1))])]]);
  const h = harness({
    runs: { [LINUX]: [r] }, attempts: { '44:1': at(1), '44:2': at(2), '44:3': at(3), '44:4': at(4) },
    artifacts: { 44: [artifact(701, 'whimwren-flaky-record-ci-suites-1', bad, { digest: digestOf(Buffer.from('other bytes')) }),
      artifact(702, 'whimwren-flaky-record-ci-suites-2', bad, { expired: true }), artifact(703, 'whimwren-flaky-record-ci-suites-3', bad),
      artifact(704, 'whimwren-flaky-record-ci-suites-4', good)] },
    archives: { 701: bad, 702: bad, 704: good },
  });
  const counts = await recordTrainFlaky(h.args);
  assert.deepEqual(h.records().map(call => call.source), ['run:44:4']);
  assert.deepEqual(h.records()[0].events, [event(1)]);
  assert.ok(!h.requests.includes(`/repos/${REPO}/actions/artifacts/702/zip`), 'an expired artifact is not downloaded');
  assert.deepEqual(counts, { pending: 4, recorded: 1, replayed: 0, skipped: 3 });
  assert.deepEqual(h.last(), { flaky: counts });
});

test('F4 run_id、run_attempt、sha 不符，版本不对或不是 JSON 的行丢掉，其余照记', async () => {
  const { recordTrainFlaky } = await load();
  const r = run(45, 1);
  const bytes = zip([['a.jsonl', jsonl([line(r, 1, event(1)), line(r, 1, event(2), { run_id: '46' }), line(r, 1, event(3), { run_attempt: '2' }),
    line(r, 1, event(4), { sha: sha('other') }), line(r, 1, event(5), { v: 2 }), '{not json', line(r, 1, event(6), { fingerprint: 'XYZ' }),
    '', line(r, 1, event(7))])]]);
  const h = harness({ runs: { [LINUX]: [r] }, attempts: { '45:1': at(1) },
    artifacts: { 45: [artifact(801, 'whimwren-flaky-record-ci-suites-1', bytes)] }, archives: { 801: bytes } });
  await recordTrainFlaky(h.args);
  assert.deepEqual(h.records(), [{ action: 'ci_flaky_record', source: 'run:45:1', at: at(1), events: [event(1), event(7)] }]);
});

test('F5 服务端答没有待记的：不读尝试、不列工件、不下载、不记', async () => {
  const { recordTrainFlaky } = await load();
  const r = run(46, 2);
  const h = harness({ runs: { [LINUX]: [r] }, attempts: { '46:1': at(1), '46:2': at(2) }, artifacts: {}, archives: {} }, { pending: [] });
  const counts = await recordTrainFlaky(h.args);
  assert.deepEqual(h.rpcCalls, [{ action: 'ci_flaky_pending', sources: ['run:46:1', 'run:46:2'] }]);
  assert.ok(h.requests.every(request => /\/actions\/workflows\/[^/]+\/runs\?/.test(request)), h.requests.join('\n'));
  assert.deepEqual(counts, { pending: 0, recorded: 0, replayed: 0, skipped: 0 });
});

// B4 批三 PR-α（双认）：新旧两份重套件工作流文件名都查、结果合并。修前只查旧名两条。
const NEW_LINUX = '.github/workflows/whimwren-required-tests.yml';
const NEW_WINDOWS = '.github/workflows/whimwren-required-tests-windows.yml';
test('F6 只认新旧两份重套件工作流在 S 分支上 push 触发、已结束的运行', async () => {
  const { recordTrainFlaky } = await load();
  const runs = [run(50, 1), run(51, 1, LINUX, { head_branch: 'main' }), run(52, 1, LINUX, { event: 'workflow_dispatch' }),
    run(53, 1, '.github/workflows/whimwren-boarding.yml'), run(54, 1, LINUX, { status: 'in_progress' })];
  // B7-2：新前缀的暂存分支 whimwren-train/staging 上的运行（56）也认；分支序 [新, 旧]，每条分支各查四份工作流。
  const h = harness({ runs: { [LINUX]: runs, [NEW_LINUX]: [run(56, 1, NEW_LINUX, { head_branch: NEW_S }), run(55, 1, NEW_LINUX)],
    [WINDOWS]: [run(60, 1, WINDOWS, { event: 'pull_request' })], [NEW_WINDOWS]: [run(61, 1, NEW_WINDOWS)] },
  attempts: { '50:1': at(1), '55:1': at(2), '56:1': at(4), '61:1': at(3) }, artifacts: {}, archives: {} });
  await recordTrainFlaky(h.args);
  // PR-β 起别名序是 [新, 旧]（github.mjs TRAIN_STAGING_WORKFLOW_ALIASES），来源与请求都是新名先、旧名后。
  assert.deepEqual(h.rpcCalls[0], { action: 'ci_flaky_pending', sources: ['run:56:1', 'run:55:1', 'run:50:1', 'run:61:1'] });
  const lists = h.requests.filter(request => request.includes('/runs?')).map(request => new URL(request, 'https://x'))
    .map(u => [u.pathname, Object.fromEntries(u.searchParams)]);
  assert.deepEqual(lists, [
    [`/repos/${REPO}/actions/workflows/whimwren-required-tests.yml/runs`, { branch: NEW_S, event: 'push', status: 'completed' }],
    [`/repos/${REPO}/actions/workflows/whimwren-required-tests.yml/runs`, { branch: NEW_S, event: 'push', status: 'completed' }],
    [`/repos/${REPO}/actions/workflows/whimwren-required-tests-windows.yml/runs`, { branch: NEW_S, event: 'push', status: 'completed' }],
    [`/repos/${REPO}/actions/workflows/whimwren-required-tests-windows.yml/runs`, { branch: NEW_S, event: 'push', status: 'completed' }],
    [`/repos/${REPO}/actions/workflows/whimwren-required-tests.yml/runs`, { branch: S, event: 'push', status: 'completed' }],
    [`/repos/${REPO}/actions/workflows/whimwren-required-tests.yml/runs`, { branch: S, event: 'push', status: 'completed' }],
    [`/repos/${REPO}/actions/workflows/whimwren-required-tests-windows.yml/runs`, { branch: S, event: 'push', status: 'completed' }],
    [`/repos/${REPO}/actions/workflows/whimwren-required-tests-windows.yml/runs`, { branch: S, event: 'push', status: 'completed' }],
  ]);
});

test('J 守护：两份必需检查工作流加上传步骤，准入门 gateFindings 为 []', () => {
  for (const file of ['whimwren-required-tests.yml', 'whimwren-required-tests-windows.yml']) {
    const head = readFileSync(path.join(ROOT, '.github/workflows', file), 'utf8');
    const base = head.replace(/\n {6}- name: Keep the flaky record\n(?: {8}.*\n)+/g, '\n');
    assert.deepEqual(gateFindings(head, base), [], file);
  }
});

// PR-B ④（PLAN-ji2-gaps-20261201 §4）：第 2 次尝试结论成功时，把第 1 次尝试工件里的 failed 行按 flaky 并入该 source；
// 仍失败时 failed 行丢掉。修前 source run:42:2 没有事件。
test('F7 第 2 次尝试成功：上一尝试的 failed 行并入为 flaky；第 2 次仍失败则不带', async () => {
  const { recordTrainFlaky } = await load();
  const r = run(47, 2, LINUX, { conclusion: 'success' });
  const failedLine = (attempt) => jsonl([line(r, attempt, event(1, { kind: 'failed' }))]);
  const a1 = zip([['failed.jsonl', failedLine(1)]]);
  const a2 = zip([['failed.jsonl', failedLine(2)]]);
  const ok = harness({
    runs: { [LINUX]: [r], [WINDOWS]: [] },
    attempts: { '47:1': at(1), '47:2': at(2) },
    attemptConclusions: { '47:1': 'failure', '47:2': 'success' },
    artifacts: { 47: [artifact(901, 'whimwren-flaky-record-ci-suites-1', a1)] },
    archives: { 901: a1 },
  });
  await recordTrainFlaky(ok.args);
  assert.deepEqual(ok.records(), [
    { action: 'ci_flaky_record', source: 'run:47:1', at: at(1), events: [] },
    { action: 'ci_flaky_record', source: 'run:47:2', at: at(2), events: [event(1, { kind: 'flaky' })] },
  ]);

  const bad = harness({
    runs: { [LINUX]: [r], [WINDOWS]: [] },
    attempts: { '47:1': at(1), '47:2': at(2) },
    attemptConclusions: { '47:1': 'failure', '47:2': 'failure' },
    artifacts: { 47: [artifact(902, 'whimwren-flaky-record-ci-suites-1', a1), artifact(903, 'whimwren-flaky-record-ci-suites-2', a2)] },
    archives: { 902: a1, 903: a2 },
  });
  await recordTrainFlaky(bad.args);
  assert.deepEqual(bad.records().map(({ source, events }) => [source, events]),
    [['run:47:1', []], ['run:47:2', []]]);
});

// ---- K10 / A2 逃逸计数：affectedEscape 只在 affected-tests 绿且成员合格时给出记录，其余一律 null、不抛 ----
const AHEAD = 'a'.repeat(40);
const AFAILED = [{ kind: 'failed', suite: 'ci-suites', file: 'apps/x/a.test.mjs', path: ['suite', 'case'], fingerprint: '0123456789abcdef' }];

test('A2 ① affected-tests 绿、单成员红：记 PR、失败用例、改动文件', async () => {
  const { affectedEscape } = await load();
  assert.deepEqual(affectedEscape({ affected: 'success', pr: 7, headSha: AHEAD, failed: AFAILED, files: ['apps/x/a.mjs'] }),
    { kind: 'affected_escape', pr: 7, headSha: AHEAD, failed: [{ suite: 'ci-suites', file: 'apps/x/a.test.mjs', path: ['suite', 'case'] }], files: ['apps/x/a.mjs'] });
});

test('A2 ② affected 不是绿（红、未完成、缺失、读不到）：不记', async () => {
  const { affectedEscape } = await load();
  for (const affected of ['failure', 'pending', 'missing', null, undefined, 'SUCCESS'])
    assert.equal(affectedEscape({ affected, pr: 7, headSha: AHEAD, failed: AFAILED, files: [] }), null, String(affected));
});

test('A2 ③ 输入残缺不抛：返回 null 或空清单', async () => {
  const { affectedEscape } = await load();
  assert.equal(affectedEscape({ affected: 'success', pr: 0, headSha: AHEAD }), null);
  assert.equal(affectedEscape({ affected: 'success', pr: 7, headSha: 'x' }), null);
  assert.equal(affectedEscape(undefined), null);
  assert.deepEqual(affectedEscape({ affected: 'success', pr: 7, headSha: AHEAD, failed: [null, 3], files: [1] }).failed, []);
});

test('A2 ④ logAffectedEscape 一行 JSON；null 不写；log 抛错不外抛', async () => {
  const { affectedEscape, logAffectedEscape } = await load();
  const lines = [];
  logAffectedEscape(l => lines.push(l), affectedEscape({ affected: 'success', pr: 7, headSha: AHEAD }));
  logAffectedEscape(l => lines.push(l), null);
  assert.equal(lines.length, 1);
  assert.equal(JSON.parse(lines[0]).affected_escape.pr, 7);
  assert.doesNotThrow(() => logAffectedEscape(() => { throw new Error('x'); }, { pr: 1 }));
});

test('A2 ⑤ 列车端口 noteEscape：照传成员；缺端口或端口抛错只“不做”', async () => {
  const { noteAffectedEscape } = await import('../../work/actions-hosted-migration/independent-ci-v1/src/independent-control-checks-v2/train-maintenance.mjs');
  const seen = [];
  const info = { member: { pr: 7, headSha: AHEAD }, testSha: 'b'.repeat(40), evidenceDigest: `sha256:${'c'.repeat(64)}` };
  assert.equal(await noteAffectedEscape({ noteEscape: async i => { seen.push(i); } }, info), true);
  assert.deepEqual(seen, [info]);
  assert.equal(await noteAffectedEscape({}, info), false);
  assert.equal(await noteAffectedEscape({ noteEscape: () => { throw new Error('boom'); } }, info), false);
  assert.equal(await noteAffectedEscape({ noteEscape: async () => { throw new Error('boom'); } }, info), false);
});

test('A2 ⑥ failedCasesAt：工件数超过 10 个 → 放弃取用例返回 []，下载最多 10 次', async () => {
  const { failedCasesAt } = await load();
  const r = run(42, 1), calls = [];
  const bytes = zip([['0f1e.jsonl', jsonl([line(r, 1, event(1, { kind: 'failed' }))])]]);
  const artifacts = Array.from({ length: 12 }, (_, i) => artifact(700 + i, `whimwren-flaky-record-s${i}-1`, bytes));
  const actions = {
    getJson: async route => route.includes('/runs?') ? { workflow_runs: route.includes('windows') ? [] : [r] } : { total_count: artifacts.length, artifacts },
    download: async route => { calls.push(route); return bytes; },
  };
  assert.deepEqual(await failedCasesAt({ actions, testSha: r.head_sha }), []);
  assert.ok(calls.length <= 10, `下载 ${calls.length} 次`);
});
