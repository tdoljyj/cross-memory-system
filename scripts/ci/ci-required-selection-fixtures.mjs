// Shared fixtures of ci-required-selection*.test.mjs (task 09841669). Not a test file: no test is registered here.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SELECTOR_IMPORTS, SUITE_COMMANDS } from './ci-required-selection.mjs';
import * as selection from './ci-required-selection.mjs';
import { removeTestDirectory } from './test-temp-cleanup.mjs';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export const log = () => {};

export function copyToolchain(root) {
  mkdirSync(path.join(root, 'config'), { recursive: true });
  copyFileSync(path.join(ROOT, 'config/ci-toolchain.json'), path.join(root, 'config/ci-toolchain.json'));
}

export function fixtureGit(root, ...args) {
  const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

export function fixtureBase(root) {
  fixtureGit(root, 'init', '--quiet');
  fixtureWrite(root, '.git/info/exclude', 'node_modules\n/ready\n/release\n/descendant.pid\n/ran-named\n/ran-other\n');
  fixtureGit(root, 'add', '--all');
  fixtureGit(root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '--no-gpg-sign', '-m', 'baseline');
  fixtureGit(root, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
}

export function fixtureWrite(root, file, contents) {
  const absolute = path.join(root, file);
  mkdirSync(path.dirname(absolute), { recursive: true });
  writeFileSync(absolute, contents);
}

export const TARGET_RESIDENT = 'work/independent-ci-resident-v1';

export const TARGET_FLEET = `${TARGET_RESIDENT}/rollout/fleet/test`;

export const TARGET_ACCEPTANCE = `${TARGET_RESIDENT}/rollout/test/fleet-accept-seal.test.mjs`;

export const TARGET_PUBLISH_FIXTURE = `${TARGET_FLEET}/publish-fixtures.mjs`;

export const targetShard = (number) => `${TARGET_RESIDENT}/test/fleet-node-children-${number}.test.mjs`;

export const TARGET_EXPANSIONS = {
  'scripts/ci/self-hosted/node-governance/fixture.test.mjs': '',
  'work/actions-hosted-migration/independent-ci-v1/test/fixture.test.mjs': '',
  'apps/whimwren-connect/tests/fixture.test.mjs': '',
  'apps/whimwren-cloud/tests/fixture.test.mjs': '',
  'apps/whimwren-cloud/scripts/select-tests.mjs': 'console.log("tests/fixture.test.mjs");\n',
  [targetShard(1)]: '', [targetShard(2)]: '', [targetShard(3)]: '', [TARGET_ACCEPTANCE]: '',
};

export const TARGET_RETRIGGER = 'scripts/ci/retrigger-counter.test.mjs';

export function pidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
}

export async function waitForSlotFixture(runOrRuns, condition) {
  const runs = Array.isArray(runOrRuns) ? runOrRuns : [runOrRuns];
  while (!condition()) {
    for (const run of runs) {
      if (run.watchError) throw run.watchError;
      assert.ok(!run.closed, `fixture never reached the expected state: ${run.output()}`);
    }
    await once(runs[0].changes, 'change');
  }
}

export const packedCommand = (command, argv, total, seconds) => selection.packShards([{ id: 'fixture', command, argv }], { total, seconds })[0];

// A real run through the reporter: the failure shapes round 2 found masked.
// The fixture is its own test run, not part of this one (as run-tests.mjs does).
export const childEnv = () => { const env = { ...process.env }; delete env.NODE_TEST_CONTEXT; return env; };

// A candidate checkout whose selector is the trusted one, optionally with the suite's command list replaced.
export function candidateSelector(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'ci-pr-commands-'));
  t.after(() => removeTestDirectory(root));
  const dir = path.join(root, 'scripts/ci');
  mkdirSync(dir, { recursive: true });
  copyToolchain(root);
  const source = readFileSync(path.join(ROOT, 'scripts/ci/ci-required-selection.mjs'), 'utf8');
  for (const name of SELECTOR_IMPORTS) copyFileSync(path.join(ROOT, 'scripts/ci', name), path.join(dir, name));
  const change = (id, commands) => writeFileSync(path.join(dir, 'ci-required-selection.mjs'),
    commands === undefined ? source : `${source}\nSUITE_COMMANDS[${JSON.stringify(id)}] = ${JSON.stringify(commands)};\n`);
  change();
  return { root, dir, change };
}

// The files a trusted list names, empty, in a fixture checkout: a listed file the checkout lacks fails the suite (f44b11aa).
export function withListedFiles(root, commands) {
  for (const command of commands) {
    for (const file of selection.filterCommand(command, command.argv, new Set()).accepts.filter((name) => !/[*?\[\]{}]/.test(name))) {
      mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      if (!existsSync(path.join(root, file))) writeFileSync(path.join(root, file), '');
    }
  }
}

export function asQuarantine(known) { return Object.entries(known).flatMap(([suite, entries]) => entries.map((entry) => ({ suite, ...entry }))); }
