// Real maintenance/stores/publisher with explicit offline GitHub/Native ports.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs/promises';
import { setup, jobOf, ledgered, sha, iso, T, H, S, CLAIM, SOURCE, REPO, APP, NOW, RUN } from './train-strict-fixtures.mjs';
import { tempDir, admittedFacts } from './resident-v2-fixtures.mjs';
import { batchJobsV2, claimGeneration } from '../src/job-v2.mjs';
import { EffectJournal } from '../src/effect-journal.mjs';
import { canonical, digest } from '../src/proof.mjs';
import { createFixtureControlPublisherV2 } from '../src/independent-control-checks-v2/publisher.mjs';
import { validStrictFrontReadiness, strictIdentity } from '../src/independent-control-checks-v2/train-strict.mjs';
import { runTrain, FRONT_BIND_MAX_READS } from '../src/independent-control-checks-v2/train-maintenance.mjs';
import { parseHolders } from '../src/independent-control-checks-v2/merge-slot-native.mjs';
import { validateTrainFacts } from '../src/independent-control-checks-v2/train-facts.mjs';

const healthy = { nodes: [{ node: { name: 'turing', sourceManifestSha256: SOURCE, state: 'ACTIVE', lastHeartbeatAt: iso(NOW) } }] };
async function cold(t) { return setup(t, { strict: true, fullDone: false, native: healthy, tick: 1 }); }
async function publish(t, e, { mode = 'normal', staleClaim = false, source = SOURCE, afterCreate = null } = {}) {
  for (const [i, name] of ['whimwren-work-admission', 'gitleaks', 'trivy', 'contract-placement'].entries()) e.gh.green(10 + i, H, { name });
  const batch = { claimId: CLAIM, fence: 3, epoch: 1, expiresAt: iso(e.now + 3600_000) };
  const current = staleClaim ? { ...batch, fence: 4, epoch: 2 } : batch;
  const jobs = batchJobsV2({ repo: REPO, pr: 910, headSha: H, baseSha: T, testSha: S,
    sourceManifestSha256: source, createdAt: iso(e.now), attempt: 1 });
  if (afterCreate) e.gh.world.hooks.create = afterCreate;
  const publisher = createFixtureControlPublisherV2({ github: e.gh, journal: await EffectJournal.open(path.join(await tempDir(t), 'effects')),
    trainMode: 'on', batchClaim: claimGeneration(batch), slotNative: e.native.port, sweepStore: e.store, greenLedger: e.ledger,
    pullsUpdatedSince: cursor => e.gh.readPullsUpdatedSince(cursor),
    admission: { async evaluatePr(job, packet, options) { const { observationSha256, ...facts } = { ...admittedFacts(job, current, packet,
      { domain: 'fixture', mergeQueueHead: true, batchClaim: options?.batchClaim, observedAt: e.now, slotUntil: e.now + 600_000 }),
      mode: { state: typeof mode === 'function' ? mode() : mode, layer: 'code', policyVersion: 1 } };
      return { ...facts, observationSha256: digest(facts) }; } },
    assertLive() {}, record() {}, authority: {}, clock: e.clock, sleep: e.sleep });
  return publisher.publishPair([jobs['control-admission'], jobs['control-merge-slot']], { waitUntil: e.now + 90_000 });
}

test('strict front: cold real maintenance opens S without history coverage; real publisher settles', async t => {
  const e = await cold(t); e.gh.world.hooks.pullsPage = sort => { assert.notEqual(sort, 'created', 'initial readiness does not enumerate history'); };
  const r = await e.run(), s = r.facts.sweep;
  assert.equal(s.strictFrontReadiness.state, 'ready', JSON.stringify(r.facts));
  assert.equal(validStrictFrontReadiness(s.strictFrontReadiness), true);
  assert.equal(s.strictFrontReadiness.historyCoverage, false); assert.equal(s.strictCoverage.state, 'none');
  assert.equal(s.fullSweep.sinceOn, false); assert.equal(s.proofWritten, true); assert.ok(r.facts.openFrontBatch);
  const legacy = await e.store.latestProof(); assert.equal(legacy.clean, false); assert.equal(legacy.unconfirmed, 0); assert.equal(legacy.fullSweepSinceOn, false);
  const published = await publish(t, e); assert.equal(published.status, 'SETTLED', JSON.stringify(published));
});

test('strict front: heartbeat read after the run begins is fresh, while a genuinely future heartbeat is not', async t => {
  const e = await cold(t);
  e.gh.readRateBudget = async () => { e.now += 500; };
  e.native.port.nodesStatus = async () => ({ deployed: true, onDuty: true, dropped: 0,
    nodes: [{ node: { ...healthy.nodes[0].node, lastHeartbeatAt: iso(e.now) } }] });
  const r = await e.run();
  assert.equal(r.facts.sweep.strictFrontReadiness.state, 'ready', 'a heartbeat newer than invocation start can be current at read-back');
  const future = await cold(t);
  future.gh.readRateBudget = async () => { future.now += 500; };
  future.native.port.nodesStatus = async () => ({ deployed: true, onDuty: true, dropped: 0,
    nodes: [{ node: { ...healthy.nodes[0].node, lastHeartbeatAt: iso(future.now + 60_000) } }] });
  assert.notEqual((await future.run()).facts.sweep.strictFrontReadiness.state, 'ready', 'a truly future timestamp still cannot authorize the fast observation');
});

test('strict front: expired certificates cannot renew the background skip', async t => {
  const e = await cold(t);
  for (let n = 1; n <= 240; n++) e.gh.pull(n, { state: 'closed', head: sha(0x9000 + n) });
  await e.run(); assert.equal((await e.store.readFullSweepStrict()).full.nextPage, 1);
  for (let n = 0; n < 3; n++) {
    e.now += 600_000;
    const result = await e.run(jobOf({ createdAt: iso(e.now), runId: `${(n + 1).toString(16).padStart(16, '0')}-0123456789ab` }));
    assert.ok(result.facts.sweep.calls > 0);
  }
  const state = await e.store.readFullSweepStrict();
  assert.ok(state.full.nextPage > 1 || state.full.state === 'complete', JSON.stringify(state));
});

test('strict front: persistent certificate write failure cannot starve background full work', async t => {
  const e = await cold(t);
  for (let n = 1; n <= 240; n++) e.gh.pull(n, { state: 'closed', head: sha(0x9000 + n) });
  e.store.appendStrictFrontProof = async () => { throw Error('disk-full-for-front-proof'); };
  const first = await e.run(); assert.notEqual(first.facts.sweep.strictFrontReadiness.state, 'ready');
  assert.equal((await e.store.readFullSweepStrict()).full.nextPage, 1);
  e.now += 600000;
  await e.run(jobOf({ createdAt: iso(e.now) }));
  const state = await e.store.readFullSweepStrict();
  assert.ok(state.full.nextPage > 1 || state.full.state === 'complete', JSON.stringify(state));
});

test('strict front: a real required-current round emits advanced current progress', async t => {
  const e = await cold(t);
  for (let n = 1; n <= 240; n++) e.gh.pull(n, { state: 'closed', head: sha(0x9000 + n) });
  await e.run();
  const old = await e.store.readFullSweepStrict();
  await e.store.writeFullSweep({ ...old, writtenAt: iso(++e.now), allPending: null,
    full: { ...old.full, state: 'complete', completedAt: iso(e.now), startedAt: iso(NOW - 7200000), reason: null } });
  await e.store.appendProof({ ...await e.store.latestProof(), writtenAt: iso(e.now) });
  e.now += 600000;
  const job = jobOf({ createdAt: iso(e.now), onSince: iso(NOW) });
  await e.run(job); e.now += 600000; e.tick = 1000;
  const result = await e.run({ ...job, createdAt: iso(e.now) });
  assert.equal(result.facts.sweep.progress?.scope, 'current', JSON.stringify(result.facts));
  assert.equal(result.facts.sweep.progress.advanced, true);
});

test('strict front: live gates reject stale Native generation, frozen, Source, strict, tip and front changes', async t => {
  for (const change of ['generation', 'frozen', 'source', 'fleet', 'duty', 'strict', 'unreadable', 'tip', 'holder', 'merge']) await t.test(change, async t => {
    const e = await cold(t); await e.run(); const options = {};
    if (change === 'generation') options.staleClaim = true;
    if (change === 'frozen') options.mode = 'frozen';
    if (change === 'source') options.source = 'd'.repeat(64);
    if (change === 'fleet') e.native.status = { deployed: true, onDuty: true, dropped: 0,
      nodes: [{ node: { ...healthy.nodes[0].node, sourceManifestSha256: 'd'.repeat(64) } }] };
    if (change === 'duty') e.native.onDuty = false;
    if (change === 'strict') e.gh.world.strict = false;
    if (change === 'unreadable') e.gh.readBranchRules = async () => { throw Error('offline'); };
    if (change === 'tip') e.gh.world.main = sha(0xffff);
    if (change === 'holder') e.native.holder = { ...e.native.holder, claimId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' };
    if (change === 'merge') e.gh.world.commits.set(S, { sha: S, tree: sha(0xabcd), parents: [T, H] });
    const r = await publish(t, e, options); assert.notEqual(r.status, 'SETTLED', JSON.stringify(r));
  });
});

test('strict front: after-write boundary rechecks frozen and compensates publication', async t => {
  const e = await cold(t); await e.run(); let mode = 'normal';
  const r = await publish(t, e, { mode: () => mode, afterCreate: () => { mode = 'frozen'; } });
  assert.notEqual(r.status, 'SETTLED', JSON.stringify(r));
  assert.equal([...e.gh.world.checks.values()].some(c => c.name === 'whimwren-merge-slot' && c.conclusion === 'success'), false);
});

test('strict front: pending legacy effects, torn state and unknown ancestry never become ready', async t => {
  for (const change of ['pending', 'torn-full', 'torn-round', 'unknown-ancestry', 'rewrite']) await t.test(change, async t => {
    const e = await cold(t);
    if (change === 'pending') await e.store.appendProof({ writtenAt: iso(NOW - 1), runId: RUN, mode: 'on', pr: null, headSha: null, claimId: null, since: null,
      mainSha: T, clean: false, unconfirmed: 1, fullSweepSinceOn: false, slotHardCapMinutes: 90, sweepFreshMs: 900000, prUpdatedCursor: iso(NOW - 1000) });
    if (change.startsWith('torn')) await fs.writeFile(path.join(e.store.directory, `${change === 'torn-full' ? 'full-on' : 'strict-round'}-${NOW}-ffffffffffffffff-ffffffffffff-ffffffff.json`), '{');
    if (change === 'unknown-ancestry') e.gh.world.hooks.compare = () => Error('unknown');
    if (change === 'rewrite') { await e.run(); e.now += 1000; e.gh.world.main = sha(0xffff); e.gh.world.hooks.compare = () => ({ status: 'diverged', aheadBy: 1, behindBy: 1 }); }
    let r; try { r = await e.run(); } catch { return; }
    assert.notEqual(r.facts.sweep?.strictFrontReadiness?.state, 'ready', JSON.stringify(r.facts));
    if (change.startsWith('torn')) {
      e.now += 600000;
      const again = await e.run(jobOf({ createdAt: iso(e.now) }));
      assert.notEqual(again.facts.sweep?.strictFrontReadiness?.state, 'ready', 'a partial record cannot wash unreadable state');
    }
  });
});

test('strict front: same-ms legacy contradictions and state loss fail closed at Stage8', async t => {
  for (const change of ['legacy-conflict', 'lost-anchor', 'torn-full', 'torn-round', 'anchor-tip', 'pending-round', 'ledger']) await t.test(change, async t => {
    const e = await cold(t); await e.run();
    if (change === 'legacy-conflict') { const p = await e.store.latestProof(); await e.store.appendProof({ ...p, clean: false, unconfirmed: 1 }); }
    if (change === 'lost-anchor') for (const n of await fs.readdir(e.store.directory)) if (n.startsWith('full-on-')) await fs.unlink(path.join(e.store.directory, n));
    if (change === 'torn-full' || change === 'torn-round') await fs.writeFile(path.join(e.store.directory,
      `${change === 'torn-full' ? 'full-on' : 'strict-round'}-${e.now}-ffffffffffffffff-ffffffffffff-ffffffff.json`), '{');
    if (change === 'anchor-tip') { const f = await e.store.readFullSweepStrict(); await e.store.writeFullSweep({ ...f, writtenAt: iso(++e.now), mainSha: sha(0xffff) }); }
    if (change === 'pending-round') await e.store.writeStrictRound({ ...strictIdentity({ job: jobOf(), holder: e.native.holder, headSha: H, mainSha: T, scope: 'all' }),
      writtenAt: iso(++e.now), runId: RUN, startedAt: iso(NOW), state: 'running', nextPage: 1, nextIndex: 0, incrementalCursor: null,
      coverage: { prs: 0, commits: 0, heads: 0, eligible: 0, deferred: 0, revoked: 0 },
      pending: [{ checkRunId: 777, headSha: sha(0x777), reason: 'TRAIN_OTHER_HEAD', own: true }] });
    if (change === 'ledger') e.ledger.list = async () => ({ entries: [], refused: ['broken'] });
    const r = await publish(t, e); assert.equal(r.status, 'BLOCKED', JSON.stringify(r));
  });
});

test('strict front: fresh gen16 coverage cannot bypass known bad state; healthy optional fallback remains', async t => {
  for (const change of ['healthy-legacy', 'torn-full', 'legacy-conflict', 'pending-round']) await t.test(change, async t => {
    // No deployed nodes-status/front-only certificate: this exercises the real
    // gen16 limited route, including its legitimate optional-health fallback.
    const e = await setup(t, { strict: true, fullDone: false, tick: 1 });
    const behind = Array.from({ length: 25 }, (_, i) => sha(0x9000 + i)); e.gh.world.behindHeads = new Set(behind);
    for (const [i, head] of behind.entries()) { e.gh.pull(i + 1, { state: 'closed', head }); e.gh.green(100 + i, head); }
    const eligible = sha(0xa001); e.gh.pull(100, { state: 'closed', head: eligible }); e.gh.green(200, eligible);
    const result = await e.run(); assert.equal(result.facts.sweep.strictCoverage.state, 'ready');
    assert.equal((await e.store.latestProof()).fullSweepSinceOn, false);
    assert.equal(await e.store.latestStrictFrontProof(), null);
    if (change === 'torn-full') await fs.writeFile(path.join(e.store.directory, `full-on-${++e.now}-${RUN}-ffffffff.json`), '{');
    if (change === 'legacy-conflict') { const p = await e.store.latestProof(); await e.store.appendProof({ ...p, clean: false, unconfirmed: 1 }); }
    if (change === 'pending-round') { const r = await e.store.readStrictRound(); await e.store.writeStrictRound({ ...r, writtenAt: iso(++e.now), state: 'running',
      pending: [{ checkRunId: 777, headSha: sha(0x777), reason: 'TRAIN_OTHER_HEAD', own: true }] }); }
    const published = await publish(t, e);
    assert.equal(published.status, change === 'healthy-legacy' ? 'SETTLED' : 'BLOCKED', JSON.stringify(published));
  });
});

test('strict front: a healthy real complete-full proof retains the original Owner-frozen route', async t => {
  const e = await cold(t); await e.run(); e.now += 1000; await e.run();
  assert.equal((await e.store.latestProof()).fullSweepSinceOn, true);
  const result = await publish(t, e, { mode: 'frozen' });
  assert.equal(result.status, 'SETTLED', JSON.stringify(result));
});

test('strict front: durable normal pending survives a failed v1 append and later zero projections', async t => {
  const e = await cold(t); await e.run(); const old = await e.store.latestProof();
  const head = sha(0x777); e.gh.pull(77, { state: 'closed', head }); e.gh.green(777, head);
  let refuse = true;
  e.gh.world.hooks.run = (id, _n, actual) => id === 777 && refuse && actual.conclusion === 'failure' ? { ...actual, conclusion: 'success' } : actual;
  const append = e.store.appendProof.bind(e.store); e.store.appendProof = async () => { throw Error('selective-proof-failure'); };
  e.now += 1000; await e.run();
  assert.ok(Date.parse((await e.store.readFullSweepStrict()).writtenAt) > Date.parse(old.writtenAt));
  assert.equal((await e.store.latestProof()).writtenAt, old.writtenAt);
  assert.deepEqual((await e.store.readPendingRevocations()).targets.map(t => t.checkRunId), [777]);
  assert.equal((await publish(t, e)).status, 'BLOCKED');
  e.store.appendProof = append; e.now += 1000; await e.run();
  assert.deepEqual((await e.store.readPendingRevocations()).targets.map(t => t.checkRunId), [777]);
  assert.equal((await publish(t, e)).status, 'BLOCKED');
  refuse = false; e.now += 1000; const reads = e.gh.world.reads.get(777); await e.run();
  assert.ok(e.gh.world.reads.get(777) >= reads + 2, 'already-failure is confirmed twice by exact ID');
  assert.equal((await e.store.readPendingRevocations()).targets.length, 0);
  e.now += 1000; await e.run();
  assert.equal((await publish(t, e)).status, 'SETTLED');
});

test('strict front: intent failure sends no negative, and clear failure preserves pending', async t => {
  for (const failure of ['intent', 'clear']) await t.test(failure, async t => {
    const e = await cold(t); await e.run(); const head = sha(0x778); e.gh.pull(77, { state: 'closed', head }); e.gh.green(778, head);
    const write = e.store.writePendingRevocations.bind(e.store);
    e.store.writePendingRevocations = async p => { if (failure === 'intent' || p.targets.length === 0) throw Error('selective-pending-failure'); return write(p); };
    e.now += 1000; const result = await e.run(); assert.notEqual(result.facts.sweep.strictFrontReadiness.state, 'ready');
    if (failure === 'intent') assert.equal(e.gh.world.writes.length, 0);
    else {
      assert.deepEqual((await e.store.readPendingRevocations()).targets.map(t => t.checkRunId), [778]);
      assert.equal((await publish(t, e)).status, 'BLOCKED');
    }
  });
});

test('strict front: newer full without its v1, and cross-run equal stamps, cannot borrow old authority', async t => {
  for (const sameStamp of [false, true]) await t.test(String(sameStamp), async t => {
    const e = await cold(t); await e.run(); const f = await e.store.readFullSweepStrict();
    // A well-formed new anchor is enough to require its own v1, independent of
    // the cumulative full.unconfirmed statistic or any successful GitHub PATCH.
    await e.store.writeFullSweep({ ...f, writtenAt: sameStamp ? f.writtenAt : iso(++e.now),
      runId: sameStamp ? 'aaaaaaaaaaaaaaaa-bbbbbbbbbbbb' : f.runId });
    const result = await publish(t, e); assert.equal(result.status, 'BLOCKED', JSON.stringify(result));
  });
});

test('strict front: migrated unknown legacy count remains latched across partial zero proofs', async t => {
  for (const emptyJournal of [false, true]) await t.test(String(emptyJournal), async t => {
  const e = await cold(t);
  for (let n = 1; n <= 240; n++) e.gh.pull(n, { state: 'closed', head: sha(0xa000 + n) });
  await e.store.appendProof({ writtenAt: iso(NOW - 2), runId: RUN, mode: 'on', pr: null, headSha: null, claimId: null, since: null,
    mainSha: T, clean: false, unconfirmed: 1, fullSweepSinceOn: false, slotHardCapMinutes: 90, sweepFreshMs: 900000, prUpdatedCursor: iso(NOW - 1000) });
  if (emptyJournal) await e.store.writePendingRevocations({ repo: REPO, writtenAt: iso(NOW - 1), runId: 'ffffffffffffffff-ffffffffffff', targets: [] });
  e.tick = 500;
  for (let n = 0; n < 2; n++) {
    const result = await e.run(jobOf({ createdAt: iso(e.now) }));
    assert.notEqual(result.facts.sweep.strictFrontReadiness.state, 'ready');
    assert.equal((await e.store.readPendingRevocations()).legacyUnconfirmed, 1);
    e.now += 600000;
  }
  });
});

test('strict front: a genuinely completed all round releases the legacy unknown latch', async t => {
  const e = await cold(t);
  await e.store.appendProof({ writtenAt: iso(NOW - 1), runId: RUN, mode: 'on', pr: null, headSha: null, claimId: null, since: null,
    mainSha: T, clean: false, unconfirmed: 1, fullSweepSinceOn: false, slotHardCapMinutes: 90, sweepFreshMs: 900000, prUpdatedCursor: iso(NOW - 1000) });
  const result = await e.run();
  assert.equal(result.facts.sweep.fullSweep.scope, 'all'); assert.equal(result.facts.sweep.fullSweep.sinceOn, true);
  assert.equal((await e.store.readPendingRevocations()).legacyUnconfirmed, 0);
  assert.equal((await publish(t, e)).status, 'SETTLED');
});

test('strict front: pending readers reject torn/conflicting records across calls and at publication', async t => {
  for (const kind of ['torn', 'conflict']) await t.test(kind, async t => {
    const e = await cold(t); await e.run(); e.now += 1000;
    const first = await e.store.writePendingRevocations({ repo: REPO, writtenAt: iso(e.now), runId: RUN, targets: [] });
    if (kind === 'torn') await fs.writeFile(path.join(e.store.directory, `pending-revocations-${e.now}-${RUN}-00000000.json`), '{');
    else {
      // The store's write entry never gives two records one stamp (board 269): a same-stamp record of another meaning is put on disk directly.
      const record = JSON.parse(await fs.readFile(path.join(e.store.directory, first), 'utf8'));
      await fs.writeFile(path.join(e.store.directory, first.replace(/-[0-9a-f]{8}\.json$/, first.endsWith('-ffffffff.json') ? '-00000000.json' : '-ffffffff.json')),
        canonical({ ...record, targets: [{ checkRunId: 779, headSha: sha(779), reason: 'NOT_FRONT_HEAD', own: false }] }));
    }
    assert.equal((await publish(t, e)).status, 'BLOCKED');
    for (let n = 0; n < 2; n++) {
      const result = await e.run(jobOf({ createdAt: iso(e.now) }));
      assert.notEqual(result.facts.sweep.strictFrontReadiness.state, 'ready'); e.now += 1000;
      await assert.rejects(e.store.readPendingRevocations(), { code: 'TRAIN_PENDING_REVOCATIONS_UNREADABLE' });
    }
  });
});

test('strict front: exact pending confirmation survives claim/Source changes and off-duty own recovery', async t => {
  for (const offDuty of [false, true]) await t.test(String(offDuty), async t => {
    const e = await cold(t), head = sha(0x880); e.gh.green(880, head, { conclusion: 'failure' });
    if (offDuty) await ledgered(e.ledger, { pr: 88, headSha: head, checkRunId: 880 });
    await e.store.writePendingRevocations({ repo: REPO, writtenAt: iso(NOW - 1), runId: RUN,
      targets: [{ checkRunId: 880, headSha: head, reason: 'NOT_FRONT_HEAD', own: offDuty }] });
    const source = 'd'.repeat(64);
    e.native.onDuty = !offDuty;
    e.native.holder = { ...e.native.holder, claimId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' };
    e.native.status = { deployed: true, onDuty: !offDuty, dropped: 0,
      nodes: [{ node: { ...healthy.nodes[0].node, sourceManifestSha256: source } }] };
    const before = e.now; await e.run(jobOf({ sourceManifestSha256: source }));
    assert.equal((await e.store.readPendingRevocations()).targets.length, 0);
    assert.ok(e.now - before >= 30000); assert.ok(e.gh.world.reads.get(880) >= 2);
    assert.equal(e.gh.world.writes.length, 0, 'already negative needs confirmation, no second PATCH');
  });
});

test('strict front: restored pending and new negatives share the 20-attempt cap', async t => {
  const e = await cold(t), targets = [];
  for (let n = 1; n <= 20; n++) { const head = sha(0xb000 + n); e.gh.green(900 + n, head, { conclusion: 'failure' });
    targets.push({ checkRunId: 900 + n, headSha: head, reason: 'NOT_FRONT_HEAD', own: false }); }
  await e.store.writePendingRevocations({ repo: REPO, writtenAt: iso(NOW - 1), runId: RUN, targets });
  const head = sha(0xc001); e.gh.pull(77, { state: 'closed', head }); e.gh.green(999, head);
  await e.run();
  assert.equal((await e.store.readPendingRevocations()).targets.length, 0);
  assert.equal(e.gh.world.checks.get(999).conclusion, 'success', 'the 21st attempt waits');
  e.now += 1000; await e.run(); assert.equal(e.gh.world.checks.get(999).conclusion, 'failure');
});

test('strict front: off-duty B from another run cannot discharge unknown legacy A at takeover', async t => {
  const e = await cold(t), head = sha(0xd001), oldRun = 'aaaaaaaaaaaaaaaa-aaaaaaaaaaaa', newRun = 'bbbbbbbbbbbbbbbb-bbbbbbbbbbbb';
  await e.store.appendProof({ writtenAt: iso(NOW - 1), runId: oldRun, mode: 'on', pr: null, headSha: null, claimId: null, since: null,
    mainSha: T, clean: false, unconfirmed: 1, fullSweepSinceOn: false, slotHardCapMinutes: 90, sweepFreshMs: 900000, prUpdatedCursor: iso(NOW - 1000) });
  e.gh.pull(88, { state: 'closed', head }); e.gh.green(888, head);
  await ledgered(e.ledger, { pr: 88, headSha: head, checkRunId: 888 });
  e.native.onDuty = false;
  e.gh.world.hooks.run = (id, _n, actual) => id === 888 && actual.conclusion === 'failure' ? { ...actual, conclusion: 'success' } : actual;
  await e.run(jobOf());
  const pending = await e.store.readPendingRevocations();
  assert.deepEqual(pending.targets.map(t => t.checkRunId), [888]); assert.equal(pending.legacyUnconfirmed, 0);
  assert.notEqual(pending.runId, oldRun); assert.equal((await e.store.latestProof()).runId, oldRun);
  e.native.onDuty = true; e.gh.world.hooks.run = undefined;
  for (let n = 1; n <= 240; n++) e.gh.pull(1000 + n, { state: 'closed', head: sha(0xe000 + n) });
  e.now += 1000; e.tick = 500;
  const result = await e.run(jobOf({ runId: newRun, createdAt: iso(e.now) }));
  const restored = await e.store.readPendingRevocations();
  assert.equal(restored.targets.length, 0, 'B completed its own two readbacks');
  assert.equal(restored.legacyUnconfirmed, 1, 'unknown A remains a distinct obligation');
  assert.notEqual(result.facts.sweep.strictFrontReadiness.state, 'ready');
  assert.equal(result.facts.sweep.fullSweep.sinceOn, false);
});

test('strict front: legacy foreign strict pending survives a lost-duty filter without a new journal', async t => {
  const e = await setup(t, { strict: true, fullDone: false, native: { ...healthy, reread: false }, tick: 1 });
  const head = sha(0xf001); e.gh.pull(88, { state: 'closed', head }); e.gh.green(889, head, { conclusion: 'failure' });
  await e.store.appendProof({ writtenAt: iso(NOW - 2), runId: RUN, mode: 'on', pr: null, headSha: null, claimId: null, since: null,
    mainSha: T, clean: false, unconfirmed: 0, fullSweepSinceOn: false, slotHardCapMinutes: 90, sweepFreshMs: 900000, prUpdatedCursor: iso(NOW - 1000) });
  await e.store.writeStrictRound({ ...strictIdentity({ job: jobOf(), holder: e.native.holder, headSha: H, mainSha: T, scope: 'all' }),
    writtenAt: iso(NOW - 1), runId: RUN, startedAt: iso(NOW - 10000), state: 'running', nextPage: 1, nextIndex: 0, incrementalCursor: null,
    coverage: { prs: 0, commits: 0, heads: 0, eligible: 0, deferred: 0, revoked: 0 },
    pending: [{ checkRunId: 889, headSha: head, reason: 'NOT_FRONT_HEAD', own: false }] });
  assert.equal(await e.store.readPendingRevocations(), null);
  const result = await e.run();
  assert.deepEqual((await e.store.readStrictRound()).pending.map(p => p.checkRunId), [889]);
  assert.equal(await e.store.readPendingRevocations(), null, 'no negative attempt or false empty handoff');
  assert.equal((await e.store.latestProof()).unconfirmed, 0, 'a legacy count latch is not hiding loss of the exact ID');
  assert.equal(e.gh.world.writes.length, 0); assert.equal(result.facts.sweep.strictCoverage.state, 'running');
  assert.notEqual(result.facts.sweep.strictFrontReadiness.state, 'ready');
  // A later identity is allowed to finish A, but cannot forget it while foreign
  // writes remain unauthorized. It is no longer discoverable as a success.
  e.native.holder = { ...e.native.holder, takenAt: iso(NOW - 1000) }; e.now += 1000;
  await e.run(jobOf({ createdAt: iso(e.now) }));
  assert.deepEqual((await e.store.readStrictRound()).pending.map(p => p.checkRunId), [889]);
});

// ---- generation 19 field defect (DESIGN §62.4): the take-over front binding observation ----
const BIND_SCOPE = 'project:00000000-0000-4000-8000-000000000000';

test('protected shadow observation reads exact Native PR generations without binding or any train action', async t => {
  const e = await setup(t, { native: { onDuty: false } });
  e.native.bindings = new Map([[910, { claimId: CLAIM, scope: BIND_SCOPE }]]);
  const oldRead = e.gh.readPullRequest;
  e.gh.readPullRequest = async pr => ({ ...await oldRead(pr), head: { sha: H, repo: { full_name: REPO } } });
  const r = await runTrain({ job: jobOf({ mode: 'shadow', onSince: null }), github: e.gh, native: e.native.port,
    clock: e.clock, claimScope: BIND_SCOPE, observeBindings: true });
  assert.equal(r.sideEffects, 0);
  assert.equal(r.facts.claimBindings.length, 1);
  assert.deepEqual([r.facts.claimBindings[0].pr, r.facts.claimBindings[0].claimId], [910, CLAIM]);
  const calls = e.native.calls.filter(c => c[0] === 'resolve-pr');
  assert.equal(calls.length, 1);
  assert.equal(calls[0][1].readOnly, true);
  assert.ok(!e.native.kinds().some(k => ['touch', 'adopt', 'keepalive', 'return'].includes(k)));
  assert.equal(validateTrainFacts(r.facts), r.facts);
  assert.throws(() => validateTrainFacts({ ...r.facts, claimBindings: [...r.facts.claimBindings,
    { ...r.facts.claimBindings[0], pr: 911, scope: 'global' }] }), { code: 'invalid_train_facts' });
});

test('protected claim observation has a whole-pass deadline and leaves unread PRs unknown', async t => {
  const e = await setup(t, { native: { onDuty: false }, tick: 1000 });
  e.native.bindings = new Map();
  for (let n = 1; n <= 60; n++) { e.gh.pull(n); e.native.bindings.set(n, { claimId: CLAIM, scope: BIND_SCOPE }); }
  const oldRead = e.gh.readPullRequest;
  e.gh.readPullRequest = async pr => { const p = await oldRead(pr); return { ...p, head: { ...p.head, repo: { full_name: REPO } } }; };
  const started = e.now;
  const r = await runTrain({ job: jobOf({ mode: 'shadow', onSince: null }), github: e.gh, native: e.native.port,
    clock: e.clock, claimScope: BIND_SCOPE, observeBindings: true });
  assert.equal(r.sideEffects, 0);
  assert.ok(r.facts.claimBindings.length > 0 && r.facts.claimBindings.length < 50);
  assert.ok(e.now - started <= 30_000);
  assert.ok(e.native.calls.filter(c => c[0] === 'resolve-pr').every(c => c[1].readOnly === true));
});
const bindBody = (claim, scope = BIND_SCOPE) => `Change.\n\nClued-Work-Claim: ${claim}\nClued-Work-Scope: ${scope}\n`;
// A take-over in progress (the full sweep anchored and running), then an unbound head claim whose PR is open.
async function unbound(t, { native = healthy } = {}) {
  const e = await setup(t, { strict: true, fullDone: false, native: { ...native, holder: { boundPr: null, pr: null, boundPrs: [], prs: [] } }, tick: 1 });
  e.gh.world.pulls.get(910).body = bindBody(CLAIM);
  e.native.bindings = new Map([[910, { claimId: CLAIM, scope: BIND_SCOPE }]]);
  // The full sweep runs for hours: every full-sweep page read outlasts this stage's sweep budget.
  e.gh.world.hooks.pullsPage = sort => { if (sort === 'created' && e.slowFull !== false) e.now += 160_000; };
  const read = e.gh.readPullRequest.bind(e.gh);
  e.gh.readPullRequest = async n => { const p = e.gh.world.pulls.get(n); return { ...(await read(n)), body: p.body ?? null, draft: p.draft === true,
    head: { sha: p.head, repo: { full_name: p.headRepo ?? REPO } } }; };
  e.bind = (job = jobOf({ createdAt: iso(e.now) })) => runTrain({ job, github: e.gh, native: e.native.port, ledger: e.ledger, sweepStore: e.store,
    publications: e.publications, clock: e.clock, sleep: e.sleep, claimScope: BIND_SCOPE });
  return e;
}

test('take-over front binding: missing or contradictory body is advisory; Native projection supplies the claim', async t => {
  for (const body of [null, bindBody('99999999-8888-4777-8666-555555555555', 'global')]) {
    const e = await unbound(t);
    e.gh.world.pulls.get(910).body = body;
    assert.deepEqual((await e.bind()).facts.frontBind, { pr: 910, headSha: H, claimId: CLAIM });
    assert.ok(e.native.kinds().includes('resolve-pr'));
  }
});

test('take-over front binding: advisory claim cannot substitute for absent, ambiguous or unauthorized Native binding', async t => {
  for (const state of ['unbound', 'no_live_claim', 'handover_pending', 'head_not_authorized', 'conflict']) {
    const e = await unbound(t);
    e.native.bindings.set(910, { state });
    const result = await e.bind();
    assert.equal(result.facts.frontBind, undefined, state);
    assert.equal(result.facts.openFrontBatch, null, state);
    assert.ok(!e.native.kinds().includes('touch'), state);
  }
});

test('take-over front binding: auto-binding is counted and shadow/revoke-only never invoke the writing lookup', async t => {
  const a = await unbound(t), b = await unbound(t);
  b.native.bindings.set(910, { claimId: CLAIM, scope: BIND_SCOPE, auto_bound: true });
  assert.equal((await b.bind()).sideEffects, (await a.bind()).sideEffects + 1);
  for (const mode of ['shadow', 'revoke-only']) {
    const e = await unbound(t);
    await e.bind(jobOf({ createdAt: iso(e.now), mode, ...(mode === 'shadow' ? { onSince: null } : {}) }));
    assert.ok(!e.native.kinds().includes('resolve-pr'), mode);
  }
});

test('binding dispatch: lost writable reply remains a possible effect, explicit no-write clears it and read-only loss stays zero', async t => {
  for (const mode of ['writable-lost','no-write','read-only-lost']) await t.test(mode, async t => {
    const e = await unbound(t), original = e.native.port.resolvePRBinding;
    if (mode === 'writable-lost') e.native.bindings.delete(910);
    if (mode === 'read-only-lost') e.native.holder = { ...e.native.holder, boundPrs: [`${REPO}#910`,`${REPO}#912`], prs: [910,912] };
    e.native.port.resolvePRBinding = async expected => {
      if (mode === 'writable-lost') e.native.bindings.set(expected.prNumber, { claimId: CLAIM, scope: BIND_SCOPE, auto_bound: true });
      const result = await original(expected);
      if (mode !== 'no-write') throw Object.assign(new Error('reply lost after Native dispatch'), { code: 'ETIMEDOUT' });
      return result;
    };
    const r = await e.bind(mode === 'read-only-lost' ? jobOf({ mode: 'shadow', onSince: null, createdAt: iso(e.now) }) : undefined);
    const knownWrites = e.native.calls.filter(c=>['touch','adopt','return','keepalive','watermark'].includes(c[0])).length;
    assert.equal(r.sideEffects-knownWrites, mode === 'writable-lost' ? 1 : 0, mode);
    if (mode === 'writable-lost') assert.ok(e.native.bindings.has(910), 'the Native target committed before its reply was lost');
    if (mode === 'read-only-lost') assert.ok(e.native.calls.filter(c=>c[0]==='resolve-pr').every(c=>c[1].readOnly===true));
  });
});

test('take-over front binding: an unbound head claim names its one open PR; once bound, the strict front opens while the full sweep runs', async t => {
  const e = await unbound(t);
  const first = await e.bind();
  assert.deepEqual([first.facts.decision, first.facts.wouldDo], ['TRAIN_TAKEOVER_SWEEP_PENDING', 'FRONT_NOT_BOUND']);
  assert.deepEqual(first.facts.frontBind, { pr: 910, headSha: H, claimId: CLAIM });
  assert.equal(validateTrainFacts(first.facts), first.facts);
  assert.notEqual(first.facts.sweep.strictFrontReadiness.state, 'ready');
  assert.equal(first.facts.openFrontBatch, null);
  assert.ok(!e.native.kinds().includes('touch'), 'no slot write for an unbound claim');
  // Stage 1 of that PR bound the claim (Native's verify with pr_ref): the next stage 10 decides the front exactly as before.
  e.native.holder = { ...e.native.holder, boundPr: `${REPO}#910`, pr: 910, boundPrs: [`${REPO}#910`], prs: [910] };
  e.now += 60_000;
  const second = await e.bind();
  assert.equal(second.facts.sweep.strictFrontReadiness.state, 'ready', JSON.stringify(second.facts));
  assert.equal(second.facts.decision, 'OPEN_FRONT_BATCH');
  assert.equal(second.facts.frontBind, undefined);
  assert.equal(second.facts.sweep.fullSweep.sinceOn, false);
  assert.equal(second.facts.sweep.fullSweep.state, 'running');
});

test('one Task with two authorized PRs chooses a stable front while preserving its next PR', async t => {
  const e = await unbound(t);
  e.native.bindings.set(910, { claimId: CLAIM, scope: BIND_SCOPE, headAuthorizationId: CLAIM });
  e.gh.pull(912, { updated: iso(NOW) });
  e.native.bindings.set(912, { claimId: CLAIM, scope: BIND_SCOPE, headAuthorizationId: '99999999-8888-4777-8666-555555555555' });
  assert.deepEqual((await e.bind()).facts.frontBind, { pr: 910, headSha: H, claimId: CLAIM });
  e.native.holder = { ...e.native.holder, boundPr: `${REPO}#910`, pr: 910, boundPrs: [`${REPO}#910`], prs: [910] };
  e.now += 60_000;
  const next = await e.bind();
  assert.equal(next.facts.openFrontBatch.pr, 910);
  assert.equal(e.gh.world.pulls.get(912).state, 'open');
  assert.ok(e.native.bindings.has(912));
});

test('real multi-PR holder projection opens a stable front, preserves inflight head and rejects a generation race', async t => {
  for (const mode of ['stable','inflight','race']) await t.test(mode, async t => {
    const e = await unbound(t), otherHead = sha(0x8000+912);
    e.gh.pull(912, { updated: iso(NOW) });
    e.native.bindings.set(912, { claimId: mode === 'race' ? '99999999-8888-4777-8666-555555555555' : CLAIM, taskId: CLAIM, scope: BIND_SCOPE });
    if (mode === 'inflight') e.native.holder = { ...e.native.holder, ciState: 'running', ciHeadSha: otherHead };
    const old = e.native.port.holders;
    e.native.port.holders = async () => {
      await old(); const h = e.native.holder;
      return parseHolders(200, { status: 'ok', repository: REPO, holders: [{ claim_id: CLAIM, task_id: CLAIM,
        bound_pr: `${REPO}#999`, bound_prs: [`${REPO}#912`,`${REPO}#910`], merge_slot_until: h.mergeSlotUntil,
        merge_slot_ci: { taken_at: h.takenAt, ci_state: h.ciState, ci_head_sha: h.ciHeadSha, hard_cap_until: h.hardCapUntil } }] }, REPO);
    };
    const r = await e.bind();
    if (mode === 'stable') {
      assert.equal(r.facts.front.pr, 910);
      assert.equal(r.facts.openFrontBatch?.pr, 910, JSON.stringify(r.facts));
      assert.equal(e.gh.world.pulls.get(912).state, 'open');
    } else if (mode === 'inflight') assert.equal(r.facts.front.pr, 912);
    else { assert.equal(r.facts.front.pr, null); assert.equal(r.facts.openFrontBatch, null); }
  });
});

// Required Actions failures and withdrawn auto-merge prefer another eligible PR of the same claim.
// An optional admission-gate failure alone is not a failed required check.
function requireActionsSuite(e) {
  const read = e.gh.readBranchRules;
  e.gh.readBranchRules = async () => { const reply = await read();
    reply.rules[1].parameters.required_status_checks.push({ context: 'ci-suites', integration_id: 15368 });
    return reply; };
}
test('multi-PR holder: a front that cannot land (failed GitHub check, auto-merge off) gives way to the claim\'s next PR', async t => {
  for (const mode of ['failed-check', 'auto-merge-off', 'rerun-green', 'none-can-land']) await t.test(mode, async t => {
    const e = await unbound(t), otherHead = sha(0x8000 + 912);
    requireActionsSuite(e);
    e.gh.pull(912, { updated: iso(NOW) });
    e.native.bindings.set(912, { claimId: CLAIM, taskId: CLAIM, scope: BIND_SCOPE });
    // 910 is the front the claim's CI head names (green, as #1121 was).
    e.native.holder = { ...e.native.holder, ciState: 'green', ciHeadSha: H };
    const autoMerge = new Map([[910, mode !== 'auto-merge-off' && mode !== 'none-can-land'], [912, mode !== 'none-can-land']]);
    const read = e.gh.readPullRequest;
    e.gh.readPullRequest = async n => ({ ...(await read(n)), auto_merge: autoMerge.get(n) ? { merge_method: 'merge' } : null });
    const actions = (id, name, conclusion) => e.gh.world.checks.set(id, { id, app: { id: 15368 }, name, head_sha: H, status: 'completed', conclusion });
    if (mode !== 'auto-merge-off') actions(501, 'ci-suites', 'failure');
    if (mode === 'rerun-green') actions(502, 'ci-suites', 'success');
    const old = e.native.port.holders;
    e.native.port.holders = async () => {
      await old(); const h = e.native.holder;
      return parseHolders(200, { status: 'ok', repository: REPO, holders: [{ claim_id: CLAIM, task_id: CLAIM,
        bound_pr: null, bound_prs: [`${REPO}#910`, `${REPO}#912`], merge_slot_until: h.mergeSlotUntil,
        merge_slot_ci: { taken_at: h.takenAt, ci_state: h.ciState, ci_head_sha: h.ciHeadSha, hard_cap_until: h.hardCapUntil } }] }, REPO);
    };
    const r = await e.bind();
    assert.equal(r.facts.front.pr, { 'failed-check': 912, 'auto-merge-off': 912, 'rerun-green': 910, 'none-can-land': 910 }[mode], JSON.stringify(r.facts.front));
    if (r.facts.front.pr === 912) assert.equal(r.facts.front.headSha, otherHead);
  });
});

// The same field case across claims (one deliverable, one claim): a head claim whose only PR cannot land gives way to waiting claims
// through Native's merge_queue_yield (migration 20261115150000) instead of holding the slot for its whole turn.
test('a head whose PR cannot land yields the merge slot (Native decides whether anyone waits); a landable one opens its batch', async t => {
  for (const mode of ['failed-check', 'auto-merge-off', 'draft', 'landable', 'nobody-waiting', 'not-deployed']) await t.test(mode, async t => {
    // Steady state (the take-over full sweep done): a cold start holds every front until its strict observation, a draft's never comes.
    const e = await setup(t, { strict: true, native: healthy, tick: 1 });
    requireActionsSuite(e);
    const read = e.gh.readPullRequest;
    e.gh.readPullRequest = async n => ({ ...(await read(n)), draft: mode === 'draft', auto_merge: mode === 'auto-merge-off' ? null : { merge_method: 'merge' } });
    if (mode !== 'landable' && mode !== 'auto-merge-off' && mode !== 'draft')
      e.gh.world.checks.set(501, { id: 501, app: { id: 15368 }, name: 'ci-suites', head_sha: H, status: 'completed', conclusion: 'failure' });
    e.native.port.yieldSlot = async i => { e.native.calls.push(['yield', i]);
      return mode === 'not-deployed' ? { onDuty: null, yielded: false } : { onDuty: true, yielded: mode !== 'nobody-waiting' }; };
    const r = await e.run();
    const yields = e.native.calls.filter(c => c[0] === 'yield').map(c => c[1]);
    if (mode === 'landable') {
      assert.deepEqual(yields, []);
      assert.equal(r.facts.openFrontBatch?.pr, 910, JSON.stringify(r.facts));
      return;
    }
    assert.deepEqual(yields, [{ pr: 910, headSha: H }], JSON.stringify(r.facts));
    if (['failed-check', 'auto-merge-off', 'draft'].includes(mode)) {
      assert.equal(r.facts.decision, 'FRONT_RETURNED'); assert.equal(r.facts.actions.returned, true); assert.equal(r.facts.openFrontBatch, null);
    } else assert.equal(r.facts.actions.returned, false, 'nothing yielded: the round goes on as before');
  });
});

test('take-over front binding: nothing is named without strict, healthy Source and store, one holder, one PR, its scope and an open non-draft PR', async t => {
  for (const change of ['strict-off', 'fleet', 'pending', 'revoke-head', 'two-holders', 'bound-elsewhere', 'ambiguous', 'generation-race', 'scope', 'draft', 'fork', 'beyond-reads', 'full-done', 'shadow'])
    await t.test(change, async t => {
      const e = await unbound(t);
      let job = jobOf({ createdAt: iso(e.now) });
      if (change === 'strict-off') e.gh.world.strict = false;
      if (change === 'fleet') e.native.status = { deployed: true, onDuty: true, dropped: 1, nodes: healthy.nodes };
      if (change === 'pending') await e.store.writePendingRevocations({ repo: REPO, writtenAt: iso(NOW - 1), runId: RUN,
        targets: [{ checkRunId: 777, headSha: sha(0x777), reason: 'TRAIN_OTHER_HEAD', own: true }], legacyUnconfirmed: 0, legacySince: null });
      if (change === 'revoke-head') job = jobOf({ createdAt: iso(e.now), revokeHeadRequestId: '0a1b2c3d-0000-4000-8000-000000000001' });
      if (change === 'two-holders') e.native.holders = [e.native.holder, { ...e.native.holder, claimId: '99999999-8888-4777-8666-555555555555' }];
      if (change === 'bound-elsewhere') e.native.holder = { ...e.native.holder, boundPr: 'other/repo#3' };
      if (change === 'ambiguous') { e.gh.pull(912, { updated: iso(NOW), body: bindBody(CLAIM) }); e.native.bindings.set(912, { state: 'conflict' }); }
      if (change === 'generation-race') { e.gh.pull(912, { updated: iso(NOW) }); e.native.bindings.set(912, { claimId: '99999999-8888-4777-8666-555555555555', taskId: CLAIM, scope: BIND_SCOPE }); }
      if (change === 'scope') e.native.bindings.set(910, { claimId: CLAIM, scope: 'global' });
      if (change === 'draft') e.gh.world.pulls.get(910).draft = true;
      if (change === 'fork') e.gh.world.pulls.get(910).headRepo = 'someone/fork';
      if (change === 'beyond-reads') for (let n = 0; n < FRONT_BIND_MAX_READS; n++) e.gh.pull(920 + n, { updated: iso(NOW) });
      // The take-over full sweep can complete at once: the ordinary path, no exception. (Task e30b5a36: the round that names the binding
      // defers the segment, so the full sweep completes in the next round, which names nothing.)
      if (change === 'full-done') { e.slowFull = false; assert.equal((await e.bind(job)).facts.frontBind?.pr, 910); }
      if (change === 'shadow') job = jobOf({ createdAt: iso(e.now), mode: 'shadow', onSince: null });
      const r = await e.bind(job);
      assert.equal(r.facts.frontBind, undefined, JSON.stringify(r.facts));
    });
});

test('take-over front binding: the facts admit it only in on, at TRAIN_TAKEOVER_SWEEP_PENDING, for the unbound holder\'s claim', async t => {
  const e = await unbound(t);
  const { facts } = await e.bind();
  for (const patch of [{ mode: 'shadow' }, { decision: 'TRAIN_SWEEP_INCOMPLETE' }, { wouldDo: 'OPEN_FRONT_BATCH' }, { front: { ...facts.front, pr: 910 } },
    { frontBind: { ...facts.frontBind, claimId: '99999999-8888-4777-8666-555555555555' } }, { frontBind: { ...facts.frontBind, extra: 1 } },
    { frontBind: { ...facts.frontBind, headSha: 'x' } }, { frontBind: null }])
    assert.throws(() => validateTrainFacts({ ...facts, ...patch }), { code: 'invalid_train_facts' }, JSON.stringify(patch));
});

// ---- Task e30b5a36 (generation 22 cold start): the rounds that name the binding and open the front skip the full-sweep segment ----
// In the field each of those two stage-10 rounds spent about 2.6 minutes, nearly all in the take-over full-sweep segment, on the cold
// start's critical path. The segment now waits for the next rounds (the front batch's running rounds and after), which still advance
// the take-over full sweep to its end; every strict, revocation, Source and store condition is unchanged.
const created = e => e.gh.world.calls.filter(c => c === 'pulls-created').length;
const runIdOf = n => `${n.toString(16).padStart(16, '0')}-0123456789ab`;
async function takeoverRunning(t) {
  const e = await unbound(t);
  for (let n = 1; n <= 300; n++) e.gh.pull(n, { state: 'closed', head: sha(0x9000 + n), updated: iso(NOW - 30 * 86_400_000) });
  // Each full-sweep page read takes 100 s: a segment reads and judges one page of 100 pulls per round (the field's minutes-long segment).
  e.pageMs = 100_000;
  e.gh.world.hooks.pullsPage = sort => { if (sort === 'created') e.now += e.pageMs; };
  let n = 0;
  e.round = async () => {
    e.now += 5 * 60_000;
    const before = created(e);
    const r = await e.bind(jobOf({ createdAt: iso(e.now), runId: runIdOf(++n) }));
    return { ...r, created: created(e) - before, full: (await e.store.readFullSweepStrict('on')).full };
  };
  // train=on: the take-over full sweep starts and runs (one full-sweep page per round); the queue is empty.
  e.native.holders = [];
  for (let i = 0; i < 2; i++) assert.ok((await e.round()).created > 0);
  e.native.holders = undefined;
  return e;
}

test('take-over front (task e30b5a36): the binding round and the OPEN_FRONT_BATCH round read no full-sweep page; later rounds finish the full sweep', async t => {
  const e = await takeoverRunning(t);
  const anchored = (await e.store.readFullSweepStrict('on')).full;
  assert.equal(anchored.state, 'running');
  const bind = await e.round();
  assert.deepEqual([bind.facts.decision, bind.facts.wouldDo], ['TRAIN_TAKEOVER_SWEEP_PENDING', 'FRONT_NOT_BOUND']);
  assert.deepEqual(bind.facts.frontBind, { pr: 910, headSha: H, claimId: CLAIM });
  assert.equal(bind.created, 0, 'the binding round reads no full-sweep page');
  assert.equal(bind.facts.sweep.complete, true, 'its incremental sweep still ran and completed');
  assert.deepEqual([bind.full.nextPage, bind.full.nextIndex, bind.full.startedAt], [anchored.nextPage, anchored.nextIndex, anchored.startedAt],
    'a skipped round records no full-sweep progress');
  e.native.holder = { ...e.native.holder, boundPr: `${REPO}#910`, pr: 910, boundPrs: [`${REPO}#910`], prs: [910] };
  const open = await e.round();
  assert.equal(open.facts.decision, 'OPEN_FRONT_BATCH', JSON.stringify(open.facts));
  assert.ok(open.facts.openFrontBatch);
  assert.equal(open.facts.sweep.strictFrontReadiness.state, 'ready');
  assert.equal(open.created, 0, 'the OPEN_FRONT_BATCH round reads no full-sweep page');
  assert.deepEqual([open.full.nextPage, open.full.nextIndex], [anchored.nextPage, anchored.nextIndex]);
  // Generation 23 (PR #1032, DESIGN §62.8): the batch's first refresh, right after its open round, skips the segment too (the binding and
  // the open are the only two rounds after the last segment), and still renews the strict-front observation.
  const first = await e.round();
  assert.equal(first.facts.decision, 'TRAIN_FRONT_BATCH_RUNNING', JSON.stringify(first.facts));
  assert.equal(first.facts.sweep.strictFrontReadiness.state, 'ready');
  assert.ok(Date.parse(first.facts.sweep.strictFrontReadiness.writtenAt) > Date.parse(open.facts.sweep.strictFrontReadiness.writtenAt), 'a fresh observation');
  assert.equal(first.created, 0, 'the first refresh round after the open reads no full-sweep page');
  assert.deepEqual([first.full.nextPage, first.full.nextIndex], [anchored.nextPage, anchored.nextIndex]);
  // Three rounds in a row skipped it: the next round reads full-sweep pages, and the take-over full sweep goes on to its end.
  const running = await e.round();
  assert.equal(running.facts.decision, 'TRAIN_FRONT_BATCH_RUNNING', JSON.stringify(running.facts));
  assert.ok(running.created > 0, 'the round after three skipped rounds reads full-sweep pages');
  assert.ok(running.full.nextPage > anchored.nextPage, JSON.stringify(running.full));
  // Task e30b5a36 (addition): a round that only refreshes the running front batch's strict-front observation (TRAIN_FRONT_BATCH_RUNNING,
  // e.g. the resident's refresh before stage 8) skips the segment too, when the round before it swept; the round after it sweeps again.
  const refresh = await e.round();
  assert.equal(refresh.facts.decision, 'TRAIN_FRONT_BATCH_RUNNING', JSON.stringify(refresh.facts));
  assert.equal(refresh.facts.sweep.strictFrontReadiness.state, 'ready');
  assert.ok(Date.parse(refresh.facts.sweep.strictFrontReadiness.writtenAt) > Date.parse(running.facts.sweep.strictFrontReadiness.writtenAt), 'a fresh observation');
  assert.equal(refresh.created, 0, 'the refresh round reads no full-sweep page');
  assert.deepEqual([refresh.full.nextPage, refresh.full.nextIndex], [running.full.nextPage, running.full.nextIndex]);
  const again = await e.round();
  assert.equal(again.facts.decision, 'TRAIN_FRONT_BATCH_RUNNING', JSON.stringify(again.facts));
  assert.ok(again.created > 0, 'the round after a skipped refresh sweeps');
  assert.ok(again.full.state === 'complete' || again.full.nextPage > refresh.full.nextPage, JSON.stringify(again.full));
  e.pageMs = 0;
  let last = again;
  for (let i = 0; i < 6 && last.full.state !== 'complete'; i++) last = await e.round();
  assert.equal(last.full.state, 'complete', JSON.stringify(last.full));
  assert.equal(last.facts.sweep.fullSweep.sinceOn, true);
});

test('take-over front (task e30b5a36): a binding that never binds, or an open that opens nothing, cannot starve the full sweep', async t => {
  await t.test('binding named again and again', async t => {
    const e = await takeoverRunning(t);
    const rounds = [];
    for (let i = 0; i < 10 && rounds.at(-1)?.full.state !== 'complete'; i++) rounds.push(await e.round());
    const pending = rounds.slice(0, -1);
    for (const r of pending) assert.deepEqual(r.facts.frontBind, { pr: 910, headSha: H, claimId: CLAIM }, JSON.stringify(r.facts));
    assert.deepEqual(pending.map(r => r.created > 0), pending.map((r, i) => i % 2 === 1), 'at most every other round skips the segment');
    assert.equal(rounds.at(-1).full.state, 'complete', JSON.stringify(rounds.at(-1).full));
    assert.equal(rounds.at(-1).facts.frontBind, undefined, 'the completed take-over needs no binding exception');
  });
  // Generation 23 (PR #1032, DESIGN §62.8): the first refresh may follow the skipped binding and open rounds, so an open now has a bound of
  // its own: after three rounds in a row skipped the segment (bind, open, first refresh), the open of the next front (here a new head of the
  // bound PR, a front no round judged yet) reads full-sweep pages; before generation 23 any open of a front not judged before skipped.
  await t.test('an open right after three skipped rounds', async t => {
    for (const skippedBefore of [true, false]) await t.test(`three skipped before: ${skippedBefore}`, async () => {
      const e = await takeoverRunning(t);
      const H2 = sha(0x4242), S2 = sha(0x4343);
      e.gh.world.commits.set(S2, { sha: S2, tree: sha(0x4444), parents: [T, H2] });
      assert.equal((await e.round()).created, 0, 'the binding round skips');
      e.native.holder = { ...e.native.holder, boundPr: `${REPO}#910`, pr: 910, boundPrs: [`${REPO}#910`], prs: [910] };
      const open = await e.round();
      assert.deepEqual([open.facts.decision, open.created], ['OPEN_FRONT_BATCH', 0]);
      const refresh = await e.round();
      assert.deepEqual([refresh.facts.decision, refresh.created], ['TRAIN_FRONT_BATCH_RUNNING', 0], 'the first refresh skips');
      if (!skippedBefore) assert.ok((await e.round()).created > 0, 'the round after them sweeps');
      // The PR gets a new head: a new front, judged by no round yet, with no batch of its own.
      const pr = e.gh.world.pulls.get(910);
      Object.assign(pr, { head: H2, mergeCommitSha: S2, updated: iso(e.now) });
      const next = await e.round();
      assert.equal(next.facts.decision, 'OPEN_FRONT_BATCH', JSON.stringify(next.facts));
      assert.equal(next.facts.openFrontBatch.headSha, H2);
      if (skippedBefore) assert.ok(next.created > 0, 'three rounds in a row skipped: the open reads full-sweep pages');
      else assert.equal(next.created, 0, 'the round before counted a segment: the open skips');
    });
  });
  await t.test('touch running refused', async t => {
    const e = await takeoverRunning(t);
    e.native.holder = { ...e.native.holder, boundPr: `${REPO}#910`, pr: 910, boundPrs: [`${REPO}#910`], prs: [910] };
    e.native.port.touch = async i => { e.native.calls.push(['touch', i]); return { onDuty: true, touched: false, until: e.native.holder.mergeSlotUntil, claims: [CLAIM], returned: null }; };
    const first = await e.round();
    assert.equal(first.facts.decision, 'TRAIN_FRONT_BUDGET_SHORT', JSON.stringify(first.facts));
    assert.equal(first.created, 0);
    const second = await e.round();
    assert.ok(second.created > 0, 'the same front judged again without a batch: the segment runs');
    assert.ok(second.full.nextPage > first.full.nextPage, JSON.stringify(second.full));
  });
});

// ---- Task bd70d009: the batch-open forecast must treat strict as off on the push route, like the final decision ----
// On route push the train lands merge(T, H) itself and the final decision reads strict as off (48c0829e6); the forecast that picks
// which sweep segments this round skips (frontPlan) used the real rules, so a behind head forecast FRONT_NEEDS_MAIN_MERGE, the
// skip never fired, and the round that opened ran a full-sweep segment (~2.6 minutes in the field) it did not need.
const MAIN_RS = 24182890, FF_RS = 27500001;
const SIX = ['whimwren-work-admission', 'gitleaks', 'trivy', 'contract-placement', 'whimwren-admission-verified', 'whimwren-merge-slot'];
function pushWorldRules() {
  return [
    { type: 'deletion', rulesetId: MAIN_RS, parameters: null },
    { type: 'non_fast_forward', rulesetId: MAIN_RS, parameters: null },
    { type: 'pull_request', rulesetId: MAIN_RS, parameters: { allowed_merge_methods: ['merge'] } },
    { type: 'required_status_checks', rulesetId: MAIN_RS, parameters: { strict_required_status_checks_policy: true,
      required_status_checks: [...SIX.map(context => ({ context, integration_id: APP })), { context: 'whimwren-train-landed', integration_id: APP }] } },
    { type: 'deletion', rulesetId: FF_RS, parameters: null },
    { type: 'non_fast_forward', rulesetId: FF_RS, parameters: null }
  ];
}
test('push route (task bd70d009): a behind head opens, and the round that opens skips the full-sweep segment', async t => {
  const e = await setup(t, { strict: true, fullDone: false, native: healthy });
  e.gh.world.rules = pushWorldRules();
  e.gh.readRuleset = async id => ({ id, currentUserCanBypass: id === MAIN_RS ? 'always' : 'never' });
  for (let n = 1; n <= 300; n++) e.gh.pull(n, { state: 'closed', head: sha(0x9000 + n), updated: iso(NOW - 30 * 86_400_000) });
  e.pageMs = 100_000;
  e.gh.world.hooks.pullsPage = sort => { if (sort === 'created') e.now += e.pageMs; };
  e.gh.world.behindHeads = new Set([H]);
  let n = 0;
  const run = async () => { e.now += 5 * 60_000; const before = created(e);
    const r = await runTrain({ job: jobOf({ createdAt: iso(e.now), runId: runIdOf(++n), sweep: 'audit' }), github: e.gh, native: e.native.port, ledger: e.ledger,
      sweepStore: e.store, publications: e.publications, clock: e.clock, sleep: e.sleep, layerOfPaths: () => 'code',
      landing: { fastForwardMain: async () => ({}), pointRef: async () => ({}) }, trainLanding: { landing: 'push', batchMax: 4, batchChain: true, unreadable: false } });
    return { ...r, created: created(e) - before }; };
  // train=on: the take-over full sweep starts and runs (one full-sweep page per round); the queue is empty.
  e.native.holders = [];
  for (let i = 0; i < 2; i++) assert.ok((await run()).created > 0, 'the take-over full sweep runs');
  e.native.holders = undefined;
  // The head is behind main; on the push route the forecast reads strict as off (like the final decision), so the round opens.
  const open = await run();
  assert.equal(open.facts.decision, 'OPEN_FRONT_BATCH', JSON.stringify(open.facts));
  assert.equal(open.created, 0, 'the round that opens on the push route reads no full-sweep page');
});
