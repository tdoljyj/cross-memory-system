import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { CORE_PROTECTED_PATHS } from './merge-admission-policy.mjs';
import { SUITES, selectSuites } from './ci-required-selection.mjs';
import { CLOUD_APP, REPO_ROOT, canonicalCloudPath, cloudAppDir, cloudAppPath, cloudPackageJson, cloudPathAliases, cloudPathIn, withCloudAliases } from './cloud-app.mjs';

test('the application has one directory, and every helper answers with it', () => {
  assert.equal(CLOUD_APP, 'apps/whimwren-cloud');
  assert.equal(cloudAppDir('/r'), CLOUD_APP);
  assert.equal(cloudAppPath('/r', 'app', 'x.ts'), path.join('/r', CLOUD_APP, 'app', 'x.ts'));
  assert.equal(cloudPackageJson(), path.join(REPO_ROOT, CLOUD_APP, 'package.json'));
});

test('a path written before the move is read as its new spelling, everything else as is', () => {
  const before = 'apps/clued-cloud';
  assert.equal(canonicalCloudPath(`${before}/tests/a.test.mjs`), `${CLOUD_APP}/tests/a.test.mjs`);
  assert.equal(canonicalCloudPath(before), CLOUD_APP);
  assert.equal(canonicalCloudPath('apps\\whimwren-cloud\\x.ts'), `${CLOUD_APP}/x.ts`);
  for (const file of [`${before}y/x`, 'apps/whimwren-connect/x.ts', 'docs/a']) assert.equal(canonicalCloudPath(file), file);
  assert.deepEqual(cloudPathAliases(`${CLOUD_APP}/a`), [`${CLOUD_APP}/a`]);
  assert.deepEqual(withCloudAliases(['a', `${before}/x/**`, `${CLOUD_APP}/x/**`, 'b']), ['a', `${CLOUD_APP}/x/**`, 'b']);
  assert.equal(cloudPathIn('/r', `${before}/evals`), `${CLOUD_APP}/evals`);
});

test('every suite glob names the new directory, and an application file selects something', () => {
  for (const suites of Object.values(SUITES)) for (const globs of Object.values(suites)) {
    for (const glob of globs) assert.equal(glob, canonicalCloudPath(glob));
  }
  for (const file of ['worker/continuity.ts', 'supabase/migrations/20990101000000_x.sql', 'scripts/release-plan.mjs', 'package.json', 'tests/x.test.mjs']) {
    assert.ok(Object.keys(SUITES).some((check) => selectSuites(check, [`${CLOUD_APP}/${file}`]).suites.length > 0), file);
  }
});

test('merge admission protects the application files that decide a release', () => {
  const protectedPatterns = CORE_PROTECTED_PATHS.filter((entry) => entry.startsWith(`${CLOUD_APP}/`));
  for (const entry of ['scripts/**', 'package.json', 'package-lock.json', 'wrangler*.jsonc', 'app/supabase-public-config.ts']) {
    assert.ok(protectedPatterns.includes(`${CLOUD_APP}/${entry}`), entry);
  }
});
