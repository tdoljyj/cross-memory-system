// 6bb0a606：节点升级包在 upgrade\staged 下堆积，之前没人清。保留集合只来自 current.json 的 packageManifestSha256
// 与序号 N-1 的记录（先看 upgrade-ordinals\o<N-1>\ordinal.json，再看 archive\o<N-1>\ordinal.json）。
// 夹具照 retention-alert-config.test.mjs 里 current.json / ordinal.json / ops 的写法。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { tempRoot } from './helpers.mjs';
import { pruneStagedPackages } from '../src/upgrade-ordinal-retention.mjs';
import { pruneStaged } from '../src/fleet-assemble-main.mjs';
import { deleteInTest } from '../../../scripts/ci/test-temp-cleanup.mjs';

const OP = '0f3a5c2e-6b1d-4e8f-9a7b-1c2d3e4f5a6b';
const TERMINAL = JSON.stringify({ contract: 'x', opId: OP, seq: 900, step: 'terminal', kind: 'terminal',
  outcome: 'SUCCEEDED', code: null, upgradeOrdinal: 6, grantId: null, at: '2026-12-13T08:00:00.000Z' });
const REQUEST = JSON.stringify({ contract: 'whimwren.independent-ci.upgrade-request/1', opId: OP });
const sha = letter => letter.repeat(64);
const RECORD = n => JSON.stringify({ upgradeOrdinal: n, packageManifestSha256: sha(String.fromCharCode(96 + n)),
  filesSha256: 'b'.repeat(64), residentBinPath: 'resident', brokerBinPath: 'broker', companionTaskArguments: 'companion' });

// 最小布局：archive、upgrade\{ops,current.json,staged}、upgrade-ordinals；序号 n 的包内容就是 sha(n)。
async function stagedRoot(t, { upgradeOrdinal = 6, staged = [2, 3, 4, 5, 6], previousIn = 'archive', remove } = {}) {
  const root = await tempRoot(t);
  for (const dir of ['archive', 'upgrade/ops', 'upgrade/staged', 'upgrade-ordinals'])
    await fs.mkdir(path.join(root, dir), { recursive: true });
  await fs.writeFile(path.join(root, 'upgrade/current.json'), JSON.stringify({ upgradeOrdinal, packageManifestSha256: sha(String.fromCharCode(96 + upgradeOrdinal)) }));
  if (upgradeOrdinal > 1) {
    const dir = path.join(root, previousIn === 'archive' ? 'archive' : 'upgrade-ordinals', `o${upgradeOrdinal - 1}`);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'ordinal.json'), RECORD(upgradeOrdinal - 1));
  }
  for (const n of staged) {
    const dir = path.join(root, 'upgrade/staged', sha(String.fromCharCode(96 + n)));
    await fs.mkdir(dir);
    await fs.writeFile(path.join(dir, 'package-manifest.json'), RECORD(n));
  }
  return { root, remove };
}

test('keeps current and previous, deletes the rest', async t => {
  const { root } = await stagedRoot(t);
  const result = await pruneStagedPackages({ root });
  assert.deepEqual(result.deleted, [sha('b'), sha('c'), sha('d')], '当前包与上一个包之外全删：DESK 现状的缩影');
  assert.equal(result.code, null);
  assert.deepEqual((await fs.readdir(path.join(root, 'upgrade/staged'))).sort(), [sha('e'), sha('f')], '只剩 current 与 N-1');
  assert.equal((await fs.stat(path.join(root, 'upgrade-ordinals'))).isDirectory(), true, '升级序号目录不动');
});

test('previous resolved from archive when not in upgrade-ordinals', async t => {
  const inArchive = await stagedRoot(t);
  assert.deepEqual((await pruneStagedPackages({ root: inArchive.root })).deleted, [sha('b'), sha('c'), sha('d')]);
  const inOrdinals = await stagedRoot(t, { previousIn: 'upgrade-ordinals' });
  assert.equal((await fs.stat(path.join(inOrdinals.root, 'archive/o5/ordinal.json')).catch(() => null)), null, 'archive 里没有这条记录');
  assert.deepEqual((await pruneStagedPackages({ root: inOrdinals.root })).deleted, [sha('b'), sha('c'), sha('d')], '记录只在 upgrade-ordinals 里也认');
});

test('unreadable previous record deletes nothing', async t => {
  const missing = await stagedRoot(t);
  await fs.rm(path.join(missing.root, 'archive/o5/ordinal.json'));
  const gone = await pruneStagedPackages({ root: missing.root });
  assert.ok(gone.code, `读不出 N-1 的记录要有 code：${JSON.stringify(gone)}`);
  assert.deepEqual(gone.deleted, []);
  assert.equal((await fs.readdir(path.join(missing.root, 'upgrade/staged'))).length, 5, '一个都不删');
  const invalid = await stagedRoot(t);
  await fs.writeFile(path.join(invalid.root, 'archive/o5/ordinal.json'), JSON.stringify({ upgradeOrdinal: 5, packageManifestSha256: 'nope' }));
  assert.ok((await pruneStagedPackages({ root: invalid.root })).code, '字段不合规同样整轮不删');
  assert.equal((await fs.readdir(path.join(invalid.root, 'upgrade/staged'))).length, 5);
});

test('in-flight upgrade skips the whole round', async t => {
  const { root } = await stagedRoot(t);
  await fs.mkdir(path.join(root, 'upgrade/ops', OP));
  // 839cd26a：无请求文件的操作目录归为 stuck（暂停清扫），在途要有非空 000-request.json。
  await fs.writeFile(path.join(root, 'upgrade/ops', OP, '000-request.json'), REQUEST);
  const busy = await pruneStagedPackages({ root });
  assert.equal(busy.skipped, 'UPGRADE_IN_PROGRESS');
  assert.deepEqual(busy.deleted, []);
  assert.equal((await fs.readdir(path.join(root, 'upgrade/staged'))).length, 5, '目录原样');
  await fs.writeFile(path.join(root, 'upgrade/ops', OP, '900-terminal.json'), TERMINAL);
  assert.equal((await pruneStagedPackages({ root })).skipped, undefined, '终态到位后照常清');
});

test('current changing during the round aborts', async t => {
  const { root } = await stagedRoot(t, { staged: [2, 3, 4, 5] });
  const file = path.join(root, 'upgrade/current.json');
  // 清扫在删第一个之后把 current.json 换掉（升级在这中间推进），复查必须挡住后面两个。
  const result = await pruneStagedPackages({ root, remove: async dir => {
    await deleteInTest(dir);
    await fs.writeFile(file, JSON.stringify({ upgradeOrdinal: 7, packageManifestSha256: sha('f') }));
  } });
  assert.equal(result.code, 'RETENTION_UPGRADE_ORDINALS_CHANGED');
  assert.deepEqual(result.deleted, [sha('b')], '不再继续删');
  assert.deepEqual((await fs.readdir(path.join(root, 'upgrade/staged'))).sort(), [sha('c'), sha('d'), sha('e')]);
});

test('non-hex and symlink entries are never touched', async t => {
  const { root } = await stagedRoot(t, { staged: [4, 5] });
  const staged = path.join(root, 'upgrade/staged');
  await fs.mkdir(path.join(staged, 'keepme'));
  await fs.writeFile(path.join(staged, 'notes.txt'), 'x');
  await fs.writeFile(path.join(staged, sha('a').slice(0, 63)), 'short');
  const target = path.join(root, 'upgrade-ordinals');
  try { await fs.symlink(target, path.join(staged, sha('7')), process.platform === 'win32' ? 'junction' : 'dir'); } catch { /* 建不出链接就只断言非十六进制名 */ }
  const result = await pruneStagedPackages({ root });
  assert.deepEqual(result.deleted, []);
  assert.ok(result.code, '符号链接一项就整轮不删');
  assert.deepEqual((await fs.readdir(staged)).sort(), [sha('d'), sha('e'), 'keepme', 'notes.txt', sha('a').slice(0, 63), sha('7')].sort());
  const only = await stagedRoot(t, { staged: [4] });
  await fs.mkdir(path.join(only.root, 'upgrade/staged/keepme'));
  assert.deepEqual((await pruneStagedPackages({ root: only.root })).deleted, [sha('d')], '只有十六进制名才是候选');
  assert.deepEqual((await fs.readdir(path.join(only.root, 'upgrade/staged'))).sort(), ['keepme'], '非十六进制的名字原样保留');
});

test('remove failure does not throw', async t => {
  const { root } = await stagedRoot(t, { staged: [3, 4, 5] });
  const result = await pruneStagedPackages({ root, remove: async () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); } });
  assert.match(result.code, /DELETE_UNCONFIRMED$/);
  assert.equal(result.partial, sha('c'));
  assert.deepEqual(result.deleted, []);
  assert.equal((await fs.readdir(path.join(root, 'upgrade/staged'))).length, 3, '删不动就留下，不抛');
});

test('assemble keeps its answer when prune fails', async t => {
  // assemble 不导出，且要跑到清扫那一行得造齐 target/tar；这里测抽出来的那一处调用：清扫抛错时调用方拿到 code，不抛。
  const answer = await pruneStaged('root', { prune: async () => { throw new Error('sweep unavailable'); } });
  assert.deepEqual(answer, { code: 'RETENTION_STAGED_UNCONFIRMED' });
  let calls = 0;
  const ok = await pruneStaged('root', { prune: async options => { calls += 1; assert.equal(options.root, 'root'); return { code: null, deleted: [sha('c')] }; } });
  assert.deepEqual(ok, { code: null, deleted: [sha('c')] });
  assert.equal(calls, 1);
  const partial = await pruneStaged('root', { prune: async () => ({ code: 'RETENTION_STAGED_DELETE_UNCONFIRMED', partial: sha('c'), deleted: [] }) });
  assert.equal(partial.code, 'RETENTION_STAGED_DELETE_UNCONFIRMED', '部分删除照实带回，不变成异常');
});

test('held or stuck operation pauses the round without deleting', async t => {
  const { root } = await stagedRoot(t);
  await fs.mkdir(path.join(root, 'upgrade/ops', OP));
  const held = await pruneStagedPackages({ root });
  assert.equal(held.skipped, 'UPGRADE_OP_HELD');
  assert.deepEqual(held.deleted, []);
  assert.equal((await fs.readdir(path.join(root, 'upgrade/staged'))).length, 5, '目录原样');
});
