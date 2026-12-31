// Whimwren 改名覆盖检查的测试（Task 489152fa，B1）。最后一个测试读整个仓库：任何一处旧名没有对应的映射行就失败。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { check, classify, collisions, compile, decode, FIX_HINT, globToRegExp, renameToken, tokensIn } from './whimwren-rename-coverage.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const brand = {
  schema: 'whimwren.brand/1',
  new_name: { display: 'Whimwren', identifier: 'whimwren', constant: 'WHIMWREN', domain: 'whimwren.com' },
  old_name_pattern: 'clued|beamingface|koo?y[ou]mi',
  third_party_marks: ['GitHub'],
  immutable: [{ paths: ['artifacts/**'], reason: 'evidence' }],
};
const row = (id, extra) => ({ id, files: ['**'], token: '.*', reason: 'r', ...extra });
const keep = (id, extra) => row(id, { action: 'keep', batch: null, ...extra });
const rename = (id, extra) => row(id, { action: 'rename', batch: 'B8', status: 'pending', switch: '可改', cutover: 'c', ...extra });
const map = (rows) => ({ schema: 'whimwren.rename-map/1', rows });

test('glob: ** crosses directories, * stays within one, {a,b} picks one', () => {
  assert.ok(globToRegExp('docs/**/*.md').test('docs/a/b/c.md'));
  assert.ok(globToRegExp('docs/**/*.md').test('docs/c.md'));
  assert.ok(!globToRegExp('docs/*.md').test('docs/a/c.md'));
  assert.ok(globToRegExp('*.{md,py}').test('x.py'));
  assert.ok(!globToRegExp('*.md').test('a/x.md'));
  assert.ok(globToRegExp('**').test('.github/workflows/x.yml'));
});

test('tokens: an old name is widened to the whole identifier, trailing punctuation dropped, line numbers counted', () => {
  const found = tokensIn('see apps/clued-cloud/x.ts.\nUse Clued: CLUED_TOKEN and KooYomi', brand);
  assert.deepEqual(found.map((f) => [f.token, f.line]), [['apps/clued-cloud/x.ts', 1], ['Clued', 2], ['CLUED_TOKEN', 2], ['KooYomi', 2]]);
});

test('rename keeps the case shape of each old word', () => {
  assert.equal(renameToken('apps/clued-cloud', brand), 'apps/whimwren-cloud');
  assert.equal(renameToken('CLUED_DB_URL', brand), 'WHIMWREN_DB_URL');
  assert.equal(renameToken('CluedIndependentCI', brand), 'WhimwrenIndependentCI');
  assert.equal(renameToken('BeamingFace and KooYomi', brand), 'Whimwren and Whimwren');
});

test('the first matching row wins; an occurrence no row matches is reported', () => {
  const compiled = compile(brand, map([keep('keep-art', { files: ['artifacts/**'] }), rename('docs', { files: ['docs/**'], token: 'Clued' })]));
  assert.deepEqual(compiled.errors, []);
  const result = classify([
    { file: 'artifacts/a.json', token: 'Clued' },
    { file: 'docs/a.md', token: 'Clued' },
    { file: 'docs/a.md', token: 'clued_x' },
  ], compiled);
  assert.equal(result.counts.get('keep-art'), 1);
  assert.equal(result.counts.get('docs'), 1);
  assert.deepEqual(result.unmatched.map((o) => o.token), ['clued_x']);
});

test('a done row may match nothing: an old name coming back fails; a coexisting row may still match', () => {
  const compiled = compile(brand, map([rename('b2', { status: 'done', token: 'Clued' }), rename('b6', { status: 'coexisting' })]));
  assert.deepEqual(compiled.errors, []);
  const result = classify([{ file: 'README.md', token: 'Clued' }, { file: 'a.mjs', token: 'clued_x' }], compiled);
  assert.equal(result.regressions.length, 1);
  assert.equal(result.counts.get('b6'), 1);
});

// B8 删掉旧名壳之后：现行可执行文件里旧模式名和旧 RPC 名回来就失败。
test('B8：现行代码里的旧模式名和旧 RPC 名按真实映射表被拒，角色名和整行注释不误拒', () => {
  const real = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'whimwren-rename-map.json'), 'utf8'));
  const compiled = compile(JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'whimwren-brand.json'), 'utf8')), real);
  assert.deepEqual(compiled.errors, []);
  const file = 'apps/whimwren-cloud/scripts/new-caller.mjs';
  for (const token of ['clued_private.x', 'clued_watchdog.x', 'clued_storage_source.x', '/rest/v1/rpc/clued_x_v1']) {
    assert.equal(classify([{ file, token }], compiled).regressions.length, 1, token);
  }
  for (const where of ['scripts/ci/x.mjs', '.github/workflows/x.yml', 'work/independent-ci-resident-v1/src/x.mjs']) {
    assert.equal(classify([{ file: where, token: 'clued_private' }], compiled).regressions.length, 1, where);
  }
  assert.equal(classify([{ file, token: 'clued_worker_gateway' }], compiled).regressions.length, 0);
  // 只放行注释的保留行：同一文件的代码行照样失败。
  const commented = 'apps/whimwren-cloud/worker/storage-queued-dispatch.ts';
  const result = classify([
    { file: commented, token: 'clued_private.x', comment: true },
    { file: commented, token: 'clued_private.x', comment: false },
  ], compiled);
  assert.equal(result.regressions.length, 1);
  assert.equal(result.regressions[0].comment, false);
  // 授权门旧名壳已删（20261231180000），节点客户端里不再放行任何旧名。
  const door = 'work/independent-ci-resident-v1/upgrader/src/grant-client.mjs';
  assert.equal(classify([{ file: door, token: 'clued_owner_grant_door_consume_v1' }], compiled).regressions.length, 1);
  assert.equal(classify([{ file: door, token: 'clued_x_v1' }], compiled).regressions.length, 1);
});

test('file contents: UTF-8 with NUL bytes is still text, UTF-16LE with a byte order mark is decoded, anything else reads as latin1', () => {
  assert.equal(decode(Buffer.from('a\u0000Clued')), 'a\u0000Clued');
  assert.equal(decode(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('Clued', 'utf16le')])), 'Clued');
  assert.equal(decode(Buffer.from([0xc3, 0x28, 0x43])), '\u00c3(C');
});

test('an immutable path matched by a rename row fails, and so does a rename that would change a third-party mark', () => {
  const compiled = compile(brand, map([rename('all')]));
  const result = classify([{ file: 'artifacts/x.json', token: 'clued' }, { file: 'a.mjs', token: 'GitHubClued' }], compiled);
  assert.equal(result.immutableHits.length, 1);
  assert.equal(result.markHits.length, 0);
  const bad = { ...brand, third_party_marks: ['Clued'] };
  assert.equal(classify([{ file: 'a.mjs', token: 'Clued' }], compile(bad, map([rename('all')]))).markHits.length, 1);
});

test('rows are validated: missing fields, a bad batch or switch, a keep row with a batch, duplicate ids', () => {
  const { errors } = compile(brand, map([
    rename('a', { batch: 'B9' }),
    rename('b', { switch: 'maybe', cutover: '' }),
    keep('c', { batch: 'B2' }),
    keep('c'),
    { id: 'd', action: 'move', files: [], token: '(' },
    keep('e', { files_exclud: ['x'] }),
  ]));
  const text = errors.join('\n');
  for (const want of ['batch 应为', 'switch 应为', 'cutover', '保留行的 batch', 'id 重复', 'action 应为', 'files 应为', '模式无效', '未知字段 files_exclud']) assert.match(text, new RegExp(want));
});

test('two different old names that would become the same new name are listed', () => {
  const compiled = compile(brand, map([rename('all')]));
  const { assigned } = classify([{ file: 'a', token: 'clued-connect' }, { file: 'b', token: 'kooyumi-connect' }, { file: 'c', token: 'clued-x' }], compiled);
  assert.deepEqual(collisions(assigned, brand), [{ renamed: 'whimwren-connect', olds: ['clued-connect', 'kooyumi-connect'] }]);
});

test('repository: every old name is mapped, no done row matches, nothing immutable is renamed', () => {
  const result = check(ROOT);
  assert.deepEqual(result.errors.slice(0, 20), [], FIX_HINT);
  assert.ok(result.occurrences.length > 0);
});

// Whimwren 改名 B4 批三 PR-β：8 个工作流改成 whimwren-*，b4-workflow-filenames 行改为 coexisting
// （新名已上线，旧名仍在 PR-α 加的双认允许集合里并存到 B8）。改名前这 8 个 clued-*.yml 都在磁盘上。
test('批三 PR-β：.github/workflows 下不再有这 6 个 clued-*.yml（另 2 个交接工作流已随 External2 退役删除），映射行状态是 coexisting', () => {
  // External2 退役：handover-disposable-idle、handover-external-qualification 两个工作流新旧名都已删除，不再列。
  const renamed = ['required-tests', 'required-tests-windows', 'work-admission', 'boarding', 'g4-database', 'targeted-tests'];
  const present = new Set(fs.readdirSync(path.join(ROOT, '.github', 'workflows')));
  for (const name of renamed) {
    assert.equal(present.has(`clued-${name}.yml`), false, `旧工作流文件还在：clued-${name}.yml`);
    assert.equal(present.has(`whimwren-${name}.yml`), true, `新工作流文件不在：whimwren-${name}.yml`);
  }
  const rows = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'whimwren-rename-map.json'), 'utf8')).rows;
  const row = rows.find((r) => r.id === 'b4-workflow-filenames');
  assert.equal(row.action, 'rename');
  assert.equal(row.status, 'coexisting');
});

// Whimwren 改名 B5-M：apps/clued-cloud 整个 git mv 成 apps/whimwren-cloud，npm 包名同步改。
// 目录行 b5-cloud-dir 是 coexisting（旧路径还在双认回退和冻结文件里），包名行 b5-cloud-package 是 done。
test('B5-M：apps/clued-cloud 不在了，apps/whimwren-cloud 在，包名是 whimwren-cloud，映射行状态对', () => {
  const tracked = new Set(execFileSync('git', ['-C', ROOT, 'ls-files', '-z', 'apps/'], { maxBuffer: 1 << 28 }).toString('utf8').split('\0').filter(Boolean));
  assert.equal([...tracked].some((file) => file.startsWith('apps/clued-cloud/')), false, '旧目录 apps/clued-cloud 还有跟踪的文件');
  assert.equal(tracked.has('apps/whimwren-cloud/package.json'), true, '新目录 apps/whimwren-cloud 不在');
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'apps', 'whimwren-cloud', 'package.json'), 'utf8'));
  const lock = JSON.parse(fs.readFileSync(path.join(ROOT, 'apps', 'whimwren-cloud', 'package-lock.json'), 'utf8'));
  assert.equal(pkg.name, 'whimwren-cloud');
  assert.equal(lock.name, 'whimwren-cloud');
  assert.equal(lock.packages[''].name, 'whimwren-cloud');
  const rows = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'whimwren-rename-map.json'), 'utf8')).rows;
  assert.equal(rows.find((r) => r.id === 'b5-cloud-dir').status, 'coexisting');
  assert.equal(rows.find((r) => r.id === 'b5-cloud-package').status, 'done');
  const dir = new RegExp(`^(?:${rows.find((r) => r.id === 'b5-cloud-dir').token})$`);
  for (const yes of ['apps/clued-cloud', 'apps/clued-cloud/tests/x.test.mjs', 'candidate/apps/clued-cloud', '../clued-cloud/scripts/a.mjs', 'HEAD:apps/clued-cloud/x']) assert.ok(dir.test(yes), yes);
  for (const no of ['clued-cloud', 'clued-cloud-tests', 'clued-cloud-worker-versions', 'apps/clued-cloud-x']) assert.ok(!dir.test(no), no);
});
