import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { previousInterfaceCheck, PREVIOUS_INTERFACE_TIMEOUT_MS } from '../../../../work/independent-ci-resident-v1/rollout/fleet/previous-interface-check.mjs';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const testReader = fileURLToPath(import.meta.url);

test('第 36 代接口在候选提交的迁移上真跑且零跳过', async () => {
  const commit = execFileSync('git', ['rev-parse', '--verify', 'HEAD^{commit}'], { cwd: root, encoding: 'utf8' }).trim();
  const previous = { commit: '5c5495f2e63f8a310336e9f1ede85d53257169d3' };
  const result = await previousInterfaceCheck({ root, commit, previous, timeoutMs: PREVIOUS_INTERFACE_TIMEOUT_MS, testReader });

  assert.equal(result.status, 'PASS');
  assert.equal(result.commit, commit);
  assert.equal(result.previousCommit, previous.commit);
  assert.deepEqual(result.files, [
    'apps/clued-cloud/tests/owner-grants-fleet-accept-door-db.test.mjs',
    'apps/clued-cloud/tests/fleet-delivery-release-db.test.mjs',
  ]);
});
