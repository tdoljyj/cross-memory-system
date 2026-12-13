// 9aa556fc: upgrade\mailbox\responses\ only grew. The companion's upgrade lane retires old requests (no answer, no tool run) and deletes
// their answers, keeping the newest three pairs. requests\ is create-only for the companion's account, so the tests make its deletes fail.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { COMPANION_CONFIG_CONTRACT, UPGRADE_REQUEST_EXPIRED, UpgradeLane, validateCompanionConfig } from '../src/companion.mjs';
import { UpgradeMailbox } from '../src/upgrade-mailbox.mjs';
import { UPGRADE_MAILBOX_REQUESTS_UNCONFIRMED, pruneUpgradeMailbox, upgradeRequestRetired } from '../src/upgrade-mailbox-retention.mjs';
import { TEST_NODE, TEST_NODE_SHA, tempRoot } from './helpers.mjs';

const T0 = Date.parse('2026-12-13T08:00:00Z');
const MIN = 60_000;
const OP = '0f3a5c2e-6b1d-4e8f-9a7b-1c2d3e4f5a6b';
const cfg = validateCompanionConfig({ contract: COMPANION_CONFIG_CONTRACT, node: TEST_NODE, nodeProfileSha256: TEST_NODE_SHA, wslExe: 'C:\\Windows\\System32\\wsl.exe',
  powershellExe: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', relayScript: 'C:\\ProgramData\\CluedIndependentCI\\resident\\source\\x\\relay-public.ps1',
  bundleScript: 'C:\\ProgramData\\CluedIndependentCI\\resident\\source\\x\\build-bundle.ps1', windowsSpool: 'C:\\ProgramData\\CluedIndependentCI\\formal-spool',
  distribution: 'Ubuntu-24.04', bridgeManifestSha256: '9'.repeat(64), linuxTool: '/opt/clued-independent-ci/resident-v1/bin/clued-ci-resident-linux' });
const TERMINAL = op => JSON.stringify({ contract: 'x', opId: op, seq: 900, step: 'terminal', kind: 'terminal', outcome: 'SUCCEEDED', code: null,
  upgradeOrdinal: 3, grantId: null, at: '2026-12-13T07:00:00.000Z' });
const FAIL_FIELDS = { ok: false, code: 'UPGRADE_TEST_REFUSED', tool: { exit: 1, status: null }, result: null };

async function addOp(root, opId, { terminal = true, request = true, recover = false } = {}) {
  const dir = path.join(root, 'upgrade', 'ops', opId);
  await fs.mkdir(dir, { recursive: true });
  if (request) await fs.writeFile(path.join(dir, '000-request.json'), JSON.stringify({ opId }));
  if (terminal) await fs.writeFile(path.join(dir, '900-terminal.json'), TERMINAL(opId));
  if (recover) await fs.writeFile(path.join(dir, 'recover-x.json'), '{}');
}

// count answered pairs created one minute apart from T0 (deadline five minutes after creation); the clock ends well after all deadlines.
async function node(t, { count = 5, op = {}, answered = true } = {}) {
  const root = await tempRoot(t);
  let now = T0;
  const box = await UpgradeMailbox.open(path.join(root, 'upgrade', 'mailbox'), () => now);
  await addOp(root, OP, op);
  const ids = [];
  for (let i = 0; i < count; i++) {
    now = T0 + i * MIN;
    const r = await box.send({ kind: 'linux-upgrade-verify', opId: OP, args: { upgradeOrdinal: 2 } });
    if (answered) await box.respond(r, FAIL_FIELDS);
    ids.push(r.requestId);
  }
  now = T0 + 60 * MIN;
  const calls = [];
  const run = async a => { calls.push(a.slice(11)); return { code: 1, stdout: '' }; };
  const refuseRequests = async p => { if (p.includes(`${path.sep}requests${path.sep}`)) throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); await fs.unlink(p); };
  const lane = new UpgradeLane({ cfg, mailbox: box, run, clock: () => now, root, removeFile: refuseRequests });
  return { root, box, ids, calls, lane, refuseRequests, now: () => now, setNow: v => { now = v; },
    names: dir => fs.readdir(path.join(root, 'upgrade', 'mailbox', dir)).then(n => n.sort()) };
}

test('keeps the newest three answered pairs, deletes only older answers', async t => {
  const h = await node(t);
  const result = await pruneUpgradeMailbox({ root: h.root, box: h.box, now: h.now(), remove: h.refuseRequests });
  assert.deepEqual(result.deleted, [h.ids[0], h.ids[1]]);
  assert.equal(result.code, UPGRADE_MAILBOX_REQUESTS_UNCONFIRMED);
  assert.deepEqual(await h.names('responses'), h.ids.slice(2).map(i => `${i}.json`).sort());
  assert.equal((await h.names('requests')).length, 5, 'requests stay: this account cannot delete them');
});

test('an in-flight upgrade pauses the whole round', async t => {
  const h = await node(t, { count: 4 });
  await addOp(h.root, '1f3a5c2e-6b1d-4e8f-9a7b-1c2d3e4f5a6b', { terminal: false });
  const result = await pruneUpgradeMailbox({ root: h.root, box: h.box, now: h.now() });
  assert.equal(result.skipped, 'UPGRADE_IN_PROGRESS');
  assert.deepEqual(result.deleted, []);
  assert.equal((await h.names('responses')).length, 4);
  assert.equal((await h.names('requests')).length, 4);
});

test('a held or stuck operation pauses the round', async t => {
  for (const op of [{ terminal: false, recover: true }, { terminal: false, request: false }]) {
    const h = await node(t, { count: 4 });
    await addOp(h.root, '2f3a5c2e-6b1d-4e8f-9a7b-1c2d3e4f5a6b', op);
    const result = await pruneUpgradeMailbox({ root: h.root, box: h.box, now: h.now() });
    assert.ok(result.skipped, JSON.stringify(result));
    assert.deepEqual(result.deleted, []);
    assert.equal((await h.names('responses')).length, 4);
  }
});

test('a request whose deadline has not passed is never retired', async t => {
  const h = await node(t, { count: 0 });
  let now = T0;
  h.box.clock = () => now;
  const old = [];
  for (let i = 0; i < 2; i++) old.push(await h.box.send({ kind: 'linux-upgrade-verify', opId: OP, args: { upgradeOrdinal: 2 } })); // deadline T0 + 5 min
  await h.box.respond(old[0], FAIL_FIELDS); // old[1] stays unanswered
  const fresh = [];
  for (let i = 1; i <= 3; i++) { now = T0 + i * 1000; fresh.push(await h.box.send({ kind: 'linux-upgrade-verify', opId: OP, args: { upgradeOrdinal: 2 }, timeoutMs: 1000 })); }
  for (const r of fresh) await h.box.respond(r, FAIL_FIELDS);
  h.setNow(T0 + 10_000);
  const result = await pruneUpgradeMailbox({ root: h.root, box: h.box, now: h.now() });
  assert.deepEqual(result.deleted, [], 'the two old ones are outside the newest three but their deadline is still ahead');
  assert.ok((await h.names('responses')).includes(`${old[0].requestId}.json`));
  await h.lane.step();
  assert.ok(h.calls.some(c => c[1] === 'verify'), 'the unanswered live request is still run');
  const answer = JSON.parse(await fs.readFile(path.join(h.box.responses, `${old[1].requestId}.json`), 'utf8'));
  assert.notEqual(answer.code, UPGRADE_REQUEST_EXPIRED);
});

test('fixed-name files are never touched', async t => {
  const h = await node(t);
  const fixed = { 'version-facts.json': '{"a":1}\n', 'roles-public.json': '{"b":2}\n', 'selfcheck.json': '{"c":3}\n' };
  for (const [name, text] of Object.entries(fixed)) await fs.writeFile(path.join(h.box.responses, name), text);
  const result = await pruneUpgradeMailbox({ root: h.root, box: h.box, now: h.now(), remove: h.refuseRequests });
  assert.equal(result.deleted.length, 2);
  for (const [name, text] of Object.entries(fixed)) assert.equal(await fs.readFile(path.join(h.box.responses, name), 'utf8'), text);
});

test('a retired answer does not come back', async t => {
  const h = await node(t);
  await pruneUpgradeMailbox({ root: h.root, box: h.box, now: h.now(), remove: h.refuseRequests });
  await h.lane.step();
  await h.lane.step();
  assert.equal(h.calls.filter(c => c[1] === 'verify').length, 0, 'no retired request is run again');
  assert.deepEqual(await h.names('responses'), h.ids.slice(2).map(i => `${i}.json`).sort(), 'and no answer is written again');
});

test('a failed delete only reports a code', async t => {
  const h = await node(t);
  const remove = async () => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); };
  const result = await pruneUpgradeMailbox({ root: h.root, box: h.box, now: h.now(), remove });
  assert.ok(result.partial && result.code, JSON.stringify(result));
  assert.equal((await h.names('responses')).length, 5);
  const lane = new UpgradeLane({ cfg, mailbox: h.box, run: async () => ({ code: 1, stdout: '' }), clock: h.now, root: h.root, removeFile: remove });
  const step = await lane.step();
  assert.ok(Array.isArray(step.answered), 'the lane still completes its pass');
});

test('the retirement predicate is pure: newest, deadline and operation class all must agree', () => {
  const request = { requestId: 'a', opId: OP, deadline: new Date(T0).toISOString() };
  const view = { newest: new Set(), opClass: new Map([[OP, 'history']]) };
  assert.equal(upgradeRequestRetired(request, view, T0 + 1), true);
  assert.equal(upgradeRequestRetired(request, view, T0), false, 'deadline not passed');
  assert.equal(upgradeRequestRetired(request, { ...view, newest: new Set(['a']) }, T0 + 1), false);
  assert.equal(upgradeRequestRetired(request, { ...view, opClass: new Map() }, T0 + 1), false);
  assert.equal(upgradeRequestRetired({ ...request, opId: null }, { ...view, opClass: new Map() }, T0 + 1), true);
});
