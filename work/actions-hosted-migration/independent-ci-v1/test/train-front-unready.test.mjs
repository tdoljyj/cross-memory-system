// 任务 54bf0ccd（节点路线）：合并列车里单个 PR 读不出时只跳过它，后面的照常进批；只有全局冻结才整队停。
import test from 'node:test';
import assert from 'node:assert/strict';
import { admittedFacts } from './resident-v2-fixtures.mjs';
import { digest } from '../src/proof.mjs';
import { protectedTrainPort } from '../src/resident-v2/entry-runtime.mjs';
import { runTrain, sharedBatchEffects, sharedTrainRuntime } from '../src/independent-control-checks-v2/train-maintenance.mjs';
import { createSharedTrainPorts } from '../src/independent-control-checks-v2/train-shared-ports.mjs';
import { REPO, REPOSITORY_ID, SOURCE, NODE, QUALIFICATION, SCOPE, NOW, MEMBERS, iso, world, trainJob, clock } from './train-world.mjs';

// 节点入口的 stage 10（同 train-world.mjs#nodeTick 的装配）；frozenPrs：这些 PR 的完整准入答 frozen。
async function stage10(w, { frozenPrs = [], evaluated = [] } = {}) {
  const config = { repository: REPO, repositoryId: REPOSITORY_ID, scope: SCOPE.contextKey, sourceManifestSha256: SOURCE,
    mergeTrainProtocolVersion: 2, mergeTrainNode: { atomicLandingQualificationRef: QUALIFICATION } };
  const transport = protectedTrainPort({ config }, { nodeId: NODE, bindingGeneration: 1, scope: SCOPE, command: w.server }, () => {});
  const admission = { async evaluatePr(candidate, packet, { batchClaim }) {
    evaluated.push(candidate.pr);
    const admitted = admittedFacts(candidate, { ...batchClaim, expiresAt: iso(Date.now() + 3_600_000) }, packet,
      { observedAt: Date.now(), slotUntil: Date.now() + 600_000, batchClaim });
    if (!frozenPrs.includes(candidate.pr)) return admitted;
    const { observationSha256, ...rest } = admitted;
    const facts = { ...rest, mode: { ...rest.mode, state: 'frozen' } };
    return { ...facts, observationSha256: digest(facts) };
  } };
  const job = trainJob();
  const flat = createSharedTrainPorts({ transport, config, github: w.github, landing: w.landing, clock });
  const trainV2 = sharedTrainRuntime({ transport, batchEffects: sharedBatchEffects({ flat, landing: w.landing, github: w.github }),
    admission, github: w.github, job, live() {} });
  return runTrain({ job, github: w.github, native: {}, landing: w.landing, trainV2, admission, live() {}, assertLive() {}, clock,
    trainLanding: { landing: 'push', batchMax: 4, batchChain: true, unreadable: false } });
}

test('节点路线：队首 readChangedPaths 抛错，后面照常进批，队首留在队里', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const [front, second] = MEMBERS;
  const w = world();
  const read = w.github.readChangedPaths;
  w.github.readChangedPaths = async job => {
    if (job.pr === front.pr) throw Object.assign(new Error('pr_files_page_limit'), { code: 'pr_files_page_limit' });
    return read(job);
  };
  const out = await stage10(w);
  assert.deepEqual(w.effects.batches, [[second.pr]], JSON.stringify(out.facts));
  assert.deepEqual(w.effects.returned, []);
  assert.ok(w.queued.some(m => m.pr === front.pr));
});

// 守卫（修前修后都绿）：全局冻结仍整队停——后面的成员不求值、不组批、不退回。
test('节点路线：队首答 frozen 时整队停', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const [front] = MEMBERS;
  const w = world();
  const evaluated = [];
  const out = await stage10(w, { frozenPrs: [front.pr], evaluated });
  assert.deepEqual(evaluated, [front.pr], JSON.stringify(out.facts));
  assert.equal(out.facts.wait?.code, 'QUEUE_NOT_READY', JSON.stringify(out.facts));
  assert.deepEqual(out.facts.wait.prs, [front.pr]);
  assert.deepEqual(w.effects.batches, []);
  assert.deepEqual(w.effects.returned, []);
});
