// Whimwren rename B7-1g: the reviewed-finding markers of .gitleaks.toml are read under the
// old name (# clued-reviewed-*), the renamed one (# whimwren-reviewed-*) or both mixed, and
// the formal gitleaks v4 Source accepts exactly two config versions: the current bytes and
// the renamed ones (title and both marker prefixes renamed, nothing else).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeJobV2 } from '../src/job-v2.mjs';
import * as gitleaksV4 from '../worker/formal-gitleaks-v4/required-history/prepare.mjs';
import { GITLEAKS, sha256, GITLEAKS_SUCCESSOR, successorWorkflowBytes } from './fixtures/trusted-workflows.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../../../..');
const REPO = 'tdoljyj/cross-memory-system';
const CURRENT_SHA256 = 'f8f822256f746bb621e99038b616e2b00b4f59c7bb2eb636fb66eeb6b9394d82';
const RENAMED_SHA256 = '7848f42cfb1520c2258a6188bf88f002ad322e0c969c6e9b6962127ec2fce108';
const OLD_TITLE = 'title = "Clued Gitleaks configuration"', NEW_TITLE = 'title = "Whimwren Gitleaks configuration"';
const OLD = ['# clued-reviewed-finding: ', '# clued-reviewed-count: '], NEW = ['# whimwren-reviewed-finding: ', '# whimwren-reviewed-count: '];
const current = () => fs.readFileSync(path.join(ROOT, '.gitleaks.toml'), 'utf8');
// Rename the title and the markers of every line (mode 'all'), of every other line ('mixed'), or none.
function renamed(text, mode = 'all') {
  return text.split('\n').map((line, i) => {
    if (mode === 'mixed' && i % 2) return line;
    if (line === OLD_TITLE) return mode === 'all' ? NEW_TITLE : line;
    for (const [index, prefix] of OLD.entries()) if (line.startsWith(prefix)) return NEW[index] + line.slice(prefix.length);
    return line;
  }).join('\n');
}

test('the current config is the first accepted version and the renamed one (title and markers only) the second', () => {
  const text = current();
  assert.equal(sha256(Buffer.from(text)), CURRENT_SHA256);
  assert.equal(sha256(Buffer.from(renamed(text))), RENAMED_SHA256);
  assert.deepEqual([...gitleaksV4.acceptedSourcePins('.gitleaks.toml')], [CURRENT_SHA256, RENAMED_SHA256]);
  assert.ok(Object.isFrozen(gitleaksV4.SOURCE_PINS['.gitleaks.toml']));
  const lines = renamed(text).split('\n'), before = text.split('\n');
  assert.equal(lines.length, before.length);
  assert.equal(lines.filter((line, i) => line !== before[i]).length, 1 + 737 + 1);
  assert.ok(lines.filter((line, i) => line !== before[i]).every(line => line === NEW_TITLE || NEW.some(p => line.startsWith(p))));
});

test('old, renamed and mixed markers derive the same pinned reviewed commit set', () => {
  const text = current(), commits = gitleaksV4.reviewedCommitsFromConfig(Buffer.from(text));
  assert.equal(commits.length, gitleaksV4.REVIEWED_COMMITS.commits);
  for (const mode of ['all', 'mixed']) {
    const variant = renamed(text, mode);
    assert.notEqual(variant, text);
    assert.deepEqual(gitleaksV4.reviewedCommitsFromConfig(Buffer.from(variant)), commits, mode);
  }
  assert.ok(renamed(text, 'mixed').includes(OLD[0]) && renamed(text, 'mixed').includes(NEW[0]));
});

test('a third marker name, a second count line or a count under the wrong total is refused', () => {
  const text = current();
  for (const bad of [
    text.replace(OLD[1] + '737', '# other-reviewed-count: 737'),
    text.replace(OLD[1] + '737', OLD[1] + '737\n' + NEW[1] + '737'),
    text.replace(OLD[1] + '737', NEW[1] + '736'),
    text.replace(OLD[0], '# Whimwren-reviewed-finding: '),
    text.replace(OLD[0], '# other-reviewed-finding: '),
  ]) assert.throws(() => gitleaksV4.reviewedCommitsFromConfig(Buffer.from(bad)), { code: /^REVIEWED_(RECORDS_AMBIGUOUS|COMMIT_SET_CHANGED)$/ });
  const first = text.split('\n').find(line => line.startsWith(OLD[0]));
  assert.throws(() => gitleaksV4.reviewedCommitsFromConfig(Buffer.from(text.replace(OLD[1] + '737', OLD[1] + '738') + NEW[0] + first.slice(OLD[0].length) + '\n')),
    { code: 'REVIEWED_RECORDS_AMBIGUOUS' }, 'the same record under the renamed marker is a duplicate');
});

test('a pin set accepts its listed versions only; single pins stay exact; an unpinned path accepts nothing', () => {
  assert.equal(gitleaksV4.sourcePinAccepts('.gitleaks.toml', CURRENT_SHA256), true);
  assert.equal(gitleaksV4.sourcePinAccepts('.gitleaks.toml', RENAMED_SHA256), true);
  for (const bad of ['0'.repeat(64), CURRENT_SHA256.toUpperCase(), undefined, null, [CURRENT_SHA256]])
    assert.equal(gitleaksV4.sourcePinAccepts('.gitleaks.toml', bad), false);
  const helper = sha256(fs.readFileSync(path.join(ROOT, 'scripts/ci/reviewed_gitleaks.py')));
  assert.equal(gitleaksV4.SOURCE_PINS['scripts/ci/reviewed_gitleaks.py'], helper);
  assert.deepEqual([...gitleaksV4.acceptedSourcePins('scripts/ci/reviewed_gitleaks.py')], [helper]);
  assert.equal(gitleaksV4.sourcePinAccepts('scripts/ci/reviewed_gitleaks.py', CURRENT_SHA256), false);
  assert.deepEqual([...gitleaksV4.acceptedSourcePins('.github/workflows/gitleaks.yml')], []);
  assert.deepEqual([...gitleaksV4.acceptedSourcePins('toString')], []);
});

const GIT = ['C:\\Program Files\\Git\\mingw64\\libexec\\git-core\\git.exe', '/usr/bin/git']
  .find(file => { try { const s = fs.lstatSync(file); return s.isFile() && s.nlink === 1; } catch { return false; } }) ?? null;
const GIT_ENV = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
  GIT_AUTHOR_NAME: 'Whimwren CI test', GIT_AUTHOR_EMAIL: 'ci-test@example.invalid', GIT_COMMITTER_NAME: 'Whimwren CI test',
  GIT_COMMITTER_EMAIL: 'ci-test@example.invalid', GIT_AUTHOR_DATE: '2026-12-23T00:00:00Z', GIT_COMMITTER_DATE: '2026-12-23T00:00:00Z' };
const git = (args, input) => { const r = spawnSync(GIT, args, { input, env: GIT_ENV });
  if (r.status !== 0) throw new Error(`git ${args[0]} failed: ${String(r.stderr).slice(0, 300)}`); return r.stdout.toString('utf8').trim(); };

test('gitleaks v4 prepare: either accepted config version passes its pin checks; a third version or a swapped declaration is refused before output',
  { skip: !GIT ? 'no single-link git executable' : !GITLEAKS_SUCCESSOR && 'successor workflow awaits a real freeze commit' }, async t => {
  const directory = await fsp.mkdtemp(path.join(os.tmpdir(), 'whimwren-review-markers-'));
  t.after(async () => {
    const open = async p => { const s = await fsp.lstat(p); await fsp.chmod(p, s.isDirectory() ? 0o700 : 0o600);
      if (s.isDirectory()) for (const name of await fsp.readdir(p)) await open(path.join(p, name)); };
    await open(directory).catch(() => {}); await fsp.rm(directory, { recursive: true, force: true });
  });
  const store = path.join(directory, 'store.git'); git(['init', '--bare', '--quiet', '--template=', store]);
  const tree = git(['--git-dir=' + store, 'mktree'], '');
  const base = git(['--git-dir=' + store, 'commit-tree', tree, '-m', 'synthetic base']);
  const head = git(['--git-dir=' + store, 'commit-tree', tree, '-p', base, '-m', 'synthetic head']);
  const gitSha = sha256(fs.readFileSync(GIT)), workflow = successorWorkflowBytes();
  // A fixed moment: the job, the remote snapshot and the freshness check all read this one clock.
  const FIXED_ISO = '2026-12-23T00:00:00.000Z', FIXED_NOW = Date.parse(FIXED_ISO);
  async function attempt(label, config, declaredConfigSha256) {
    const run = await fsp.mkdtemp(path.join(directory, `${label}-`)), source = path.join(run, 'source');
    for (const relative of Object.keys(gitleaksV4.SOURCE_PINS)) {
      const target = path.join(source, ...relative.split('/')); await fsp.mkdir(path.dirname(target), { recursive: true });
      if (relative === '.gitleaks.toml') await fsp.writeFile(target, config); else await fsp.copyFile(path.join(ROOT, ...relative.split('/')), target);
    }
    const target = path.join(source, ...GITLEAKS.split('/')); await fsp.mkdir(path.dirname(target), { recursive: true }); await fsp.writeFile(target, workflow);
    const sourceFiles = Object.keys(gitleaksV4.SOURCE_PINS).map(file => ({ path: file,
      sha256: file === '.gitleaks.toml' ? declaredConfigSha256 : gitleaksV4.SOURCE_PINS[file] }));
    const bytes = Buffer.from(JSON.stringify({ schema: 'independent-ci.sources.v2', repo: REPO, sourceSha: 'c'.repeat(40),
      roles: { gitleaks: { containerCommand: { image: gitleaksV4.IMAGE, scanner: 'gitleaks', executable: '/usr/bin/gitleaks', cwd: '/input', args: [...gitleaksV4.SCAN_ARGS] },
        sourceFiles: [...sourceFiles, { path: GITLEAKS, sha256: sha256(workflow) }] } } }));
    const job = makeJobV2({ repo: REPO, pr: 884, headSha: head, baseSha: base, testSha: head, role: 'gitleaks', sourceManifestSha256: sha256(bytes), createdAt: FIXED_ISO, attempt: 1 });
    const snapshot = { contract: 'clued.independent-ci.remote-heads-tags/1', repository: REPO, complete: true, observedAt: FIXED_ISO, refs: [{ name: 'refs/heads/main', objectSha: base }] };
    try {
      await gitleaksV4.prepareRequiredHistory({ job, sourceManifestBytes: bytes, expectedSourceManifestSha256: sha256(bytes), trustedSourceDirectory: source,
        gitDirectory: store, remoteSnapshot: snapshot, outputDirectory: path.join(run, 'history'), gitExecutable: GIT, expectedGitSha256: gitSha, now: FIXED_NOW });
      return { code: null, outputs: fs.readdirSync(run) };
    } catch (error) { return { code: error.code, outputs: fs.readdirSync(run) }; }
  }
  const oldConfig = Buffer.from(current()), newConfig = Buffer.from(renamed(current())), mixed = Buffer.from(renamed(current(), 'mixed'));
  // Both accepted versions pass every pin and the reviewed-set derivation; the synthetic store then lacks the reviewed commits.
  assert.deepEqual(await attempt('current', oldConfig, CURRENT_SHA256), { code: 'REVIEWED_COMMIT_NOT_IN_STORE', outputs: ['history', 'source'] });
  assert.deepEqual(await attempt('renamed', newConfig, RENAMED_SHA256), { code: 'REVIEWED_COMMIT_NOT_IN_STORE', outputs: ['history', 'source'] });
  // Mixed markers parse, but those bytes are not an accepted version.
  assert.deepEqual(await attempt('mixed', mixed, sha256(mixed)), { code: 'TRUSTED_REVIEW_SOURCE_PIN_REQUIRED', outputs: ['source'] });
  assert.deepEqual(await attempt('swapped', oldConfig, RENAMED_SHA256), { code: 'TRUSTED_REVIEW_SOURCE_CHANGED', outputs: ['source'] });
  assert.deepEqual(await attempt('swapped-back', newConfig, CURRENT_SHA256), { code: 'TRUSTED_REVIEW_SOURCE_CHANGED', outputs: ['source'] });
  const tampered = Buffer.concat([newConfig, Buffer.from('# tampered\n')]);
  assert.deepEqual(await attempt('tampered', tampered, sha256(tampered)), { code: 'TRUSTED_REVIEW_SOURCE_PIN_REQUIRED', outputs: ['source'] });
});
