// PR-A (task 53326f79, plan S8 癸′-2 section 2.1, 四.1): the node's old road is gone from the resident.
// The whole-file list of 2.1 must not exist any more, and the two entry points that stay (the service and the
// companion) must not reach any of them, directly or through the modules they import.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');

// plan 2.1 "整文件删": admission/publication, the train, the duty, the poller and the old dispatch.
export const OLD_ROAD = Object.freeze([
  'executor.mjs', 'engine-windows.mjs', 'queue.mjs', 'ledger.mjs', 'attempts.mjs', 'breaker.mjs', 'classify.mjs',
  'failure-table.json', 'executed-heads.mjs', 'head-scans.mjs', 'resident-requests.mjs', 'stage-timing.mjs', 'archive.mjs',
  'budget-alert.mjs', 'train.mjs', 'train-recovery.mjs', 'role-probe.mjs', 'revocation-maintenance.mjs', 'node-duty.mjs',
  'poller.mjs', 'trigger.mjs', 'pr-candidate.mjs', 'ruleset-backstop.mjs', 'pr-status.mjs', 'main-required-checks.mjs',
  'admission-rerun.mjs', 'front-merge-dispatch.mjs', 'merge-reconcile.mjs', 'merge-reconcile-config.mjs',
]);

const IMPORT = /(?:^|\n)\s*(?:import|export)\s[^'"]*from\s*['"](\.[^'"]+)['"]|(?:^|\n)\s*import\s*['"](\.[^'"]+)['"]/g;

async function importsOf(file) {
  const text = await fs.readFile(file, 'utf8').catch(() => null);
  if (text === null) return null;
  const out = [];
  for (const m of text.matchAll(IMPORT)) out.push(m[1] ?? m[2]);
  return out;
}

// Every module reachable from `entry` through relative static imports (files under src\ only).
async function reachable(entry) {
  const seen = new Set(), queue = [entry];
  while (queue.length) {
    const name = queue.pop();
    if (seen.has(name)) continue;
    seen.add(name);
    const imports = await importsOf(path.join(SRC, name));
    for (const spec of imports ?? []) {
      if (!spec.startsWith('.')) continue;
      const resolved = path.basename(spec).endsWith('.json') ? path.basename(spec) : path.basename(spec.endsWith('.mjs') ? spec : `${spec}.mjs`);
      if (!seen.has(resolved)) queue.push(resolved);
    }
  }
  return seen;
}

test('PR-A structure: every module of plan 2.1 is gone from the resident source', async () => {
  const present = [];
  for (const name of OLD_ROAD) {
    const ok = await fs.access(path.join(SRC, name)).then(() => true, () => false);
    if (ok) present.push(name);
  }
  assert.deepEqual(present, [], `still present: ${present.join(', ')}`);
});

test('PR-A structure: neither the service nor the companion reaches a module of the old road', async () => {
  const problems = [];
  for (const entry of ['service-main.mjs', 'companion-main.mjs']) {
    assert.ok(await fs.access(path.join(SRC, entry)).then(() => true, () => false), `${entry} must stay`);
    const reach = await reachable(entry);
    for (const name of OLD_ROAD) if (reach.has(name)) problems.push(`${entry} -> ${name}`);
  }
  assert.deepEqual(problems, [], `old road reachable: ${problems.join(', ')}`);
});

// task a423a4fe: the node's old train leftovers are gone (policy train block, host-capacity, the shadow review tool).
test('a423a4fe structure: the old train modules, tools and policy exports are gone', async () => {
  const HERE = path.join(SRC, '..');
  for (const rel of ['src/host-capacity.mjs', 'tools/train-shadow-review.mjs']) {
    assert.equal(await fs.access(path.join(HERE, rel)).then(() => true, () => false), false, `${rel} must not exist`);
  }
  const policy = await import('../src/policy.mjs');
  for (const name of ['FLEET_TRAIN', 'TRAIN_DEFAULTS', 'validateTrain', 'validateTrainV8', 'trainProtocolVersion']) {
    assert.equal(Object.hasOwn(policy, name), false, `policy.mjs must not export ${name}`);
  }
  assert.ok(policy.LEGACY_POLICY_KEYS.includes('train'), 'train is a legacy policy key: read, dropped');
});

// windows/companion-maintenance.ps1 reads status.train.enabled (off, shadow or on, else MAINTENANCE_TRAIN_UNKNOWN): the stub stays.
test('a423a4fe structure: the status board keeps the train stub {enabled: off, last: null}', async () => {
  const { StatusBoard } = await import('../src/status.mjs');
  assert.deepEqual(new StatusBoard().content.train, { enabled: 'off', last: null });
});
