// 拆自 train-executor-db.test.mjs（任务 09841669 PR-E）：用例原样搬来，共用夹具在 train-executor-db-fixtures.mjs。
import test from 'node:test';
import assert from 'node:assert/strict';
import { drill, probe, landReadyBatch } from './merge-train-rollout-db.test.mjs';
import { digest as sha256, sha as sha1, uuid as newId } from './ci-scheduling-stage1-fixture.mjs';
import { workerGatewayRpc } from './worker-gateway-caller-fixture.mjs';
import { membersOf, hostedVerify, subject, claimed, setup, LIVE_REPOSITORY, production, ageSlot } from './train-executor-db-fixtures.mjs';

test('自建 T3：前置不满足一次列全、什么都不写；非托管连接不自建；同仓库号换名不新增登记', async t => {
  const p = await production(t, { projects: 0, bound: false, sealed: false }), { db } = p;
  const empty = { pool: 0, executor: 0, nodes: 0, receipts: 0, enabled: false };
  const failures = [];
  const refused = async (label, missing) => {
    const reply = await p.command('role_probe').catch(error => ({ thrown: error.message }));
    const wrote = await p.written();
    try {
      assert.deepEqual([reply.status, reply.error_code, reply.missing, reply.reason],
        ['rejected', 'ci_train_v2_not_configured', missing, `ci_train_v2_not_configured:${missing.join(',')}`]);
      assert.deepEqual(wrote, empty);
    } catch { failures.push(`${label}: ${JSON.stringify(reply)} ${JSON.stringify(wrote)}`); }
  };
  await refused('三项都不满足（项目 0 个）', ['project_count', 'repo_unbound', 'no_current_seal']);
  await p.keys(2);
  await refused('三项都不满足（项目 2 个）', ['project_count', 'repo_unbound', 'no_current_seal']);
  await p.keys(1);
  await refused('仓库不在绑定、无现行封版', ['repo_unbound', 'no_current_seal']);
  await p.bind();
  await refused('无现行封版', ['no_current_seal']);
  await p.seal();
  await p.unbind();
  await refused('仓库不在绑定', ['repo_unbound']);
  await p.bind();
  await p.keys(0);
  await refused('项目 0 个', ['project_count']);
  await p.keys(2);
  await refused('项目 2 个', ['project_count']);
  await p.keys(1);
  await db.admin.query('update public.whimwren_projects set dismissed_at=clock_timestamp() where id=$1', [db.project]);
  await refused('项目已撤下', ['project_unavailable']);
  await db.admin.query('update public.whimwren_projects set dismissed_at=null where id=$1', [db.project]);
  assert.deepEqual(failures, []);

  // 前置全满足，但连接不是托管连接（用途不是“其他”）：照旧拒，不自建。
  for (const purpose of ['resident-node', 'unspecified']) {
    await p.purpose(purpose);
    const reply = await p.command('role_probe');
    assert.deepEqual([reply.status, reply.error_code], ['rejected', 'admission_binding_required'], `${purpose} ${JSON.stringify(reply)}`);
    assert.deepEqual(await p.written(), empty, `${purpose} 用途的连接触发了自建`);
  }
  await p.purpose('other');
  const probe = await p.command('role_probe');
  assert.equal(probe.status, 'ok', JSON.stringify(probe));
  const built = await p.written();
  // 同一个仓库号换了名字再来：拒，登记行不可改、也不插第二行。
  const renamed = await p.command('role_probe', { repository: 'tdoljyj/renamed-repository' });
  assert.deepEqual([renamed.status, renamed.error_code], ['rejected', 'ci_train_v2_not_configured'], JSON.stringify(renamed));
  assert.deepEqual(await p.written(), built);
  assert.deepEqual((await db.admin.query(`select repository_name from whimwren_private.ci_quota_counters_v1
    where row_kind='repo_registration'`)).rows, [{ repository_name: LIVE_REPOSITORY }]);
});

test('自建 T3：池策略 mode 为 prepared 时节点的协议 2 命令仍被拒，托管执行者不受 mode 限制', async t => {
  const d = await drill(t);
  const node = await d.addNode('prepared-mode-node');
  await d.enableV2();
  assert.equal((await probe(d, node)).on_duty, true);
  await d.admin.query(`update whimwren_private.ci_quota_counters_v1 set policy=policy||'{"mode":"prepared"}'::jsonb
    where project_id=$1 and row_kind='pool_policy'`, [d.project]);
  const refused = await d.command(node, 'role_probe').catch(error => ({ thrown: error.message }));
  assert.notEqual(refused.status, 'ok', JSON.stringify(refused));
  assert.match(JSON.stringify(refused), /CI_TRAIN_V2_NOT_CONFIGURED/i);
  const hx = await d.hostedExecutor();
  assert.equal(hx.probe.status, 'ok', JSON.stringify(hx.probe));
  assert.equal((await d.command(hx, 'work_pending')).status, 'ok');
});

// PR-B ①（PLAN-ji2-gaps-20261201 §1）：生产形状的自建配置里 merge_train_v2 只有四键，staging_actor_id／recovery_actor_id／
// admission_mode 在托管执行者这一侧派生，不再写在配置行里。修前 required_run_register 第一步就被拒（ci_effect_unknown）。
async function productionClaimed(t, p, pr) {
  const { gateway, token, committed } = p.db;
  const task = committed(await workerGatewayRpc(gateway, 'whimwren_record_mutate', token, { operation: 'create', record_type: 'task',
    record_schema_version: 1, lifecycle_status: 'active', scope: p.scope, idempotency_key: newId(), authority: 'observed',
    confidence_reason: 'synthetic production-shape train fixture', source_refs: [], source_unavailable_reason: 'fixture',
    mutation: { title: `Production-shape train fixture ${pr}`, content: 'Synthetic database fixture only.',
      type_fields: { execution_bucket: 'next' }, relations: {} } })).target_refs[0].id;
  const claimResult = committed(await workerGatewayRpc(gateway, 'whimwren_work_claim_v1', token, { scope: p.scope, idempotency_key: newId(),
    task_id: task, write_set: [`work/production-train-fixture/${pr}/**`], holder_session_ref: `production-train-fixture-${pr}` }));
  const item = { pr, head_sha: sha1(`production-head-${pr}`), claim_id: claimResult.claim.claim_id,
    claim_fence: Number(claimResult.claim.fence), execution_epoch: 0 };
  const { execution_epoch } = await p.one('select execution_epoch from whimwren_private.work_claims_v1 where claim_id=$1',
    [item.claim_id]);
  item.execution_epoch = Number(execution_epoch);
  committed(await workerGatewayRpc(gateway, 'whimwren_work_renew_v1', token, { scope: p.scope, action: 'authorize_head',
    claim_id: item.claim_id, fence: item.claim_fence, lease_version: claimResult.claim.lease_version,
    ...(claimResult.lease_key ? { lease_key: claimResult.lease_key } : {}), repository: LIVE_REPOSITORY, head_sha: item.head_sha,
    target_branch: 'main', pr_number: pr, idempotency_key: newId() }));
  const anon = await p.db.connect('anon');
  const legacy = async input => (await anon.query('select public.whimwren_work_verify_v1($1,$2) value',
    [p.db.token, { scope: p.scope, ...input }])).rows[0].value;
  const base = { pr_ref: `${LIVE_REPOSITORY}#${pr}`, head_sha: item.head_sha, base_sha: sha1('base'), target_branch: 'main' };
  await legacy({ action: 'resolve_pr_claim', ...base, read_only: false });
  const admitted = await legacy({ claim_id: item.claim_id, ...base });
  assert.equal(admitted.train_queue, 'queued', JSON.stringify(admitted));
  return { item, anon, legacy };
}

async function productionStage(p, item, { policyVersion = 'merge-train-v2/1' } = {}) {
  const call = (action, fields = {}) => p.command(action, { fields: { scope: p.scope, ...fields } });
  const baseSha = sha1('base');
  const member = { pr: item.pr, headSha: item.head_sha, claimId: item.claim_id, fence: item.claim_fence,
    epoch: item.execution_epoch };
  const batch = await call('batch_reserve', { baseSha, members: [member] });
  assert.equal(batch.state, 'forming', JSON.stringify(batch));
  const testSha = sha1(`production test ${item.pr}`);
  const handle = { batchId: batch.batchId, generation: batch.generation };
  const sealed = await call('batch_seal', { ...handle, testSha, treeSha: sha1('tree'),
    steps: [{ sha: testSha, firstParent: baseSha, secondParent: item.head_sha }], checksPolicyVersion: policyVersion });
  assert.equal(sealed.state, 'sealed', JSON.stringify(sealed));
  const generationRefOid = sha1('production generation');
  assert.equal((await call('staging_prepare', { ...handle, generationRefOid })).stagingState, 'reserved');
  assert.equal((await call('staging_send', handle)).stagingState, 'sent');
  const published = await call('staging_publish', { ...handle, observation: { testSha, generationRefOid,
    evidence_digest: sha256(`production staging ${testSha}`) } });
  assert.equal(published.state, 'waiting_checks', JSON.stringify(published));
  const acquired = await call('batch_acquire', { batchId: batch.batchId });
  return { call, batchId: batch.batchId, testSha, policyVersion, generationRefOid, handle, acquired,
    runs: ['linux', 'windows'].map((platform, i) => ({ testSha, platform, policyVersion, runId: 910 + i,
      checkName: `fixture-${platform}`, checkRunId: 1910 + i, appId: 15368, actorId: 337003645, attempt: 1, event: 'push',
      ref: 'refs/heads/whimwren-train/staging',
      workflow: platform === 'linux' ? '.github/workflows/whimwren-required-tests.yml' : '.github/workflows/whimwren-required-tests-windows.yml' })) };
}

test('PR-B ①a 生产形状自建配置：托管执行者按派生 staging_actor_id 登记两平台运行，落地准备成功，配置行仍只有四键', async t => {
  const p = await production(t);
  assert.equal((await p.command('role_probe')).status, 'ok');
  const { item } = await productionClaimed(t, p, 1788);
  const staged = await productionStage(p, item);
  const handle = { batchId: staged.batchId, generation: staged.acquired.generation };
  for (const run of staged.runs) {
    const result = await staged.call('required_run_register', { ...handle, run });
    assert.equal(result.status, 'committed', JSON.stringify(result));
  }
  const read = await staged.call('batch_read', { batchId: staged.batchId });
  const landing = await staged.call('landing_prepare', { ...handle, generationRefOid: staged.generationRefOid,
    successorRefOid: sha1('landed'), evidence_digest: sha256('green evidence'), requiredRunsSha256: read.requiredRunsSha256 });
  assert.equal(landing.state, 'reserved', JSON.stringify(landing));
  const config = await p.one(`select policy->'merge_train_v2' cfg from whimwren_private.ci_quota_counters_v1
    where project_id=$1 and row_kind='pool_policy'`, [p.db.project]);
  assert.deepEqual(Object.keys(config.cfg).sort(), ['policy_version', 'source_commit', 'source_manifest_sha256', 'stop_scope'],
    JSON.stringify(config.cfg));
});

test('PR-B ①b 生产形状自建配置：托管执行者按派生 recovery_actor_id／admission_mode 登记重跑', async t => {
  const p = await production(t);
  assert.equal((await p.command('role_probe')).status, 'ok');
  const { item } = await productionClaimed(t, p, 1789);
  const staged = await productionStage(p, item);
  const handle = { batchId: staged.batchId, generation: staged.acquired.generation };
  const [run] = staged.runs;
  assert.equal((await staged.call('required_run_register', { ...handle, run })).status, 'committed');
  const recovery = await staged.call('required_run_recovery_reserve', { ...handle, runId: run.runId, attempt: 2,
    actorId: 41898282, testSha: staged.testSha });
  assert.equal(recovery.status, 'committed', JSON.stringify(recovery));
  assert.equal(recovery.state, 'reserved', JSON.stringify(recovery));
});

const nativeEntries = async d => (await d.one(d.admin,
  'select whimwren_private.work_claim_merge_queue_current_v1($1,$2) v', [d.user, `merge:${d.repository}:main`])).v.entries;

const deadFirst = entries => ['lapsed', 'out'].includes(entries[0]?.state);

test('S2 T1（甲）：成员成批后把认领的入队/车头时钟拨旧，batch_seal 不被拒', async t => {
  const s = await setup(t), { d } = s;
  const hx = await d.hostedExecutor();
  const item = await subject(d, 1787);
  assert.equal((await hostedVerify(d, item)).train_queue, 'queued');
  const batch = await d.command(hx, 'batch_reserve', { baseSha: d.sha('base'), members: membersOf(item) });
  assert.equal(batch.state, 'forming', JSON.stringify(batch));
  await ageSlot(d, item.claim_id);
  assert.ok(deadFirst(await nativeEntries(d)), '前提：原生条目已是死条目（lapsed/out）');
  const testSha = d.sha('sealed chain');
  const sealed = await d.command(hx, 'batch_seal', { batchId: batch.batchId, generation: batch.generation,
    testSha, treeSha: d.sha('tree'), steps: [{ sha: testSha, firstParent: d.sha('base'), secondParent: item.head_sha }],
    checksPolicyVersion: batch.policyVersion });
  assert.equal(sealed.state, 'sealed', 'batch_seal 被拒：' + JSON.stringify(sealed));
});

test('S2 T2（乙）：RESIDENT_BASE_MOVED 作废顶层批后成员留队 position=1，再成批得 forming', async t => {
  const s = await setup(t), { d } = s;
  const hx = await d.hostedExecutor();
  const item = await subject(d, 1787);
  assert.equal((await hostedVerify(d, item)).train_queue, 'queued');
  const batch = await d.command(hx, 'batch_reserve', { baseSha: d.sha('base'), members: membersOf(item) });
  assert.equal(batch.state, 'forming', JSON.stringify(batch));
  await ageSlot(d, item.claim_id);
  const testSha = d.sha('sealed chain');
  const sealed = await d.command(hx, 'batch_seal', { batchId: batch.batchId, generation: batch.generation,
    testSha, treeSha: d.sha('tree'), steps: [{ sha: testSha, firstParent: d.sha('base'), secondParent: item.head_sha }],
    checksPolicyVersion: batch.policyVersion });
  assert.equal(sealed.state, 'sealed', 'T1 的封批这一步过不去：' + JSON.stringify(sealed));
  const cleaned = await d.command(hx, 'batch_cleanup', { batchId: batch.batchId, generation: batch.generation,
    reason: 'RESIDENT_BASE_MOVED', observedBaseSha: d.sha('main moved') });
  assert.equal(cleaned.state, 'invalidated', JSON.stringify(cleaned));
  const pending = await d.command(hx, 'work_pending');
  assert.deepEqual(pending.queue.map(entry => [entry.pr, entry.position]), [[1787, 1]],
    '批作废后成员没回队或名次不对：' + JSON.stringify(pending.queue));
  const again = await d.command(hx, 'batch_reserve', { baseSha: d.sha('main moved'), members: membersOf(item) });
  assert.equal(again.state, 'forming', '再成批不成：' + JSON.stringify(again));
});

test('S2 T3（丙）：死条目占号时队列只剩第二个且 position=1，batch_reserve 以它成批', async t => {
  const s = await setup(t), { d } = s;
  const hx = await d.hostedExecutor();
  // 各自独立认领（夹具主认领是共享的：两个成员共用一条认领只会有一个原生条目）。
  const first = await claimed(d, 1787), second = await claimed(d, 1788);
  await ageSlot(d, first.claim_id);
  await d.admin.query(`update whimwren_private.work_claim_head_authorizations_v1 set revoked_at=clock_timestamp()
    where claim_id=$1 and head_sha=$2`, [first.claim_id, first.head_sha]);
  const entries = await nativeEntries(d);
  assert.ok(entries.length === 2 && deadFirst(entries),
    '前提：第一个的原生条目是死条目且仍占号：' + JSON.stringify(entries));
  const pending = await d.command(hx, 'work_pending');
  assert.deepEqual(pending.queue.map(entry => [entry.pr, entry.position]), [[1788, 1]],
    '死条目占号，第二个不是第 1 名：' + JSON.stringify(pending.queue));
  const batch = await d.command(hx, 'batch_reserve', { baseSha: d.sha('base'), members: membersOf(second) });
  assert.equal(batch.state, 'forming', JSON.stringify(batch));
});

test('S2 T14（丙）：第一个的原生条目为 out（不动它的待办行与认领），两成员照常成批', async t => {
  const s = await setup(t), { d } = s;
  const hx = await d.hostedExecutor();
  // 各自独立认领（夹具主认领是共享的：两个成员共用一条认领只会有一个原生条目）。
  const first = await claimed(d, 1787), second = await claimed(d, 1788);
  // 直接写原生队列的离队记录把它记成 out：v1 认 left 标记行、v2 认 departed 行，两处都写（不动待办行与认领）。
  await d.admin.query(`insert into whimwren_private.work_claim_merge_queue_v1
      (user_id,merge_ref,head_left_at,left_queued_at,left_claim_id)
    select user_id,'merge:'||$2||':main',merge_queued_at,merge_queued_at,$1
      from whimwren_private.work_claims_v1 where claim_id=$1`, [first.claim_id, d.repository]);
  await d.admin.query(`insert into whimwren_private.work_claim_merge_departed_v1
      (user_id,merge_ref,claim_id,queued_at,left_at)
    select user_id,lower('merge:'||$2||':main'),claim_id,merge_queued_at,clock_timestamp()
      from whimwren_private.work_claims_v1 where claim_id=$1`, [first.claim_id, d.repository]);
  const entries = await nativeEntries(d);
  assert.equal(entries[0]?.claim_id, first.claim_id, '前提：原生条目形状不对：' + JSON.stringify(entries));
  assert.equal(entries[0]?.state, 'out', '前提：第一个的原生条目是 out：' + JSON.stringify(entries));
  assert.ok(entries[1]?.claim_id === second.claim_id && ['head', 'waiting'].includes(entries[1]?.state),
    '前提：第二个的原生条目在后面：' + JSON.stringify(entries));
  const batch = await d.command(hx, 'batch_reserve', { baseSha: d.sha('base'), members: membersOf(first, second) });
  assert.deepEqual([batch.state, batch.members?.map(member => member.pr)], ['forming', [1787, 1788]],
    JSON.stringify(batch));
});

// S3/S4 用例（PLAN-train-queue-chain-20261202 第 4 节 T4、T8、T5；第 5 节 S3、S4）。
const queuedAtOf = (d, item) => d.one(d.admin, `select queued_at from whimwren_private.ci_train_work_v2
  where claim_id=$1 and pr=$2 and action='merge_queue_join'`, [item.claim_id, item.pr]);

test('S3 T4（丁）：入队后拨旧车头位时钟，同 head 再准入仍答 queued、队列含该成员、queued_at 不变', async t => {
  const s = await setup(t), { d } = s;
  const hx = await d.hostedExecutor();
  const item = await subject(d, 1787);
  assert.equal((await hostedVerify(d, item)).train_queue, 'queued');
  const before = (await queuedAtOf(d, item)).queued_at;
  assert.ok(before, '入队时没写 queued_at');
  await ageSlot(d, item.claim_id);
  const again = await hostedVerify(d, item);
  assert.equal(again.train_queue, 'queued', JSON.stringify(again));
  const pending = await d.command(hx, 'work_pending');
  assert.deepEqual(pending.queue.map(entry => [entry.pr, entry.position]), [[1787, 1]], JSON.stringify(pending.queue));
  assert.equal(String((await queuedAtOf(d, item)).queued_at), String(before), '再准入改了 queued_at（插队或掉队）');
});

test('S3 T8（戊）：执行者行不在时准入答 not_queued 且带非空 reason', async t => {
  const s = await setup(t), { d } = s;
  await d.hostedExecutor();
  const item = await subject(d, 1787);
  await d.admin.query('delete from whimwren_private.ci_train_executor_v1');
  const admitted = await hostedVerify(d, item);
  assert.equal(admitted.train_queue, 'not_queued', JSON.stringify(admitted));
  assert.ok(typeof admitted.reason === 'string' && admitted.reason.length > 0, '缺 reason：' + JSON.stringify(admitted));
});

test('S4 T5（壬）：FRONT_NEEDS_MAIN_MERGE 退回成员，批作废、该成员待办行 released、队列不含它', async t => {
  const s = await setup(t), { d } = s;
  const hx = await d.hostedExecutor();
  const item = await subject(d, 1787);
  assert.equal((await hostedVerify(d, item)).train_queue, 'queued');
  const batch = await d.command(hx, 'batch_reserve', { baseSha: d.sha('base'), members: membersOf(item) });
  assert.equal(batch.state, 'forming', JSON.stringify(batch));
  await ageSlot(d, item.claim_id);
  const cleaned = await d.command(hx, 'batch_cleanup', { batchId: batch.batchId, generation: batch.generation,
    reason: 'FRONT_NEEDS_MAIN_MERGE', observedBaseSha: d.sha('base'), blockedMember: membersOf(item)[0] });
  assert.equal(cleaned.state, 'invalidated', JSON.stringify(cleaned));
  assert.deepEqual((await s.joins()).map(entry => [entry.pr, entry.state]), [[1787, 'released']]);
  const pending = await d.command(hx, 'work_pending');
  assert.deepEqual(pending.queue, [], JSON.stringify(pending.queue));
});

// 同一 head 退队后再入队（PLAN-train-requeue-check1-20261203 第 3 节）：复用旧行、换代、期限随入队时刻重置。
// 修前 on conflict 只写 expires_at 不写 deadline_at，旧行期限还是首次入队时刻，撞 ci_train_work_v2_check1，答 not_queued。
const joinRowOf = (d, item) => d.one(d.admin, `select generation::int,state,claim_fence::int,
    expires_at=deadline_at and expires_at=queued_at as same_instant,extract(epoch from queued_at)::float8 as queued_epoch
  from whimwren_private.ci_train_work_v2 where claim_id=$1 and pr=$2 and action='merge_queue_join'`, [item.claim_id, item.pr]);

test('重入队 ①：FRONT_NEEDS_MAIN_MERGE 退回后同 head 再准入答 queued，待办行换代、三时刻重置，回到队列并能成批', async t => {
  const s = await setup(t), { d } = s;
  const hx = await d.hostedExecutor();
  const item = await subject(d, 1787);
  assert.equal((await hostedVerify(d, item)).train_queue, 'queued');
  const first = await joinRowOf(d, item);
  assert.deepEqual([first.generation, first.state, first.same_instant], [1, 'completed', true], JSON.stringify(first));
  const batch = await d.command(hx, 'batch_reserve', { baseSha: d.sha('base'), members: membersOf(item) });
  assert.equal(batch.state, 'forming', JSON.stringify(batch));
  const cleaned = await d.command(hx, 'batch_cleanup', { batchId: batch.batchId, generation: batch.generation,
    reason: 'FRONT_NEEDS_MAIN_MERGE', observedBaseSha: d.sha('base'), blockedMember: membersOf(item)[0] });
  assert.equal(cleaned.state, 'invalidated', JSON.stringify(cleaned));
  assert.deepEqual((await s.joins()).map(entry => [entry.pr, entry.state]), [[1787, 'released']]);
  assert.deepEqual((await d.command(hx, 'work_pending')).queue, [], '前提：退回后队列不含它');
  const again = await hostedVerify(d, item);
  assert.deepEqual([again.verdict, again.train_queue], ['ADMITTED', 'queued'], '退回后同 head 再准入没入队：' + JSON.stringify(again));
  const second = await joinRowOf(d, item);
  assert.deepEqual([second.generation, second.state, second.same_instant], [2, 'completed', true], JSON.stringify(second));
  assert.ok(second.queued_epoch > first.queued_epoch, '重入队没排到队尾：' + JSON.stringify([first, second]));
  assert.equal((await s.joins()).length, 1, '重入队多写了一行');
  const pending = await d.command(hx, 'work_pending');
  assert.deepEqual(pending.queue.map(entry => [entry.pr, entry.position]), [[1787, 1]], JSON.stringify(pending.queue));
  // 批键由（基线、成员、源码摘要、策略版本）定：同基线同成员的批已作废，再组必答 ci_head_lease_completed；main 前进后才是新批。
  const rebatch = await d.command(hx, 'batch_reserve', { baseSha: d.sha('main moved'), members: membersOf(item) });
  assert.equal(rebatch.state, 'forming', '重入队后组不了批：' + JSON.stringify(rebatch));
});

test('重入队 ②：待办行仍 completed 但记的认领 fence 是旧值，同 head 再准入答 queued，fence 回现值、换代', async t => {
  const s = await setup(t), { d } = s;
  await d.hostedExecutor();
  const item = await subject(d, 1787);
  assert.equal((await hostedVerify(d, item)).train_queue, 'queued');
  const first = await joinRowOf(d, item);
  await d.admin.query(`update whimwren_private.ci_train_work_v2 set claim_fence=claim_fence-1
    where claim_id=$1 and pr=$2 and action='merge_queue_join'`, [item.claim_id, item.pr]);
  const again = await hostedVerify(d, item);
  assert.deepEqual([again.verdict, again.train_queue], ['ADMITTED', 'queued'], 'fence 变了的同 head 再准入没入队：' + JSON.stringify(again));
  const second = await joinRowOf(d, item);
  assert.deepEqual([second.generation, second.state, second.claim_fence, second.same_instant],
    [first.generation + 1, 'completed', first.claim_fence, true], JSON.stringify(second));
});

// S5 用例（PLAN-train-queue-chain-20261202 第 4 节 T6、T17；第 5 节 S5）：落地后收尾不许拒。
// landReadyBatch 内部发 claim_adopt；这里用只覆盖 command 的派生夹具，在第一次 claim_adopt 前动手脚并记下答复。
async function landWithAdoptHook(d, hx, item, tamper) {
  const staged = await d.stage(hx, item);
  assert.equal(staged.state, 'waiting_checks', JSON.stringify(staged));
  const acquired = await d.command(hx, 'batch_acquire', { batchId: staged.batchId });
  const adopts = [];
  let tampered = false;
  const hooked = Object.create(d);
  hooked.command = async (node, action, payload) => {
    if (action === 'claim_adopt' && !tampered) { tampered = true; await tamper(); }
    const answer = await d.command(node, action, payload);
    if (action === 'claim_adopt') adopts.push(answer);
    return answer;
  };
  await landReadyBatch(hooked, hx, acquired, staged);
  return adopts;
}

test('S5 T6（辛）：落地后认领已被别的路径结清（RELEASED、证据 sha 不同），claim_adopt 答 committed、claim_gone、completed', async t => {
  const s = await setup(t), { d } = s;
  const hx = await d.hostedExecutor();
  const item = await claimed(d, 1787);
  const adopts = await landWithAdoptHook(d, hx, item, () => d.admin.query(`update whimwren_private.work_claims_v1
    set status='RELEASED',released_outcome='completed',released_evidence_ref=$2 where claim_id=$1`,
    [item.claim_id, `${d.repository}#1787@${d.sha('other merge')}`]));
  assert.deepEqual([adopts[0].status, adopts[0].state, adopts[0].completed], ['committed', 'claim_gone', true], JSON.stringify(adopts[0]));
  assert.equal((await d.command(hx, 'work_pending')).active_batch, false);
});

test('S5 T17（辛 :577）：认领仍 ACTIVE 但原生收尾答不 ok，claim_adopt 答 committed、claim_gone、completed', async t => {
  const s = await setup(t), { d } = s;
  const hx = await d.hostedExecutor();
  const item = await claimed(d, 1787);
  // 夹具里造不出第二条当前认领而不触发 claim_changed 分支，直接让本库的原生收尾函数答设计里的拒绝。
  const adopts = await landWithAdoptHook(d, hx, item, () => d.admin.query(`create or replace function public.whimwren_work_claim_adopt_v1(p_token_hash text,p_input jsonb)
    returns jsonb language sql as $$ select jsonb_build_object('status','rejected','error_code','pr_task_current_claim_ambiguous') $$`));
  assert.deepEqual([adopts[0].status, adopts[0].state, adopts[0].completed], ['committed', 'claim_gone', true], JSON.stringify(adopts[0]));
  assert.equal((await d.command(hx, 'work_pending')).active_batch, false);
});
