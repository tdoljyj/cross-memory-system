// WHIMWREN_FLEET_PREREQ_CACHE_ROOT: the guarded prereq step's cache root override (task e4117208 T4).
//
// Red before the fix: candidate-preflight.mjs does not export prereqCacheRootFromEnv yet.
// Every case is a must: a link that cannot be created fails the test, it is never skipped.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { prereqCacheRootFromEnv } from '../fleet/candidate-preflight.mjs';
import { removeTestDirectory } from '../../../../scripts/ci/test-temp-cleanup.mjs';

test('prereq cache root from env', async t => {
  const tmp = await fs.realpath(os.tmpdir());
  const root = await fs.mkdtemp(path.join(tmp, 'prereq-cache-env-'));
  t.after(() => removeTestDirectory(root));

  await t.test('unset is null', () => {
    assert.equal(prereqCacheRootFromEnv({}), null);
  });

  await t.test('empty is null', () => {
    assert.equal(prereqCacheRootFromEnv({ WHIMWREN_FLEET_PREREQ_CACHE_ROOT: '' }), null);
  });

  await t.test('a directory under the temp dir is returned as an absolute path', async () => {
    const dir = path.join(root, 'cache');
    await fs.mkdir(dir);
    assert.equal(prereqCacheRootFromEnv({ WHIMWREN_FLEET_PREREQ_CACHE_ROOT: dir }), dir);
  });

  await t.test('outside the temp dir is null', () => {
    // C:\ProgramData\x is the production cache's neighbourhood; it must never be honoured as an override
    assert.equal(prereqCacheRootFromEnv({ WHIMWREN_FLEET_PREREQ_CACHE_ROOT: 'C:\\ProgramData\\whimwren-t4-outside' }), null);
  });

  await t.test('a link under the temp dir pointing outside is null (a junction on Windows)', async () => {
    // the target is a real directory outside the temp dir: the checkout's own rollout tree
    const outside = fileURLToPath(new URL('../fleet/', import.meta.url));
    const link = path.join(root, 'link-cache');
    try {
      await fs.symlink(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
    } catch (error) {
      assert.fail(`the link could not be created, and this test does not skip: ${error?.code ?? error?.message}`);
    }
    assert.equal(prereqCacheRootFromEnv({ WHIMWREN_FLEET_PREREQ_CACHE_ROOT: link }), null);
  });
});