// Whimwren 改名 B5-T1 过渡：云端应用目录 apps/clued-cloud → apps/whimwren-cloud 之前和之后，按路径读这个应用的地方都认得两个位置。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  CLOUD_APP_DIRS, CLOUD_APP_NEW, CLOUD_APP_OLD, REPO_ROOT, canonicalCloudPath, cloudAppDir, cloudAppDirAt, cloudAppPath,
  cloudPackageJson, cloudPathAliases, cloudPathAt, cloudPathIn, cloudPathMirror, existingCloudDir, withCloudAliases,
} from './cloud-app.mjs';
import { SUITES, commandIn, selectSuites, appDependencyGap } from './ci-required-selection.mjs';
import { CORE_PROTECTED_PATHS, globToRegExp } from './merge-admission-policy.mjs';
import { isMarkerPath, isMechanicalPath, readMechanicalPolicy } from './component-version-integration-policy.mjs';

const layout = (...dirs) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cloud-app-'));
  for (const dir of dirs) mkdirSync(path.join(root, dir, 'app'), { recursive: true });
  return root;
};

test('the two names, new first', () => {
  assert.equal(CLOUD_APP_OLD, 'apps/clued-cloud');
  assert.equal(CLOUD_APP_NEW, 'apps/whimwren-cloud');
  assert.deepEqual(CLOUD_APP_DIRS, [CLOUD_APP_NEW, CLOUD_APP_OLD]);
});

test('both directory layouts resolve: old only, new only, both (new wins), neither (old, so callers report it missing)', () => {
  for (const [dirs, expected] of [[[CLOUD_APP_OLD], CLOUD_APP_OLD], [[CLOUD_APP_NEW], CLOUD_APP_NEW],
    [[CLOUD_APP_OLD, CLOUD_APP_NEW], CLOUD_APP_NEW], [[], CLOUD_APP_OLD]]) {
    const root = layout(...dirs);
    try {
      assert.equal(cloudAppDir(root), expected, JSON.stringify(dirs));
      assert.equal(cloudAppPath(root, 'app', 'x.ts'), path.join(root, expected, 'app', 'x.ts'));
      assert.equal(cloudPathIn(root, 'apps/clued-cloud/app/x.ts'), `${expected}/app/x.ts`);
      assert.equal(cloudPathIn(root, 'apps/whimwren-cloud/app/x.ts'), `${expected}/app/x.ts`);
      assert.equal(cloudPathIn(root, 'apps/clued-cloud'), expected);
      assert.equal(cloudPathIn(root, 'docs/apps/clued-cloud/x.md'), 'docs/apps/clued-cloud/x.md');
      assert.equal(cloudPathIn(root, 'apps/whimwren-cloud-other/x'), 'apps/whimwren-cloud-other/x');
      assert.equal(cloudPackageJson(root), path.join(root, expected, 'package.json'));
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
  // An injected exists() decides the same way.
  assert.equal(cloudAppDir('/r', { exists: (p) => p.endsWith('whimwren-cloud') }), CLOUD_APP_NEW);
  assert.equal(cloudAppDir('/r', { exists: () => false }), CLOUD_APP_OLD);
  assert.equal(cloudAppDir(REPO_ROOT), cloudPathIn(REPO_ROOT, CLOUD_APP_OLD), 'this checkout resolves to one of the two');
});

test('canonical form, mirror and aliases', () => {
  assert.equal(canonicalCloudPath('apps/whimwren-cloud/tests/a.test.mjs'), 'apps/clued-cloud/tests/a.test.mjs');
  assert.equal(canonicalCloudPath('apps/clued-cloud/tests/a.test.mjs'), 'apps/clued-cloud/tests/a.test.mjs');
  assert.equal(canonicalCloudPath('apps\\whimwren-cloud\\x.ts'), 'apps/clued-cloud/x.ts');
  assert.equal(canonicalCloudPath('apps/whimwren-connect/x.ts'), 'apps/whimwren-connect/x.ts');
  assert.equal(cloudPathMirror('apps/clued-cloud/**'), 'apps/whimwren-cloud/**');
  assert.equal(cloudPathMirror('apps/whimwren-cloud'), 'apps/clued-cloud');
  assert.equal(cloudPathMirror('apps/whimwren-cloudy/x'), null);
  assert.equal(cloudPathMirror('scripts/ci/x.mjs'), null);
  assert.deepEqual(cloudPathAliases('apps/clued-cloud/a'), ['apps/clued-cloud/a', 'apps/whimwren-cloud/a']);
  assert.deepEqual(cloudPathAliases('docs/a'), ['docs/a']);
  assert.deepEqual(withCloudAliases(['a', 'apps/clued-cloud/x/**', 'apps/whimwren-cloud/x/**', 'b']),
    ['a', 'apps/clued-cloud/x/**', 'apps/whimwren-cloud/x/**', 'b']);
});

test('a command-line app directory that is gone swaps to the sibling that exists', () => {
  const root = layout(CLOUD_APP_NEW);
  try {
    const old = path.join(root, CLOUD_APP_OLD).split(path.sep).join('/');
    assert.equal(existingCloudDir(old), path.join(root, CLOUD_APP_NEW).split(path.sep).join('/'));
    assert.equal(existingCloudDir(path.join(root, CLOUD_APP_NEW)), path.join(root, CLOUD_APP_NEW));
    assert.equal(existingCloudDir(path.join(root, 'apps/other')), path.join(root, 'apps/other'));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('the app directory of a commit, from git ls-tree, before and after a git mv', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cloud-app-git-'));
  const git = (...args) => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd: root, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  try {
    git('init', '-q');
    mkdirSync(path.join(root, CLOUD_APP_OLD), { recursive: true });
    writeFileSync(path.join(root, CLOUD_APP_OLD, 'package.json'), '{}\n');
    git('add', '.'); git('commit', '-qm', 'old');
    const before = git('rev-parse', 'HEAD');
    git('mv', CLOUD_APP_OLD, CLOUD_APP_NEW); git('commit', '-qm', 'move');
    const after = git('rev-parse', 'HEAD');
    assert.equal(cloudAppDirAt(root, before), CLOUD_APP_OLD);
    assert.equal(cloudAppDirAt(root, after), CLOUD_APP_NEW);
    assert.equal(cloudPathAt(root, before, 'apps/whimwren-cloud/package.json'), 'apps/clued-cloud/package.json');
    assert.equal(cloudPathAt(root, after, 'apps/clued-cloud/package.json'), 'apps/whimwren-cloud/package.json');
    assert.equal(cloudAppDirAt(root, '0'.repeat(40)), null);
    assert.equal(cloudPathAt(root, '0'.repeat(40), 'apps/clued-cloud/x'), 'apps/clued-cloud/x');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('the selector picks the same suites for a changed file under either prefix', () => {
  const sample = ['apps/clued-cloud/worker/continuity.ts', 'apps/clued-cloud/supabase/migrations/20990101000000_x.sql',
    'apps/clued-cloud/scripts/release-plan.mjs', 'apps/clued-cloud/package.json', 'apps/clued-cloud/tests/x.test.mjs'];
  for (const file of sample) {
    const moved = file.replace(CLOUD_APP_OLD, CLOUD_APP_NEW);
    for (const check of Object.keys(SUITES)) {
      const before = selectSuites(check, [file]).suites, after = selectSuites(check, [moved]).suites;
      assert.deepEqual(after, before, `${check}: ${moved}`);
    }
    assert.ok(Object.keys(SUITES).some((check) => selectSuites(check, [moved]).suites.length > 0), `${moved} selects something`);
  }
  // Every app-directory glob of every suite is listed under both prefixes.
  for (const [check, suites] of Object.entries(SUITES)) for (const [id, globs] of Object.entries(suites)) {
    for (const glob of globs) {
      const mirror = cloudPathMirror(glob);
      if (mirror !== null) assert.ok(globs.includes(mirror), `${check}/${id}: ${glob} without ${mirror}`);
    }
  }
});

test('a suite command whose cwd is the app directory runs in whichever directory the checkout has', () => {
  for (const dirs of [[CLOUD_APP_OLD], [CLOUD_APP_NEW]]) {
    const root = layout(...dirs);
    try {
      assert.equal(commandIn(root, { cwd: 'apps/clued-cloud', argv: ['node', 'x'] }).cwd, dirs[0]);
      assert.equal(commandIn(root, { cwd: 'apps/clued-cloud/evals', argv: ['node', 'x'] }).cwd, `${dirs[0]}/evals`);
      assert.equal(commandIn(root, { cwd: '.', argv: ['node', 'x'] }).cwd, '.');
      // A dependency file named under the old prefix is looked for where the app is.
      mkdirSync(path.join(root, dirs[0], 'node_modules', 'typescript'), { recursive: true });
      writeFileSync(path.join(root, dirs[0], 'node_modules', 'typescript', 'package.json'), '{}');
      assert.equal(appDependencyGap(root, ['apps/clued-cloud/node_modules/typescript/package.json'], {}), null);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
});

test('merge admission protects the same app files under both prefixes', () => {
  const protectedBy = (file) => CORE_PROTECTED_PATHS.some((pattern) => globToRegExp(pattern).test(file));
  for (const file of ['scripts/release-plan.mjs', 'package.json', 'package-lock.json', 'wrangler.production.jsonc', 'wrangler.jsonc',
    'app/supabase-public-config.ts']) {
    assert.ok(protectedBy(`${CLOUD_APP_OLD}/${file}`), `${CLOUD_APP_OLD}/${file}`);
    assert.ok(protectedBy(`${CLOUD_APP_NEW}/${file}`), `${CLOUD_APP_NEW}/${file}`);
  }
  for (const file of ['worker/index.ts', 'tests/x.test.mjs']) {
    assert.equal(protectedBy(`${CLOUD_APP_OLD}/${file}`), false);
    assert.equal(protectedBy(`${CLOUD_APP_NEW}/${file}`), false);
  }
});

test('the generated-file list, written under the old prefix, also covers the new one', () => {
  const policy = readMechanicalPolicy(REPO_ROOT);
  assert.ok(isMechanicalPath(policy, 'apps/clued-cloud/worker/generated/components.ts'));
  assert.ok(isMechanicalPath(policy, 'apps/whimwren-cloud/worker/generated/components.ts'));
  assert.equal(isMechanicalPath(policy, 'apps/whimwren-cloud/worker/index.ts'), false);
  assert.ok(isMarkerPath(policy, 'apps/whimwren-cloud/scripts/storage-google-redirect-cutover.mjs'));
});
