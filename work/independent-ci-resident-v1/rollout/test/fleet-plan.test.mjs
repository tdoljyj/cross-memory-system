// 任务 51776de0 PR-A ①：main 推送后发布不发布版本的判定（fleet-plan.mjs）。真实 selectTree 跑在本仓库 HEAD 的真实文件清单上，
// 改动用“虚拟提交”（在清单上叠加改动）表示，不造真提交；GitHub 与 git 的读取注入。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { GRANT, GRANT_RECEIPT } from '../fleet/test/publish-fixtures.mjs';
import { githubIo, gitTree, planFleet, selectedTree, touches, TOOLS } from '../fleet/fleet-plan.mjs';

const root = fileURLToPath(new URL('../../../..', import.meta.url));
const RESIDENT = 'work/independent-ci-resident-v1';
const S = 's'.repeat(40), T = 't'.repeat(40), OTHER = 'o'.repeat(40);
const base = await gitTree({ root, commit: 'HEAD' });

// 在真实清单上叠加改动：值是新内容（字符串），null 表示删除
function overlay(edits) {
  const listing = new Map(base.listing);
  for (const [path, text] of Object.entries(edits)) {
    if (text === null) listing.delete(path);
    else listing.set(path, { mode: '100644', oid: createHash('sha1').update(text).digest('hex') });
  }
  const read = async paths => {
    const out = new Map(), rest = [];
    for (const p of paths) {
      if (typeof edits[p] === 'string') out.set(p, Buffer.from(edits[p]));
      else rest.push(p);
    }
    for (const [p, bytes] of rest.length ? await base.read(rest) : []) out.set(p, bytes);
    return out;
  };
  return { listing, read };
}

const DOCS = { 'README.md': 'docs only\n', 'docs/plan.md': 'plan\n' };
const SRC = { [`${RESIDENT}/src/x.mjs`]: 'export const x = 1;\n' };
const FLEET_TEST = { [`${RESIDENT}/rollout/fleet/test/new-case.test.mjs`]: 'export {};\n' };

function world({ edits = {}, tip = T, ancestor = true, runs = [], tools = ['1', '2', '3'] } = {}) {
  const calls = [];
  const trees = new Map([[S, overlay({})], [T, overlay(edits)]]);
  const io = {
    tip: async () => { calls.push('tip'); return tip; },
    sealed: async () => { calls.push('sealed'); return { tag: 'fleet-node-g000026', commit: S }; },
    isAncestor: async (a, b) => { calls.push('ancestor'); if (ancestor instanceof Error) throw ancestor; return ancestor; },
    tree: async commit => selectedTree(trees.get(commit)),
    tools: async () => tools,
    history: async function* () { for (const run of runs) yield run; },
  };
  return { io, calls, plan: () => planFleet({ commit: T, io }) };
}
const jobName = key => `fleet / fleet-publish ${key}`;

test('只改文档：没有包内文件变化，不发布版本（nothing）', async () => {
  const w = world({ edits: DOCS });
  const r = await w.plan();
  assert.equal(r.fleet, 'nothing');
});

test('改包内的 src/x.mjs：发布版本（publish），fleet_key 是 sha256 且同输入同值、改动不同则不同', async () => {
  const a = await world({ edits: SRC }).plan();
  assert.equal(a.fleet, 'publish');
  assert.match(a.fleet_key, /^[0-9a-f]{64}$/);
  assert.equal((await world({ edits: SRC }).plan()).fleet_key, a.fleet_key);
  const b = await world({ edits: { [`${RESIDENT}/src/x.mjs`]: 'export const x = 2;\n' } }).plan();
  assert.notEqual(b.fleet_key, a.fleet_key);
  const tooled = await world({ edits: SRC, tools: ['1', '2', '4'] }).plan();
  assert.equal(tooled.fleet, 'publish');
  assert.notEqual(tooled.fleet_key, a.fleet_key, '发布版本的工具变了，key 也变');
});

test('只改 rollout/fleet/test/：测试不进包，不发布版本', async () => {
  assert.equal((await world({ edits: FLEET_TEST }).plan()).fleet, 'nothing');
});

test('本次提交不是 main 尖端：not_tip，不读已封存包也不比对', async () => {
  const w = world({ edits: SRC, tip: OTHER });
  const r = await w.plan();
  assert.equal(r.fleet, 'not_tip');
  assert.deepEqual(w.calls, ['tip']);
});

test('已封存包的提交不在历史里（或 git 判断不了）：plan 失败，不猜', async () => {
  await assert.rejects(world({ edits: SRC, ancestor: false }).plan(), { code: 'FLEET_PLAN_SEALED_NOT_IN_HISTORY' });
  await assert.rejects(world({ edits: SRC, ancestor: Object.assign(new Error('git unreadable'), { code: 'GIT_UNREADABLE' }) }).plan(), { code: 'GIT_UNREADABLE' });
});

test('同一个 fleet_key 的 fleet-publish 失败过：halted 并带失败运行号；key 变了就照常发布版本', async () => {
  const key = (await world({ edits: SRC }).plan()).fleet_key;
  const failed = { id: '777', jobs: [{ name: jobName(key), conclusion: 'failure' }] };
  const halted = await world({ edits: SRC, runs: [{ id: '800', jobs: [{ name: 'plan', conclusion: 'success' }] }, failed] }).plan();
  assert.equal(halted.fleet, 'halted');
  assert.equal(halted.fleet_key, key);
  assert.equal(halted.run_id, '777');
  // 文本变了，key 变了：旧 key 的失败不再挡
  const moved = await world({ edits: { [`${RESIDENT}/src/x.mjs`]: 'export const x = 3;\n' }, runs: [failed] }).plan();
  assert.equal(moved.fleet, 'publish');
  // 取消不算失败
  assert.equal((await world({ edits: SRC, runs: [{ id: '5', jobs: [{ name: jobName(key), conclusion: 'cancelled' }] }] }).plan()).fleet, 'publish');
  // 往回看到第一个成功的 fleet-publish 就停：更老的失败不再算
  const stopped = await world({ edits: SRC, runs: [{ id: '9', jobs: [{ name: jobName('f'.repeat(64)), conclusion: 'success' }] }, failed] }).plan();
  assert.equal(stopped.fleet, 'publish');
});

test('halted 回看只读一页 100 次运行：不翻页，没有 fleet-publish 的运行不会触发 halted', async () => {
  const urls = [];
  const runs = Array.from({ length: 100 }, (_, i) => ({ id: 1000 + i, run_attempt: 1 }));
  const fetch = async (url) => {
    urls.push(String(url));
    const body = /\/runs\?/.test(String(url)) ? { workflow_runs: runs } : { jobs: [{ name: 'plan', conclusion: 'success' }] };
    return { ok: true, status: 200, json: async () => body };
  };
  const io = githubIo({ repository: 'o/r', token: 't', fetch });
  const seen = [];
  for await (const run of io.history()) seen.push(run.id);
  assert.equal(seen.length, 100);
  const lists = urls.filter(u => /\/actions\/workflows\/whimwren-migrate-on-main\.yml\/runs\?/.test(u));
  assert.equal(lists.length, 1, '运行列表只读一次');
  assert.match(lists[0], /branch=main/);
  assert.match(lists[0], /event=push/);
  assert.match(lists[0], /per_page=100/);
  assert.ok(!/[?&]page=/.test(lists[0]), '不翻页');
  assert.ok(urls.filter(u => /\/attempts\/1\/jobs\?per_page=100/.test(u)).length <= 100);
});

test('最新已封存包：取带 acceptance.json 的最新一个，S 取自它的请求，接受门必须答 accepted', async () => {
  const request = Buffer.from(JSON.stringify({ version: 'g000026', commit: S, archive_sha256: 'd'.repeat(64), repository: 'o/r' }));
  const releases = [
    { tag_name: 'fleet-node-g000027', draft: false, assets: [{ name: 'fleet-node-g000027.acceptance-request.json', url: 'https://api.github.com/a/27' }] },
    { tag_name: 'worker-1', draft: false, assets: [] },
    { tag_name: 'fleet-node-g000026', draft: false, assets: [{ name: 'fleet-node-g000026.acceptance.json', url: 'https://api.github.com/a/26a' },
      { name: 'fleet-node-g000026.acceptance-request.json', url: 'https://api.github.com/a/26' }] },
    { tag_name: 'fleet-node-g000025', draft: false, assets: [{ name: 'fleet-node-g000025.acceptance.json', url: 'https://api.github.com/a/25a' }] },
  ];
  const fetch = async url => {
    const u = String(url);
    if (/\/releases\?/.test(u)) return { ok: true, status: 200, json: async () => (/[?&]page=([2-9]|\d{2,})/.test(u) ? [] : releases) };
    if (u.endsWith('/a/26')) return { ok: true, status: 200, arrayBuffer: async () => request.buffer.slice(request.byteOffset, request.byteOffset + request.length) };
    throw new Error(`unexpected ${u}`);
  };
  const answer = status => async resource => ({ action: 'fleet.accept', resources: [resource], request_sha256: resource.split('/').pop(),
    status, grant_id: GRANT, receipt_id: GRANT_RECEIPT, accepted_at: '2026-11-19T12:22:39.628169+00:00', nodes: [] });
  const sealed = await githubIo({ repository: 'o/r', token: 't', fetch, readStatus: answer('accepted') }).sealed();
  assert.deepEqual(sealed, { tag: 'fleet-node-g000026', commit: S });
  await assert.rejects(githubIo({ repository: 'o/r', token: 't', fetch, readStatus: answer('rejected') }).sealed(), { code: 'FLEET_PLAN_SEALED_NOT_ACCEPTED' });
});

test('touches：提交相对父提交是否改到包内文件（看板用）', async () => {
  const run = edits => touches({ commit: T, io: {
    parent: async () => S,
    tree: async commit => selectedTree(overlay(commit === T ? edits : {})),
  } });
  assert.deepEqual(await run(DOCS), { commit: T, touches: false });
  assert.deepEqual(await run(SRC), { commit: T, touches: true });
  assert.deepEqual(await run(FLEET_TEST), { commit: T, touches: false });
});

// halted 子命令（看板只读用）：一行 JSON，不写 GITHUB_OUTPUT
import { mkdtempSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../fleet/fleet-plan.mjs';
import { captureOutput } from '../../../../scripts/ci/test-output-capture.mjs';

async function haltedRun(w, argv, env = {}) {
  // captureOutput 只吞字符串、放行 Buffer（测试运行器的汇报由此存活），并在 finally 恢复原函数。
  const { text } = await captureOutput(() => main(argv, { GITHUB_REPOSITORY: 'o/r', GH_TOKEN: 't', ...env }, w.io));
  assert.ok(text.endsWith('\n'));
  assert.equal(text.split('\n').length, 2, '只输出一行 JSON');
  return JSON.parse(text);
}

test('halted：同一个 key 有失败 job，输出 halted:true 并带 run_id', async () => {
  const key = (await world({ edits: SRC }).plan()).fleet_key;
  const w = world({ edits: SRC, runs: [{ id: '777', jobs: [{ name: jobName(key), conclusion: 'failure' }] }] });
  assert.deepEqual(await haltedRun(w, ['halted', T]), { commit: T, halted: true, fleet: 'halted', fleet_key: key, run_id: '777' });
});

test('halted：同一个 key 先遇成功 job、更早才有失败，输出 halted:false', async () => {
  const key = (await world({ edits: SRC }).plan()).fleet_key;
  const w = world({ edits: SRC, runs: [{ id: '9', jobs: [{ name: jobName('f'.repeat(64)), conclusion: 'success' }] },
    { id: '777', jobs: [{ name: jobName(key), conclusion: 'failure' }] }] });
  const r = await haltedRun(w, ['halted', T]);
  assert.equal(r.halted, false);
  assert.equal(r.run_id, null);
});

test('halted：不带提交参数，用尖端判定，不要求 GITHUB_SHA', async () => {
  const key = (await world({ edits: SRC }).plan()).fleet_key;
  const w = world({ edits: SRC, runs: [{ id: '777', jobs: [{ name: jobName(key), conclusion: 'failure' }] }] });
  const r = await haltedRun(w, ['halted'], { GITHUB_SHA: undefined });
  assert.equal(r.commit, T);
  assert.equal(r.halted, true);
  assert.ok(w.calls.includes('tip'));
});

test('halted：缺 GH_TOKEN 退出码非 0（USAGE，写明 halted 用法），也不写 GITHUB_OUTPUT', async () => {
  const output = join(mkdtempSync(join(process.env.TEMP ?? tmpdir(), 'halted-')), 'out.txt');
  await assert.rejects(main(['halted', T], { GITHUB_REPOSITORY: 'o/r', GITHUB_OUTPUT: output }, world().io), e => e.code === 'USAGE' && /halted/.test(e.message));
  assert.equal(existsSync(output), false);
});

// 任务 51776de0 PR-B：节点版本由新工作流产出，不再由发布工作流产出
test('节点版本的产出工作流是 whimwren-fleet-publish.yml：改它 fleet_key 变；只改 whimwren-cloud-production-release.yml，key 不变', async () => {
  assert.deepEqual([...TOOLS], ['.github/workflows/whimwren-fleet-publish.yml', '.github/workflows/whimwren-migrate-on-main.yml', 'scripts/ci/whimwren-fleet-accept.mjs']);
  const blobs = { 'whimwren-fleet-publish.yml': 'a1', 'whimwren-cloud-production-release.yml': 'r1' };
  const key = async over => (await planFleet({ commit: T, io: { ...world({ edits: SRC }).io,
    tools: async () => TOOLS.map(p => ({ ...blobs, ...over })[p.split('/').pop()] ?? '-') } })).fleet_key;
  const a = await key({});
  assert.notEqual(await key({ 'whimwren-fleet-publish.yml': 'a2' }), a, '改新工作流，key 变');
  assert.equal(await key({ 'whimwren-cloud-production-release.yml': 'r2' }), a, '只改发布工作流，key 不变');
});

// 旧日期式 tag（fleet-node-2026.11.26-b9cca4ca）不是版本串：跳过，不当错误；Release 列表翻页读全（task 51776de0 PR-B1）
const sealedWorld = pages => {
  const request = Buffer.from(JSON.stringify({ version: 'g000026', commit: S, archive_sha256: 'd'.repeat(64), repository: 'o/r' }));
  const urls = [];
  const fetch = async url => {
    const u = String(url);
    urls.push(u);
    const m = /\/releases\?.*[?&]page=(\d+)/.exec(u);
    if (/\/releases\?/.test(u)) return { ok: true, status: 200, json: async () => pages[(m ? Number(m[1]) : 1) - 1] ?? [] };
    if (u.endsWith('/a/26')) return { ok: true, status: 200, arrayBuffer: async () => request.buffer.slice(request.byteOffset, request.byteOffset + request.length) };
    throw new Error(`unexpected ${u}`);
  };
  const readStatus = async resource => ({ action: 'fleet.accept', resources: [resource], request_sha256: resource.split('/').pop(),
    status: 'accepted', grant_id: GRANT, receipt_id: GRANT_RECEIPT, accepted_at: '2026-11-19T12:22:39.628169+00:00', nodes: [] });
  return { io: githubIo({ repository: 'o/r', token: 't', fetch, readStatus }), urls };
};
const legacy = tag => ({ tag_name: tag, draft: false, assets: [{ name: `${tag}.acceptance.json`, url: `https://api.github.com/a/${tag}` }] });
const good26 = { tag_name: 'fleet-node-g000026', draft: false, assets: [{ name: 'fleet-node-g000026.acceptance.json', url: 'https://api.github.com/a/26a' },
  { name: 'fleet-node-g000026.acceptance-request.json', url: 'https://api.github.com/a/26' }] };

test('旧日期式 tag 混在列表里：跳过不报错，上一版取合法版本里最新的', async () => {
  const { io } = sealedWorld([[legacy('fleet-node-2026.11.26-b9cca4ca'), good26, legacy('fleet-node-2026.11.13-dfd824b1')]]);
  assert.deepEqual(await io.sealed(), { tag: 'fleet-node-g000026', commit: S });
});

test('全是旧日期式 tag、没有合法版本：走“没有上一版”的既有路径（FLEET_PLAN_SEALED_MISSING），不是 VERSION_ORDER_REFUSED', async () => {
  const { io } = sealedWorld([[legacy('fleet-node-2026.11.26-b9cca4ca'), legacy('fleet-node-2026.11.13-dfd824b1')]]);
  await assert.rejects(io.sealed(), { code: 'FLEET_PLAN_SEALED_MISSING' });
});

test('Release 列表翻页读全：合法最新版在第二页也取得到，翻到空页为止', async () => {
  const page1 = Array.from({ length: 100 }, (_, i) => legacy(`fleet-node-2026.11.${i}-b9cca4ca`));
  const { io, urls } = sealedWorld([page1, [good26], []]);
  assert.deepEqual(await io.sealed(), { tag: 'fleet-node-g000026', commit: S });
  const lists = urls.filter(u => /\/releases\?/.test(u));
  assert.equal(lists.length, 3);
  assert.ok(lists.every(u => /per_page=100/.test(u)));
});
