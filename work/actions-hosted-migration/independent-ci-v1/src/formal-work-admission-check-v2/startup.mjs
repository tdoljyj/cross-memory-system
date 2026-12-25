// Stage 1 entry of Source v2 (run by the generic helper as whimwren-control):
//   node startup.mjs --run --stage <nonce> --config-sha256 <sha>
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { EffectJournal } from '../effect-journal.mjs';
import { recordBatchClaim, readBatchClaim, rewriteUnpublishedBatchClaim, withBatchClaimPublication } from '../batch-claim-v2.mjs';
import { runEntry, controllerPrincipal, controllerPorts, protectedTrainPort, publicationControllerGithub, observationLog, authorityOf } from '../resident-v2/entry-runtime.mjs';
import { STATE_V2 } from '../resident-v2/layout.mjs';
import { createProductionWorkAdmissionPublisherV2 } from './publisher.mjs';
import { readStageTrainModeFact, trainPortsV2 } from '../independent-control-checks-v2/train-mode.mjs';
import { readStageBatchRoute } from '../independent-control-checks-v2/batch-route.mjs';
import { createClaimAssistNative, stage1WithLease, stage1FrontRequeue } from '../independent-control-checks-v2/claim-assist-native.mjs';
import { trainHeadProtocolOf } from '../../../../../scripts/ci/whimwren-independent-publication-port.mjs';
import { isTrainFrontJobV2 } from '../job-v2.mjs';
import { createSharedTrainPorts } from '../independent-control-checks-v2/train-shared-ports.mjs';

export async function main(argv = process.argv.slice(2), output = process.stdout,
  { run = runEntry, readPrincipal = controllerPrincipal, effectsRoot = STATE_V2.effectsWorkAdmission, protectedTrainTransport, fetchImpl } = {}) {
  return run({ argv, entryRole: 'work-admission', moduleUrl: import.meta.url, output, protectedTrainTransport,
    body: async ({ args, inputs, held, live, sourceRoot, protectedTrainTransport: transport = protectedTrainTransport }) => {
    const job = inputs.jobs[0];
    const train = protectedTrainPort(inputs.record, transport, live);
    if (train !== undefined && typeof train.command !== 'function')
      return { status: 'BLOCKED', reason: 'ci_train_protocol_unconfirmed', sideEffects: 0 };
    if (train && isTrainFrontJobV2(job)) {
      // The native batch owns the already-issued H admission and the S runs.
      // Stage 8 independently acquires it and verifies live rules before landing.
      const { trainMode, unreadable } = await readStageTrainModeFact(inputs.dir);
      const shared = createSharedTrainPorts({ transport: train, config: inputs.record.config });
      if (trainMode === 'on' && !unreadable && await shared.confirmFront(job))
        return { status: 'SETTLED', sideEffects: 0 };
      return { status: 'BLOCKED', reason: 'TRAIN_LANDING_CHECKS_PENDING', sideEffects: 0 };
    }
    const { appKey, nativeToken, bindingId } = await readPrincipal(inputs.record);
    const log = observationLog(effectsRoot, job.id);
    // bc982192: the batch's own route stamp from this stage directory (batch-route.mjs; none: main's tip is the batch base).
    const batchRoute = await readStageBatchRoute(inputs.dir);
    const ports = controllerPorts({ record: inputs.record, appKey, nativeToken, bindingId, policyText: held.policyText, sourceRoot,
      live, log, batchRoute, baseFetch: fetchImpl, protectedTrainTransport: transport });
    const { admission } = ports;
    const journal = await EffectJournal.open(effectsRoot);
    const github = publicationControllerGithub({ ports, jobs: inputs.jobs, journal, args, record: inputs.record, plan: inputs.plan });
    const batchClaims = {
      read: async j => { try { return await readBatchClaim(STATE_V2.batchClaims, j); } catch (e) { if (e.code === 'BATCH_CLAIM_MISSING') return null; throw e; } },
      record: (j, claim, at) => recordBatchClaim(STATE_V2.batchClaims, j, claim, at),
      rewrite: (...args) => rewriteUnpublishedBatchClaim(STATE_V2.batchClaims, ...args),
      withPublication: (...args) => withBatchClaimPublication(STATE_V2.batchClaims, ...args),
    };
    // Merge train (§41.2, §41.4): the installed train.enabled from this stage directory (default off); with it on, the
    // holders, touch and sweep-proof ports for the front batch's second touch running.
    const { trainMode, unreadable: trainModeUnreadable } = await readStageTrainModeFact(inputs.dir);
    const { slotNative = null, sweepStore = null } = await trainPortsV2({ trainMode, record: inputs.record, fetchImpl: ports.fetchImpl, nativeToken, github: ports.github });
    const result = await createProductionWorkAdmissionPublisherV2({ github, journal, admission, assertLive: live, record: log, authority: authorityOf(inputs.record.accepted), batchClaims,
      trainMode, trainModeUnreadable, slotNative, sweepStore, scanStartRegistrySha256: ports.scanStartRegistrySha256,
      // Generation 10: the held record's end (runEntry sets it), so a re-read wait never leaves the withdrawal without time.
      deadlineAt: () => live.deadlineAt ?? null }).publish(job);
    // 协议 2 结清时登记共享首次入队待办。曾经在车头的 PR 也由同一入口评估。
    if (trainHeadProtocolOf(github) !== null && !isTrainFrontJobV2(job)) return result;
    // Generation 12 (resident DESIGN 56.4): an admitted batch whose claim's lease is shorter than STAGE1_LEASE_MINUTES gets it extended
    // with the CI identity (claim-assist-native.mjs#stage1WithLease). Not part of the publication: only the reported lease end changes,
    // to what Native answered; never throws.
    const claimAssist = createClaimAssistNative({ config: inputs.record.config, fetchImpl: ports.fetchImpl, nativeToken });
    let leased;
    try { leased = await stage1WithLease({ result, claimAssist, job, now: Date.now(), record: log }); } catch { leased = result; }
    // Generation 28 (resident docs/adr/0016): the train front's PR whose claim left the queue when its older head failed joins again at this
    // new head's stage 1 (claim-assist-native.mjs#stage1FrontRequeue); only the reported merge-queue entry changes; never throws.
    try { return await stage1FrontRequeue({ result: leased, job, trainMode, claimAssist, sweepStore, batchClaim: await batchClaims.read(job), record: log }); } catch { return leased; }
  } });
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) process.exitCode = await main();
