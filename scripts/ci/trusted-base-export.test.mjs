// The test jobs' offline trusted base export: the three folders at the local commit, and a missing commit is a local
// candidate diagnostic. (T7/T8 of the former trivy-cache.test.mjs. 戊′ moved trivy to whimwren-boarding.yml on GitHub-hosted
// machines, which download the DB on every run, so the node DB cache helper scripts/ci/trivy-cache.mjs and its tests went
// with the self-hosted job.)
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { cloudPackageJson } from './cloud-app.mjs'; // Whimwren 改名 B5-T1 过渡：yaml 从实际存在的云端应用目录取

const root = fileURLToPath(new URL('../../', import.meta.url));
const yaml = createRequire(cloudPackageJson())('yaml');
const workflow = (name) => yaml.parse(readFileSync(path.join(root, '.github/workflows', name), 'utf8'));
const linux = workflow('whimwren-required-tests.yml');
const windows = workflow('whimwren-required-tests-windows.yml');
const forward = (value) => value.split(path.sep).join('/');
// Use Git for Windows bash, even when the machine also has WSL.
const bash = process.platform === 'win32'
  ? path.resolve(execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim(), '../../../bin/bash.exe') : 'bash';

function scratch(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'whimwren-trusted-export-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function put(file, data) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, data);
}

function exportFixture(t) {
  const dir = scratch(t);
  const candidate = path.join(dir, 'candidate');
  mkdirSync(candidate);
  const config = path.join(dir, 'gitconfig');
  put(config, '[user]\nname = CI fixture\nemail = fixture@invalid\n[commit]\ngpgSign = false\n[core]\nhooksPath =\nautocrlf = false\n');
  const env = { ...process.env, GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' };
  const git = (...args) => execFileSync('git', ['-C', candidate, ...args], { env, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  const files = ['scripts/ci/test.txt', 'config/test.txt', '.github/test.txt', 'outside.txt'];
  for (const file of files) put(path.join(candidate, file), `base: ${file}\n`);
  git('add', '.');
  git('commit', '-qm', 'fixture');
  const sha = git('rev-parse', 'HEAD');
  git('remote', 'add', 'origin', path.join(dir, 'nonexistent-remote'));
  git('update-ref', 'refs/remotes/origin/main', sha);
  put(path.join(candidate, files[0]), 'untrusted worktree edit');
  const run = (step, ref, trusted = path.join(dir, 'trusted')) => {
    put(path.join(trusted, 'leftover.txt'), 'old output');
    // actions/checkout starts by fetching the ref from its origin even if another checkout has the object.
    const result = step.uses
      ? spawnSync('git', ['-C', candidate, 'fetch', 'origin', ref], { env, encoding: 'utf8' })
      : spawnSync(bash, ['--noprofile', '--norc', '-eo', 'pipefail', '-c', step.run], {
        cwd: dir, env: { ...env, ...step.env, GITHUB_WORKSPACE: forward(dir), TRUSTED_REF: ref }, encoding: 'utf8',
      });
    return { code: result.status, text: (result.stdout ?? '') + (result.stderr ?? '') };
  };
  return { dir, candidate, files, sha, git, run };
}

const archiveStep = (job) => job.steps.find((step) => /(?:Check out|Export) the trusted base/.test(step.name ?? ''));

test('T7 offline trusted base export uses only the three folders at the local commit', (t) => {
  const f = exportFixture(t);
  for (const [step, ref] of [[archiveStep(linux.jobs['ci-suites']), 'main'], [archiveStep(windows.jobs['ci-suites-windows']), f.sha]]) {
    const r = f.run(step, ref);
    assert.equal(r.code, 0, JSON.stringify(r));
    const trusted = path.join(f.dir, 'trusted');
    assert.deepEqual(readdirSync(trusted).sort(), ['.github', 'config', 'scripts']);
    for (const file of f.files.slice(0, 3)) assert.equal(readFileSync(path.join(trusted, file), 'utf8'), `base: ${file}\n`);
  }
});

test('T8 missing trusted base commit fails with a local candidate diagnostic', (t) => {
  const f = exportFixture(t);
  const missing = 'a'.repeat(40);
  const r = f.run(archiveStep(linux.jobs['ci-suites']), missing);
  assert.equal(r.code, 1, JSON.stringify(r));
  assert.ok(r.text.includes(missing), r.text);
  assert.match(r.text, /trusted baseline commit is missing from the candidate checkout/);
});
