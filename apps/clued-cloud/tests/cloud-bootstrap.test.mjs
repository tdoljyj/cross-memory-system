import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

// Whimwren rename B5a PR-C (task 489152fa): the one-off bootstrap workflow (PLAN-489152fa-B5a §七 PR-C).
// It exists only until PR-B merges; these tests travel with the file and are deleted with it.
const require = createRequire(new URL('../package.json', import.meta.url));
const { parse } = require('yaml');

const ROOT = path.resolve(fileURLToPath(new URL('.', import.meta.url)), '../../..');
const FILE = '.github/workflows/whimwren-cloud-bootstrap.yml';
const text = fs.readFileSync(path.join(ROOT, FILE), 'utf8');
const doc = parse(text);
// YAML reads the bare key `on` as the boolean true in some schemas; accept both.
const triggers = doc.on ?? doc.true ?? doc[true];
const jobs = Object.entries(doc.jobs ?? {});
assert.equal(jobs.length, 1, 'the bootstrap is a single job');
const [jobId, job] = jobs[0];
const steps = job.steps ?? [];
const runs = steps.map((step) => (typeof step.run === 'string' ? step.run : ''));

// A Cloudflare write: wrangler subcommands that create/deploy/write, secret writes, deletes, non-GET verbs.
const WRITE = /\bqueues\s+create\b|\br2\s+bucket\s+create\b|\bsecret\s+put\b|\bsecret\s+bulk\b|\bsecret\s+delete\b|\bdelete\b|\bdeploy\b|-X\s+(?:POST|PUT|PATCH|DELETE)\b/i;
// The pinned wrangler path legitimately contains the app directory name apps/clued-cloud; that is a checkout path,
// not a Cloudflare target, so the lookbehind lets it pass and still catches every real old-name target.
const OLD_NAMES = /(?<!apps\/)clued-(?:cloud|connect|storage-pdf|storage-jobs)\b/;

test('the bootstrap workflow is manual-only', () => {
  assert.deepEqual(Object.keys(triggers ?? {}), ['workflow_dispatch'], 'only workflow_dispatch triggers it');
  assert.equal(doc.name, 'whimwren-cloud-bootstrap');
});

test('the mode input carries exactly probe, create and secrets-dry-run and defaults to probe', () => {
  const inputs = triggers.workflow_dispatch.inputs ?? {};
  const mode = inputs.mode ?? {};
  assert.equal(mode.type, 'choice');
  assert.deepEqual([...(mode.options ?? [])], ['probe', 'create', 'secrets-dry-run']);
  assert.equal(mode.default, 'probe');
  assert.ok(inputs.confirm, 'the confirm input exists for create mode');
});

test('the workflow grants only contents: read and runs in whimwren-release', () => {
  assert.deepEqual(doc.permissions, { contents: 'read' });
  assert.equal(job.environment, 'whimwren-release');
  assert.equal(job['runs-on'], 'ubuntu-24.04');
  assert.ok(Number(job['timeout-minutes']) > 0, 'the job carries a timeout');
});

test('every step with a Cloudflare write command is limited to mode create', () => {
  for (const [index, step] of steps.entries()) {
    if (typeof step.run !== 'string' || !WRITE.test(step.run)) continue;
    const condition = String(step.if ?? '');
    assert.match(condition, /inputs\.mode\s*==\s*'create'/,
      `step ${index + 1} (${step.name ?? step.uses ?? 'run'}) writes but is not limited to mode create`);
    assert.match(condition, /steps\.guard\.outcome\s*==\s*'success'/,
      `step ${index + 1} also depends on the confirm guard`);
  }
});

test('the probe and secrets-dry-run paths carry no write command at all', () => {
  // probe runs in every mode (no create-only condition); secrets-dry-run runs only there.
  // Neither may contain a write: that is exactly what the previous test enforces for unconditional steps.
  for (const [index, step] of steps.entries()) {
    if (typeof step.run !== 'string') continue;
    const limitedToCreate = String(step.if ?? '').includes("inputs.mode == 'create'");
    if (limitedToCreate) continue;
    assert.doesNotMatch(step.run, WRITE, `step ${index + 1} (${step.name ?? 'run'}) is not create-only but carries a write command`);
  }
});

test('no step resolves wrangler through npx; every wrangler use is the pinned cli.js', () => {
  assert.doesNotMatch(text, /\bnpx\b/, 'npx is forbidden (b9f75f0e pinning rule)');
  // Every path into the wrangler package is the lockfile cli.js; no other wrangler entry is referenced.
  for (const match of text.matchAll(/node_modules\/wrangler(?:\/[A-Za-z0-9_./-]+)?/g)) {
    assert.equal(match[0], 'node_modules/wrangler/wrangler-dist/cli.js', `unpinned wrangler path: ${match[0]}`);
  }
  // No bare `wrangler` command line in any step; the pinned array variable is not a bare command.
  for (const [index, run] of runs.entries()) {
    for (const line of run.split('\n')) {
      const bare = line.trim();
      if (bare.startsWith('#')) continue; // comments may name the tool
      assert.doesNotMatch(bare, /(?:^|[\s;|"'])wrangler\s/,
        `step ${index + 1}: a bare wrangler command instead of the pinned cli.js: ${bare}`);
    }
  }
});

test('no write command targets an old clued-* name', () => {
  for (const [index, step] of steps.entries()) {
    if (typeof step.run !== 'string' || !WRITE.test(step.run)) continue;
    assert.doesNotMatch(step.run, OLD_NAMES,
      `step ${index + 1} (${step.name ?? 'run'}) is a write step but names an old Worker, queue or bucket`);
  }
});

test('the Cloudflare credential comes from the WHIMWREN secret and the account id from vars', () => {
  const jobEnv = job.env ?? {};
  assert.equal(jobEnv.CLOUDFLARE_API_TOKEN, '${{ secrets.WHIMWREN_CLOUDFLARE_DEPLOY_TOKEN_V2 }}');
  assert.equal(jobEnv.CLOUDFLARE_ACCOUNT_ID, '${{ vars.WHIMWREN_CLOUDFLARE_ACCOUNT_ID }}');
  assert.doesNotMatch(text, /secrets\.WHIMWREN_CLOUDFLARE_ACCOUNT_ID/, 'the account id is a variable, not a secret');
});

test('the secret drill reads names only: it never puts or bulks a secret', () => {
  const drill = steps.find((step) => typeof step.run === 'string' && step.run.includes('secret list'));
  assert.ok(drill, 'the secrets-dry-run mode lists secret names');
  assert.doesNotMatch(drill.run, /\bsecret\s+put\b|\bsecret\s+bulk\b/, 'the drill never writes a secret');
  assert.match(String(drill.if ?? ''), /inputs\.mode\s*==\s*'secrets-dry-run'/);
});
