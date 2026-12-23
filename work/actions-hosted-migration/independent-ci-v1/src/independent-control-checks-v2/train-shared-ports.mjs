import { digest } from '../proof.mjs';
import { TRAIN_PROTOCOL_VERSION, trainBatchKey, trainEffectKey, trainHeadWorkKey, trainLandingSlotKey } from '../merge-train-v2-contract.mjs';
import { ABSENT_OID, HOSTED_STAGING_FULL_REFS, LEGACY_STAGING_FULL_REF, STAGING_FULL_REFS, WHIMWREN_STAGING_HOSTED_REF, WHIMWREN_STAGING_REF,
  publishTrainStaging, reconcileTrainIntent, trainMainContains } from './train-landing.mjs';

const SHA = /^[0-9a-f]{40}$/;
const HASH = /^[0-9a-f]{64}$/;
const handle = ({ batchId, generation }) => ({ batchId, generation });
const markerDate = '1970-01-01T00:00:00Z';
// 托管兜底（PLAN-train-hosted-fallback-20261205 2.2）：一批的暂存引用，完整引用名；暂存意图没有 stagingRef 即节点那条。
// Whimwren 改名 B7-1e（映射表 b4-train-branch）：写侧翻到新名。新批一律把 stagingRef 写进暂存意图（新名不是"缺省"）；
// 改名前开的批意图里没有 stagingRef，仍按旧名 clued-train/staging 读（stagingRefs）。
const NODE_STAGING = `refs/${WHIMWREN_STAGING_REF}`;
const HOSTED_STAGING = `refs/${WHIMWREN_STAGING_HOSTED_REF}`;
const stagingFail = code => { throw Object.assign(new Error(code), { code }); };
// 读回的引用按这批的暂存引用取 stagingSha：托管批取 stagingHostedSha（读不到即抛，不拿节点那条的值顶替）。
// Whimwren 改名 B7-1d：暂存意图没有 stagingRef 一律是旧名 clued-train/staging（与服务端 coalesce 缺省一致）；新旧两套
// 暂存引用都认，新名的值取自端口读回的 stagingShas（读不到即抛）。
function stagingRefs(refs, stagingRef) {
  const ref = stagingRef === undefined || stagingRef === null ? LEGACY_STAGING_FULL_REF : stagingRef;
  if (!STAGING_FULL_REFS.includes(ref)) stagingFail('TRAIN_STAGING_REF_INVALID');
  if (ref === LEGACY_STAGING_FULL_REF) return refs;
  const value = ref === HOSTED_STAGING_FULL_REFS[0] ? refs?.stagingHostedSha : refs?.stagingShas?.[ref];
  if (!refs || !(value === ABSENT_OID || SHA.test(value ?? ''))) stagingFail('TRAIN_STAGING_REF_UNREADABLE');
  return { ...refs, stagingSha: value };
}

// stagingRoute（可选，异步）：推 S 之前判这一批推哪条暂存引用，答两条完整引用名之一；没传、出错都按节点那条（读不到即按节点走）。
export function createSharedTrainPorts({ transport, config, github, landing, clock = Date.now, stagingRoute = null }) {
  const scope = transport.scope;
  const call = (action, fields = {}) => transport.command({ ...fields, action, scope: scope.contextKey,
    repository: config.repository, protocol_version: TRAIN_PROTOCOL_VERSION });
  const project = batch => ({
    ...batch, scope, testTree: batch.treeSha, steps: batch.steps.map(step => step.sha),
    generationRefOid: batch.stagingObservation?.generationRefOid,
    ...(['sent', 'unknown'].includes(batch.landingIntent?.state)
      ? { landing: { state: batch.landingIntent.state, intent: landingIntent(batch.landingIntent) } } : {}),
  });
  // config.sharedBatchSource (the train tick): the server keys batches by its configured source, not by this code's digest.
  const sharedBatchSource = config.sharedBatchSource === true;
  const sourceHeld = batch => (sharedBatchSource ? HASH.test(batch?.sourceSha256 ?? '') : batch?.sourceSha256 === config.sourceManifestSha256);
  const exact = (batch, expected) => sourceHeld(batch) && batch.testSha === expected.testSha
    && batch.baseSha === expected.baseSha && batch.members?.[0]?.pr === expected.pr && batch.members[0].headSha === expected.headSha
    && batch.batchId === trainBatchKey({ ...scope, baseSha: batch.baseSha, members: batch.members,
      sourceSha256: batch.sourceSha256, policyVersion: batch.policyVersion, round: batch.round });
  const authorized = async () => {
    const probe = await call('role_probe');
    return probe.status === 'ok' && probe.protocol_version === TRAIN_PROTOCOL_VERSION && probe.on_duty === true && probe.stop_scope === 'none'
      && probe.node_id === transport.nodeId && probe.binding_generation === transport.bindingGeneration
      && probe.source_manifest_sha256 === config.sourceManifestSha256
      && Boolean(config.mergeTrainNode?.atomicLandingQualificationRef)
      && probe.atomic_landing_qualification_ref === config.mergeTrainNode.atomicLandingQualificationRef;
  };
  const marker = async (batch, predecessor, effectId, transition) => landing.createGenerationMarker({
    parentOid: predecessor === ABSENT_OID ? batch.baseSha : predecessor, treeOid: batch.treeSha, effectId, transition, createdAt: markerDate,
  });

  async function settleStage(batch) {
    const original = batch.stagingIntent;
    // F: 暂存意图残缺不再是静默返回：抛带码错误，由 runSharedTrain 的 catch 记进 facts.reason，这一拍失败。
    if (!original || !SHA.test(original.successorRefOid ?? '') || !SHA.test(original.stagingBeforeOid ?? ''))
      throw Object.assign(new Error('TRAIN_STAGING_INTENT_INVALID'), { code: 'TRAIN_STAGING_INTENT_INVALID' });
    const effectId = trainEffectKey({ ...scope, action: 'staging_publish',
      subject: [batch.batchId, original.generation, original.generationRefOid, batch.baseSha, batch.testSha] });
    const intent = { ...original, effectId, slotId: trainLandingSlotKey(scope), stagedRefOid: original.successorRefOid };
    const readRefs = async () => stagingRefs(await landing.readTrainRefs(), original.stagingRef);
    let result = await publishTrainStaging({ intent, port: landing, readRefs, clock });
    if (result.state === 'unknown' && batch.stagingState === 'reserved' && batch.generation === original.generation
      && result.refs?.mainSha === batch.baseSha && result.refs?.generationRefOid === original.generationRefOid
      && result.refs?.stagingSha === original.stagingBeforeOid
      // E: 原值就是 S 时只差代次那一条更新，照常发；否则 S 已在暂存上就不重发暂存。
      && (result.refs.stagingSha !== batch.testSha || original.stagingBeforeOid === batch.testSha)) {
      const sent = await call('staging_send', handle(batch));
      if (sent.stagingState === 'sent') {
        result = await publishTrainStaging({ intent, port: landing, readRefs, send: true, clock });
        // F: 发出后读回未生效：抛 TRAIN_STAGING_UNCONFIRMED:<GitHub 首条错误类型或 ref_mismatch>。
        if (result.unconfirmed)
          throw Object.assign(new Error(`TRAIN_STAGING_UNCONFIRMED:${result.unconfirmed}`),
            { code: `TRAIN_STAGING_UNCONFIRMED:${result.unconfirmed}` });
      }
    }
    // F: 发出那一拍之后（批的 stagingState 已是 sent/unknown），每拍读回仍证明没生效也要抛，否则只红一拍、
    // 之后每拍都绿、批永远卡住。读回已生效或读不全时保持原行为。
    if (result.state === 'unknown' && ['sent', 'unknown'].includes(batch.stagingState)
      && result.refs?.mainSha === batch.baseSha && result.refs?.generationRefOid === original.generationRefOid
      && result.refs?.stagingSha === original.stagingBeforeOid)
      throw Object.assign(new Error('TRAIN_STAGING_UNCONFIRMED:not_applied'), { code: 'TRAIN_STAGING_UNCONFIRMED:not_applied' });
    if (result.state === 'staged') {
      await call('staging_publish', { ...handle(batch), observation: { testSha: batch.testSha,
        generationRefOid: result.generationRefOid, evidence_digest: digest(result) } });
    }
  }

  let active = null;
  async function stagedBatch(expected) {
    if (!await authorized()) return null;
    const pending = await call('work_pending');
    if (pending.status !== 'ok') return null;
    // 己″ 并行二分: 一个目标上最多可同时有两个未结子批，逐个读回，按本批登记的 S 找到自己的那一批。没有 active_batch_ids 的旧服务端
    // 只有一个未结批，退回 active_batch_id。
    const ids = Array.isArray(pending.active_batch_ids) ? pending.active_batch_ids
      : HASH.test(pending.active_batch_id ?? '') ? [pending.active_batch_id] : [];
    for (const batchId of ids) {
      if (!HASH.test(batchId ?? '')) continue;
      const batch = await call('batch_read', { batchId });
      if (exact(batch, expected) && batch.state === 'waiting_checks' && batch.stagingState === 'settled') return batch;
    }
    return null;
  }
  function landingIntent(result) {
    return { ...result.intent, effectId: result.effect_key, slotId: trainLandingSlotKey(scope), landedRefOid: result.successorRefOid };
  }
  async function reconcile(batch, intent, result) {
    const landed = result.state === 'landed';
    const observation = landed ? { mainSha: result.refs?.mainSha ?? result.mainSha,
      generationRefOid: result.refs?.generationRefOid ?? intent.landedRefOid, containsTestSha: true, evidence_digest: digest(result) } : null;
    const settled = await call('landing_reconcile', { ...handle(batch), effect_key: intent.effectId, observation });
    return { ...settled, effectId: settled.effect_key };
  }
  return Object.freeze({
    protocolVersion: TRAIN_PROTOCOL_VERSION, repositoryId: scope.repositoryId, sharedBatchSource,
    atomicLandingQualified: authorized,
    async readAdmission(job, input) {
      if ((input.pr_ref !== undefined && input.pr_ref !== job.repo + '#' + job.pr)
        || (input.head_sha !== undefined && input.head_sha !== job.headSha)
        || (input.scope !== undefined && input.scope !== scope.contextKey)) return { status: 'rejected', error_code: 'ci_work_lease_stale' };
      if (input.action === 'resolve_pr_claim') return call('resolve_pr_claim', { pr: job.pr, head_sha: job.headSha, base_sha: job.baseSha });
      if (input.action !== undefined && input.action !== 'verify_head') return { status: 'rejected', error_code: 'ci_work_lease_stale' };
      const work_key = trainHeadWorkKey({ ...scope, pr: job.pr, headSha: job.headSha, action: 'verify_head' });
      return call('head_admission_read', { work_key, base_sha: input.base_sha ?? job.baseSha, changed_paths: input.changed_paths });
    },
    async stageBatch(batch) {
      // F: 未取得落地资格不再是静默返回：抛带码错误（推暂存是主路径，不做就是停摆）。
      if (!landing || !await authorized())
        throw Object.assign(new Error('TRAIN_STAGING_NOT_QUALIFIED'), { code: 'TRAIN_STAGING_NOT_QUALIFIED' });
      if (!batch.stagingState || batch.stagingState === 'reserved' && batch.stagingIntent?.generation !== batch.generation) {
        const read = await landing.readTrainRefs();
        // 唯一保留的安静返回：main 已不是批的 base（下一拍由 processSharedBatch 的改基/回队列处理）。
        if (read.mainSha !== batch.baseSha) return;
        // 托管兜底：先判引用（一批定一次，记进暂存意图），再取这条引用的旧值作 stagingBeforeOid。只在走托管时带 stagingRef。
        let stagingRef = NODE_STAGING;
        if (typeof stagingRoute === 'function') {
          try { stagingRef = await stagingRoute(); } catch { stagingRef = NODE_STAGING; }
          if (stagingRef !== HOSTED_STAGING) stagingRef = NODE_STAGING;  // 只认这一版写的两条（NODE_STAGING / HOSTED_STAGING）
        }
        const refs = stagingRefs(read, stagingRef);
        // E: refs.stagingSha === batch.testSha（S 已在暂存上）不再返回：照常 prepare（stagingBeforeOid 记为 S），
        // send 时端口只发代次那一条更新（train-landing-port.mjs stageIntent），只推进代次。
        const effectId = trainEffectKey({ ...scope, action: 'staging_publish',
          subject: [batch.batchId, batch.generation, refs.generationRefOid, batch.baseSha, batch.testSha] });
        // 辛① (A): 代次为全零（引用不存在）时 marker() 以批的 base 为父建 stage 标记，随暂存同一次原子更新建出两条引用。
        const successorRefOid = await marker(batch, refs.generationRefOid, effectId, 'stage');
        batch = await call('staging_prepare', { ...handle(batch), generationRefOid: refs.generationRefOid,
          stagingBeforeOid: refs.stagingSha, successorRefOid, ...(stagingRef !== LEGACY_STAGING_FULL_REF ? { stagingRef } : {}) });
      }
      await settleStage(batch);
    },
    async reconcileBatch(batch) {
      if (!landing) return;
      if (!batch.landingIntent) return settleStage(batch);
      const record = batch.landingIntent;
      const intent = landingIntent(record);
      if (record.state !== 'settled') {
        if (record.state === 'reserved') return;
        const result = await reconcileTrainIntent({ intent, readRefs: () => landing.readTrainRefs(),
          contains: (test, tip) => trainMainContains(github, test, tip) });
        await reconcile(batch, intent, result);
        return;
      }
      const { mainSha } = await landing.readTrainRefs();
      if (mainSha !== intent.testSha && await trainMainContains(github, intent.testSha, mainSha) !== true) return;
      for (const member of [...batch.members.slice(1), batch.members[0]]) {
        const pull = await github.readPullRequest(member.pr);
        if (pull?.number !== member.pr || pull.head?.sha !== member.headSha) return;
        const result = await call('claim_adopt', { ...handle(batch), effect_key: intent.effectId, member,
          evidence_digest: digest({ member, mainSha, headSha: pull.head.sha, receipt_id: record.receipt_id }) });
        if (result.status !== 'committed') throw Object.assign(new Error('TRAIN_BATCH_STALLED'), { code: 'TRAIN_BATCH_STALLED',
          reason: 'claim_adopt:' + (result?.error_code ?? result?.reason ?? 'refused') });
      }
    },
    async confirmFront(expected) { return (await stagedBatch(expected)) !== null; },
    async readBatch(expected) {
      const batch = landing ? await stagedBatch(expected) : null;
      if (!batch) return null;
      const acquired = await call('batch_acquire', { batchId: batch.batchId });
      if (!exact(acquired, expected) || acquired.state !== 'waiting_checks' || !Number.isSafeInteger(acquired.generation)) return null;
      active = project(acquired);
      return active;
    },
    async release() {
      if (active) await call('batch_release', handle(active));
      active = null;
    },
    readRuleBypass: ({ rulesetId }) => github.readRuleBypass(rulesetId),
    async verifyMember({ batch, member }) {
      if (active !== batch) return false;
      const pull = await github.readPullRequest(member.pr);
      return pull?.number === member.pr && pull.state === 'open' && pull.draft === false && pull.merged === false
        && pull.head?.sha === member.headSha && pull.head.repo?.full_name === config.repository
        && pull.base?.ref === 'main' && pull.base.repo?.full_name === config.repository;
    },
    async prepareLanding({ batch, evidence }) {
      if (batch !== active || !await authorized()) return null;
      const refs = await landing.readTrainRefs();
      // 辛① (A): 落地准备读到代次为全零（引用不存在）：在向服务端写任何东西之前抛错点名，不留下带全零代次的半截落地意图。
      if (refs.generationRefOid === ABSENT_OID) throw Object.assign(new Error('TRAIN_GENERATION_ABSENT_AT_LANDING'),
        { code: 'TRAIN_GENERATION_ABSENT_AT_LANDING' });
      // 己″ 用例⑤: 落地看 main 与本批登记的 S，不再要求 staging 当前尖端仍是本批的 S。
      if (refs.mainSha !== batch.baseSha) return null;
      const effectId = trainEffectKey({ ...scope, action: 'landing_send',
        subject: [batch.batchId, batch.generation, refs.generationRefOid, batch.baseSha, batch.testSha] });
      const successorRefOid = await marker(batch, refs.generationRefOid, effectId, 'land');
      const result = await call('landing_prepare', { ...handle(batch), generationRefOid: refs.generationRefOid, successorRefOid,
        evidence_digest: digest(evidence), requiredRunsSha256: evidence.requiredRunsSha256 });
      // C11（8cc0bb57）：落地准备被拒且是 ci_work_lease_stale —— 这一批的成员在 waiting_checks 期间被撤回准入（服务端按批成员判，
      // 除豁免命令外一律该拒）。用 readBatch 刚持有的租约整批清理（batch_cleanup 豁免，reason 不带 blockedMember）；
      // 受理（state==='invalidated'）回 { state: 'cleaned' } 让 landOneV2 等下一拍重新成团，不判红；清理也被拒则照旧回 null，不吞错。
      if (result?.status === 'rejected' && result.error_code === 'ci_work_lease_stale') {
        const cleanup = await call('batch_cleanup', { ...handle(batch), reason: 'PR_NOT_OPEN_OR_CHANGED', observedBaseSha: refs.mainSha });
        return cleanup?.state === 'invalidated' ? { state: 'cleaned' } : null;
      }
      return result.effect_key === effectId ? { state: result.state, intent: landingIntent(result) } : null;
    },
    async authorizeLandingSend(intent, evidence) {
      if (!active || intent.batchId !== active.batchId || intent.generation !== active.generation
        || evidence.requiredRunsSha256 !== active.requiredRunsSha256) return false;
      const result = await call('landing_send', { ...handle(active), effect_key: intent.effectId });
      return result.state === 'sent' && result.effect_key === intent.effectId;
    },
    reconcileLanding: ({ intent, result }) => reconcile(active, intent, result),
    async bisectBatch({ batch, terminal, evidenceDigest, requiredRunsSha256 }) {
      if (batch !== active) return null;
      return call('batch_bisect', { ...handle(batch), testSha: batch.testSha, terminal, evidence_digest: evidenceDigest, requiredRunsSha256 });
    },
  });
}
