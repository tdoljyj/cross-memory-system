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

test('the mode input carries exactly probe, create, secrets-dry-run and secrets-move and defaults to probe', () => {
  const inputs = triggers.workflow_dispatch.inputs ?? {};
  const mode = inputs.mode ?? {};
  assert.equal(mode.type, 'choice');
  // Task 489152fa B5a PR-B1: secrets-move is the one-time move; the three earlier modes keep their place and order.
  assert.deepEqual([...(mode.options ?? [])], ['probe', 'create', 'secrets-dry-run', 'secrets-move']);
  assert.equal(mode.default, 'probe');
  assert.ok(inputs.confirm, 'the confirm input exists for create and secrets-move modes');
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
  assert.doesNotMatch(text, /secrets\.WHIMWREN_CLOUDFLARE_ACCOUNT_ID/, 'the account id is a variable, not a secret');
});

// B5a-C fix (review items 1-2): the token must live only in the steps that touch Cloudflare, and the
// Worker existence check must distinguish "not found" from any other failure.
test('the Cloudflare credential is step-level: no job env, every holder carries the exact secret', () => {
  const jobEnv = job.env ?? {};
  assert.equal(jobEnv.CLOUDFLARE_API_TOKEN, undefined, 'the token must not sit at job level');
  assert.equal(jobEnv.CLOUDFLARE_ACCOUNT_ID, undefined, 'the account id must not sit at job level');
  const TOKEN = '${{ secrets.WHIMWREN_CLOUDFLARE_DEPLOY_TOKEN_V2 }}';
  const ACCOUNT = '${{ vars.WHIMWREN_CLOUDFLARE_ACCOUNT_ID }}';
  let holders = 0;
  for (const [index, step] of steps.entries()) {
    if ((step.env ?? {}).CLOUDFLARE_API_TOKEN !== TOKEN) continue;
    holders += 1;
    assert.equal(step.env.CLOUDFLARE_ACCOUNT_ID, ACCOUNT, `step ${index + 1} carries the token but not the account id`);
    assert.equal(step.env.BASH_ENV, '', `step ${index + 1} holds the token without BASH_ENV cleared (57445713)`);
    assert.equal(step.env.NODE_OPTIONS, '', `step ${index + 1} holds the token without NODE_OPTIONS cleared (b9f75f0e)`);
  }
  // guard, probe, create, final assertion, secrets-move, secrets-dry-run: exactly six steps touch Cloudflare.
  assert.equal(holders, 6, 'exactly the six Cloudflare steps carry the step-level token');
});

test('the dependency-install and checkout steps never see the Cloudflare credential', () => {
  // Judge each step by what it runs or uses, not by its display name.
  let checked = 0;
  for (const [index, step] of steps.entries()) {
    const body = `${step.uses ?? ''}\n${step.run ?? ''}`;
    if (!/actions\/checkout|actions\/setup-node|ci-deps\.mjs install|ci-temporary-storage|actions\/upload-artifact/.test(body)) continue;
    checked += 1;
    const label = String(step.name ?? step.uses ?? `step ${index + 1}`);
    assert.equal((step.env ?? {}).CLOUDFLARE_API_TOKEN, undefined, `${label} must not see the token`);
    assert.equal((step.env ?? {}).CLOUDFLARE_ACCOUNT_ID, undefined, `${label} must not see the account id`);
  }
  // checkout, setup-node, ci-temporary-storage, ci-deps install, upload-artifact
  assert.ok(checked >= 5, `expected the five non-Cloudflare setup steps to be checked, saw ${checked}`);
});

test('the Worker existence check reads HTTP status: deploy only on 404, fail on anything else', () => {
  const create = steps.find((step) => typeof step.run === 'string' && step.run.includes('deploy --config'));
  assert.ok(create, 'the create step deploys the shells');
  const run = create.run;
  assert.match(run, /http_code/, 'the existence check reads the HTTP status code');
  assert.doesNotMatch(run, /deployments\s+status\s+--name\s+"\$name"\s*>\/dev\/null\s+2>&1/,
    'the exit-code-only existence check is gone (it could not tell a read failure from a missing script)');
  // The decision must be explicit: 404 deploys, anything else exits 1.
  // The curl call spans several lines with backslash continuations: join them before matching.
  const joined = run.replace(/\\\r?\n\s*/g, ' ');
  const code = joined.match(/code=\$\(curl[^\n]*workers\/scripts\/\$name[^\n]*/);
  assert.ok(code, 'the check curls accounts/.../workers/scripts/$name');
  assert.match(code[0], /-o\s+\/dev\/null/, 'the existence check discards the body');
  assert.match(code[0], /-w\s+'%\{http_code\}'/, 'the existence check prints the HTTP status code');
  assert.match(run, /if\s+\[\s*"\$code"\s+=\s+"200"\s*\]/, 'HTTP 200 (already there) takes the skip branch');
  assert.match(run, /if\s+\[\s*"\$code"\s+=\s+"404"\s*\]/, 'only HTTP 404 takes the deploy branch');
  // Order: existence check, then deploy, then read-back.
  const at = (needle) => joined.indexOf(needle);
  assert.ok(at('code=$(curl') >= 0 && at('code=$(curl') < at('deploy --config'), 'the existence check runs before the deploy');
  assert.ok(at('deploy --config') < at('readback=$(curl'), 'the read-back runs after the deploy');
  const guard = run.split('\n').find((line) => /^\s*echo "::error::Worker \$name existence check returned HTTP/.test(line));
  assert.ok(guard, 'any other status prints ::error with the name and the code');
  assert.match(guard, /\$code/);
  const after = run.slice(run.indexOf(guard) + guard.length);
  assert.match(after.split('\n').find((line) => line.trim()) ?? '', /exit\s+1/, 'any other status exits 1');
  // The step keeps pipefail so the { ... } | tee block cannot swallow a failure.
  assert.match(run, /set\s+-euo\s+pipefail/);
});

test('every Worker deploy is read back at once and must serve HTTP 200', () => {
  const create = steps.find((step) => typeof step.run === 'string' && step.run.includes('deploy --config'));
  const run = create.run;
  // The curl call spans several lines with backslash continuations: join them before matching.
  const joined = run.replace(/\\\r?\n\s*/g, ' ');
  assert.match(joined, /readback=\$\(curl[^\n]*workers\/scripts\/\$name/, 'each deploy is followed by a read-back');
  assert.match(run, /if\s+\[\s*"\$readback"\s+!=\s+"200"\s*\]/, 'anything but HTTP 200 on the read-back is a failure');
  const guard = run.split('\n').find((line) => /::error::Worker \$name[^\n]*\$readback/.test(line));
  assert.ok(guard, 'a failed read-back prints ::error naming the Worker and the code');
  // exit 1 on the guard line itself or on the next non-empty line
  const after = run.slice(run.indexOf(guard) + guard.indexOf('::error::'));
  const exitLine = after.split('\n').slice(0, 2).join('\n');
  assert.match(exitLine, /exit\s+1/, 'a failed read-back exits 1');
});

test('the secret drill reads names only: it never puts or bulks a secret', () => {
  const drill = steps.find((step) => typeof step.run === 'string' && step.run.includes('secret list'));
  assert.ok(drill, 'the secrets-dry-run mode lists secret names');
  assert.doesNotMatch(drill.run, /\bsecret\s+put\b|\bsecret\s+bulk\b/, 'the drill never writes a secret');
  assert.match(String(drill.if ?? ''), /inputs\.mode\s*==\s*'secrets-dry-run'/);
});

// Task 489152fa B5a PR-B1: secrets-move is a write mode, so the guard has to admit it and demand its own string.
test('the guard admits secrets-move and refuses it without the confirmation string', () => {
  const guard = steps.find((step) => step.id === 'guard');
  assert.ok(guard, 'the guard step exists');
  assert.match(guard.run, /probe\|create\|secrets-dry-run\|secrets-move\)/, 'the mode whitelist carries secrets-move');
  assert.match(guard.run, /\[ "\$BOOTSTRAP_MODE" = secrets-move \] && \[ "\$BOOTSTRAP_CONFIRM" != move-whimwren-secrets \]/);
  const line = guard.run.split('\n').find((text) => text.includes('mode=secrets-move requires confirm='));
  assert.ok(line, 'a missing confirmation string prints ::error');
  const after = guard.run.slice(guard.run.indexOf(line) + line.length);
  assert.match(`${line}\n${after.split('\n').slice(0, 2).join('\n')}`, /exit\s+1/, 'and exits 1');
});

test('the secrets-move step runs the migration under $CLUED_NODE_BIN, credential cleared, account from vars', () => {
  const move = steps.find((step) => typeof step.run === 'string' && step.run.includes('secret-migration/migrate.mjs'));
  assert.ok(move, 'a step runs the migration script');
  assert.match(String(move.if ?? ''), /inputs\.mode\s*==\s*'secrets-move'/, 'it runs only in that mode');
  assert.match(String(move.if ?? ''), /steps\.guard\.outcome\s*==\s*'success'/, 'and only past the confirmation guard');
  const env = move.env ?? {};
  assert.equal(env.BASH_ENV, '', 'BASH_ENV is cleared (57445713)');
  assert.equal(env.NODE_OPTIONS, '', 'NODE_OPTIONS is cleared (b9f75f0e)');
  assert.equal(env.CLUED_NODE_BIN, '${{ steps.capture-node.outputs.path }}');
  assert.equal(env.CLOUDFLARE_API_TOKEN, '${{ secrets.WHIMWREN_CLOUDFLARE_DEPLOY_TOKEN_V2 }}');
  assert.equal(env.CLOUDFLARE_ACCOUNT_ID, '${{ vars.WHIMWREN_CLOUDFLARE_ACCOUNT_ID }}', 'the account id is a variable');
  assert.match(move.run, /set\s+-euo\s+pipefail/);
  assert.match(move.run, /"\$CLUED_NODE_BIN"\s+scripts\/secret-migration\/migrate\.mjs\s+clued-cloud\s+whimwren-cloud\s+wrangler\.production\.jsonc/,
    'the move runs clued-cloud -> whimwren-cloud under the captured node, with the production config as the text-var source');
  // The read-only listing that follows is the read-back evidence, so it runs after the move and writes nothing.
  const drill = steps.find((step) => typeof step.run === 'string' && step.run.includes('secret list'));
  assert.ok(steps.indexOf(move) < steps.indexOf(drill), 'the name listing runs after the move');
  assert.match(String(drill.if ?? ''), /inputs\.mode\s*==\s*'secrets-move'/, 'secrets-move gets the listing too');
});
