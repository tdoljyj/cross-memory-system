// The red PR scanner's pure half (task 8b5b3ef4 1a): classification and the
// tick-facing runner, both without a database. The database side lives in
// migration 20270102163000_red_pr_report_v1.sql.
import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyRedCheckRuns, runRedPrReport } from '../../../scripts/ci/whimwren-red-pr-report.mjs';

const HEAD = 'a'.repeat(40);
const run = (name, conclusion, output) => ({ name, conclusion, ...(output ? { output } : {}) });

test('no failing check is not red', () => {
  assert.deepEqual(classifyRedCheckRuns([run('tests', 'success'), run('whimwren-admission-verified', 'success')]),
    { red: false, reasons: [], kind: null });
  assert.deepEqual(classifyRedCheckRuns([]), { red: false, reasons: [], kind: null });
  assert.deepEqual(classifyRedCheckRuns(undefined), { red: false, reasons: [], kind: null });
});

test('queued and cancelled runs are not red', () => {
  const verdict = classifyRedCheckRuns([run('tests', 'queued'), run('lint', 'cancelled'), run('admission', 'in_progress')]);
  assert.equal(verdict.red, false);
});

test('admission red with authorization-only reasons is a formality', () => {
  const verdict = classifyRedCheckRuns([
    run('tests', 'success'),
    run('whimwren-admission-verified', 'failure', { title: 'REJECTED', summary: 'not admitted: head_authorization_required; independent_review_required.' }),
  ]);
  assert.equal(verdict.red, true);
  assert.equal(verdict.kind, 'formality');
  assert.deepEqual(verdict.reasons.sort(), ['head_authorization_required', 'independent_review_required']);
});

test('no_live_claim is a formality reason too', () => {
  const verdict = classifyRedCheckRuns([
    run('whimwren-admission-verified', 'failure', { summary: 'resolve_pr_claim says no_live_claim for this head.' }),
  ]);
  assert.equal(verdict.kind, 'formality');
  assert.deepEqual(verdict.reasons, ['no_live_claim']);
});

test('another failing check makes it a fix', () => {
  const verdict = classifyRedCheckRuns([
    run('tests', 'failure'),
    run('whimwren-admission-verified', 'failure', { summary: 'not admitted: head_authorization_required.' }),
  ]);
  assert.equal(verdict.kind, 'fix');
  assert.deepEqual(verdict.reasons.sort(), ['head_authorization_required', 'tests']);
});

test('admission red without parseable authorization-only reasons is a fix', () => {
  const verdict = classifyRedCheckRuns([
    run('whimwren-admission-verified', 'failure', { summary: 'the source head moved; verify again.' }),
  ]);
  assert.equal(verdict.kind, 'fix');
  assert.deepEqual(verdict.reasons, []);
});

test('the runner reports every open PR and skips on a missing environment', async () => {
  assert.deepEqual(await runRedPrReport({ env: {}, rpc: async () => { throw new Error('unused'); }, repository: 'a/b' }),
    { status: 'skipped', reason: 'environment' });
  const asked = [];
  const calls = [];
  const fetchImpl = async (url, init) => {
    const path = String(url).replace('https://api.github.com', '');
    calls.push({ path, authorization: init.headers.authorization });
    if (path.startsWith('/repos/o/r/pulls')) {
      return Response.json([{ number: 7, draft: false, head: { sha: HEAD } }]);
    }
    if (path.startsWith(`/repos/o/r/commits/${HEAD}/check-runs`)) {
      return Response.json({ check_runs: [run('whimwren-admission-verified', 'failure', { summary: 'not admitted: head_not_authorized.' })] });
    }
    throw new Error(`unexpected ${path}`);
  };
  const rpc = async (name, input) => { asked.push({ name, input }); return { status: 'ok', reported: true, kind: input.kind }; };
  const logs = [];
  const answer = await runRedPrReport({ env: { GITHUB_TOKEN: 't' }, fetchImpl, rpc, repository: 'o/r', log: line => logs.push(line) });
  assert.equal(answer.status, 'ok');
  assert.equal(answer.reported, 1);
  assert.equal(answer.cleared, 0);
  assert.equal(answer.failed, 0);
  assert.equal(asked.length, 1);
  assert.equal(asked[0].name, 'whimwren_red_pr_report_v1');
  assert.deepEqual(asked[0].input, { repository: 'o/r', pr_number: 7, head_sha: HEAD, draft: false, red: true,
    reasons: ['head_not_authorized'], kind: 'formality', scope: 'global' });
  assert.equal(calls[0].authorization, 'Bearer t');
  assert.deepEqual(logs.at(-1), { red_pr_report: { repository: 'o/r', pulls: 1, reported: 1, cleared: 0, failed: 0 } });
});

test('one bad PR never stops the others', async () => {
  const fetchImpl = async url => {
    const path = String(url).replace('https://api.github.com', '');
    if (path.startsWith('/repos/o/r/pulls')) {
      return Response.json([{ number: 1, head: { sha: HEAD } }, { number: 2, head: { sha: 'bad' } }]);
    }
    if (path.includes('/check-runs')) return Response.json({ check_runs: [] });
    throw new Error(`unexpected ${path}`);
  };
  const asked = [];
  const answer = await runRedPrReport({ env: { GITHUB_TOKEN: 't' }, fetchImpl,
    rpc: async (name, input) => { asked.push(input); return { status: 'ok', reported: true, cleared: true }; },
    repository: 'o/r' });
  assert.equal(answer.reported, 0);
  assert.equal(answer.cleared, 1);
  assert.equal(answer.failed, 1);
  assert.equal(asked.length, 1);
});