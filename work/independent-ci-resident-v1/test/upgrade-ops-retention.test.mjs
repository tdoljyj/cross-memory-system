// bef039a5：upgrade\ops 下只增不减的历史操作目录，由升级自拉按终态分类清扫。只删 history 类；保留终态时间最新的 10 个、
// current.json.opId 指向的那个、请求文件 mtime 在 24 小时内的。夹具照 staged-retention.test.mjs，24 小时规则用 utimes 拨时间。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { tempRoot } from './helpers.mjs';
import { pruneUpgradeOps, OPS_KEEP_NEWEST } from '../src/upgrade-ordinal-retention.mjs';
import { pruneOps } from '../src/fleet-assemble-main.mjs';
import { readUpgradeOps } from '../src/upgrade-ops.mjs';
import { deleteInTest } from '../../../scripts/ci/test-temp-cleanup.mjs';

const HOUR = 3_600_000;
const NOW = Date.parse('2026-12-14T00:00:00.000Z');
const clock = () => NOW;
const terminal = (opId, outcome, at) => JSON.stringify({ contract: 'x', opId, seq: 900, step: 'terminal', kind: 'terminal',
  outcome, code: null, upgradeOrdinal: 6, grantId: null, at: new Date(at).toISOString() });

async function addOp(root, { outcome = 'SUCCEEDED', at, ageMs = 48 * HOUR, request = true, term = true } = {}) {
  const opId = randomUUID();
  const dir = path.join(root, 'upgrade/ops', opId);
  await fs.mkdir(dir);
  if (request) {
    const file = path.join(dir, '000-request.json');
    await fs.writeFile(file, JSON.stringify({ opId }));
    const when = new Date(NOW - ageMs);
    await fs.utimes(file, when, when);
  }
  if (term) await fs.writeFile(path.join(dir, '900-terminal.json'), terminal(opId, outcome, at));
  return opId;
}
// n 个 history 目录，终态时间依次递增（第 0 个最老）；current.json.opId 指向第 current 个。
async function opsRoot(t, { n = 14, ageMs = 48 * HOUR, current = 0 } = {}) {
  const root = await tempRoot(t);
  for (const dir of ['archive', 'upgrade/ops']) await fs.mkdir(path.join(root, dir), { recursive: true });
  const ids = [];
  for (let i = 0; i < n; i++) ids.push(await addOp(root, { at: NOW - (100 - i) * HOUR, ageMs }));
  await fs.writeFile(path.join(root, 'upgrade/current.json'), JSON.stringify({ upgradeOrdinal: 6, opId: ids[current] ?? null }));
  const trash = path.join(root, 'broker', 'fleet-pull', '0123456789abcdef', 'retired-ops');
  return { root, ids, trash };
}
const listing = root => fs.readdir(path.join(root, 'upgrade/ops')).then(l => l.sort());

test('keeps the newest ten history operations and the current one, removes the older ones', async t => {
  const { root, ids, trash } = await opsRoot(t);
  assert.equal(OPS_KEEP_NEWEST, 10);
  const result = await pruneUpgradeOps({ root, trash, clock });
  assert.deepEqual([...result.deleted].sort(), ids.slice(1, 4).sort(), '第 2 到第 4 老的删，最老的是 current 保留');
  assert.equal((await listing(root)).length, 11);
  assert.equal(result.code, null);
});

test('operations requested within 24 hours stay', async t => {
  const { root, trash } = await opsRoot(t, { ageMs: 0 });
  const result = await pruneUpgradeOps({ root, trash, clock });
  assert.deepEqual(result.deleted, []);
  assert.equal((await listing(root)).length, 14);
});

test('held or stuck operation pauses the round without deleting', async t => {
  const { root, trash } = await opsRoot(t);
  await addOp(root, { outcome: 'ROLLBACK_FAILED', at: NOW });
  await fs.mkdir(path.join(root, 'upgrade/ops', randomUUID()));
  const before = await listing(root);
  const result = await pruneUpgradeOps({ root, trash, clock });
  assert.equal(result.skipped, 'UPGRADE_OP_HELD');
  assert.deepEqual(result.deleted, []);
  assert.deepEqual(await listing(root), before);
});

test('in-flight operation skips the round', async t => {
  const { root, trash } = await opsRoot(t);
  await addOp(root, { term: false, ageMs: 0 });
  const before = await listing(root);
  const result = await pruneUpgradeOps({ root, trash, clock });
  assert.equal(result.skipped, 'UPGRADE_IN_PROGRESS');
  assert.deepEqual(result.deleted, []);
  assert.deepEqual(await listing(root), before);
});

test('foreign entry deletes nothing', async t => {
  const { root, trash } = await opsRoot(t);
  await fs.mkdir(path.join(root, 'upgrade/ops', 'not-a-uuid'));
  const before = await listing(root);
  const result = await pruneUpgradeOps({ root, trash, clock });
  assert.equal(result.code, 'RETENTION_UPGRADE_ORDINALS_BOUNDARY_UNCONFIRMED');
  assert.deepEqual(result.deleted, []);
  assert.deepEqual(await listing(root), before);
});

test('a superseded ROLLBACK_FAILED never comes back as held', async t => {
  const { root, trash } = await opsRoot(t, { n: 0 });
  // 14 个：第 5 个是 RF，之后全是成功（取代它）；current 指向最老的。
  const ids = [];
  for (let i = 0; i < 14; i++) ids.push(await addOp(root, { at: NOW - (100 - i) * HOUR, outcome: i === 5 ? 'ROLLBACK_FAILED' : 'SUCCEEDED' }));
  await fs.writeFile(path.join(root, 'upgrade/current.json'), JSON.stringify({ upgradeOrdinal: 6, opId: ids[0] }));
  assert.equal((await readUpgradeOps(root)).some(op => op.class === 'held'), false, '修前已是 history');
  const result = await pruneUpgradeOps({ root, trash, clock });
  assert.equal(result.code, null);
  assert.ok(result.deleted.length > 0);
  assert.equal((await readUpgradeOps(root)).some(op => op.class === 'held'), false);
});

test('operation leaves ops atomically before removal', async t => {
  const { root, ids, trash } = await opsRoot(t);
  const seen = [];
  const result = await pruneUpgradeOps({ root, trash, clock, remove: async dir => {
    const id = path.basename(dir);
    seen.push(id);
    assert.equal(await fs.access(path.join(root, 'upgrade/ops', id)).then(() => true, () => false), false, 'ops 里已不存在');
    assert.equal(await fs.access(path.join(trash, id, '900-terminal.json')).then(() => true, () => false), true, '整个目录在 trash 里');
    assert.equal((await readUpgradeOps(root)).some(op => op.class === 'stuck'), false, '读的一方看不到半截目录');
    await deleteInTest(dir);
  } });
  assert.equal(seen.length, 3);
  assert.deepEqual([...result.deleted].sort(), ids.slice(1, 4).sort());
});

test('remove failure does not throw; pruneOps keeps assemble going', async t => {
  const { root, trash } = await opsRoot(t);
  const result = await pruneUpgradeOps({ root, trash, clock, remove: async () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); } });
  assert.equal(result.code, 'RETENTION_UPGRADE_OPS_DELETE_UNCONFIRMED');
  assert.ok(result.partial);
  const answer = await pruneOps('root', 'run', { prune: async () => { throw new Error('sweep unavailable'); } });
  assert.deepEqual(answer, { code: 'RETENTION_UPGRADE_OPS_UNCONFIRMED' });
  const ok = await pruneOps('root', path.join('r', 'run'), { prune: async options => {
    assert.equal(options.root, 'root');
    assert.equal(options.trash, path.join('r', 'run', 'retired-ops'));
    return { code: null, deleted: ['x'] };
  } });
  assert.deepEqual(ok, { code: null, deleted: ['x'] });
});

test('history entries carry terminal at and request mtime', async t => {
  const { root, ids } = await opsRoot(t, { n: 2 });
  const entries = await readUpgradeOps(root);
  assert.equal(entries.length, 2);
  for (const e of entries) {
    assert.equal(e.class, 'history');
    assert.equal(typeof e.at, 'number');
    assert.equal(typeof e.createdMs, 'number');
  }
  const first = entries.find(e => e.opId === ids[0]);
  assert.equal(first.at, NOW - 100 * HOUR);
  assert.equal(first.createdMs, NOW - 48 * HOUR);
});
