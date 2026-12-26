// 共用夹具：从 train-executor-db.test.mjs 拆分时挪出（任务 09841669 PR-E）。不是测试文件，不注册任何用例。
import assert from 'node:assert/strict';
import { drill } from './merge-train-rollout-db.test.mjs';
import { schedulingFixture, digest as sha256, sha as sha1, uuid as newId } from './ci-scheduling-stage1-fixture.mjs';
import { workerGatewayRpc } from './worker-gateway-caller-fixture.mjs';

export const leaseOf = ({ work_key, generation, lease_version }) => ({ work_key, generation, lease_version });

export const membersOf = (...items) => items.map(item => ({ pr: item.pr, headSha: item.head_sha, claimId: item.claim_id,
  fence: item.claim_fence, epoch: item.execution_epoch }));

// 托管准入的服务端判定，照托管门的真实次序：先把 PR 认到任务上，再问“这个提交能不能进 main”。
export async function hostedVerify(d, item) {
  const hosted = { tokenHash: d.db.token };
  const pr = { pr_ref: `${d.repository}#${item.pr}`, head_sha: item.head_sha, base_sha: d.sha('base'), target_branch: 'main' };
  await d.legacy(hosted, { action: 'resolve_pr_claim', ...pr, read_only: false });
  return d.legacy(hosted, { claim_id: item.claim_id, ...pr });
}

// 夹具主认领上授权一个 PR 头（只组批不落地时够用：落地会把认领结清）。
export async function subject(d, pr) {
  const value = d.head(pr);
  await d.authorize(value);
  return value;
}

// claimed() 认领时拿到的 lease_key（不放进 item，item 会被原样展开进托管命令）。
export const leaseKeys = new Map();

export async function claimed(d, pr) {
  const { gateway, token, committed } = d.db;
  const task = committed(await workerGatewayRpc(gateway, 'whimwren_record_mutate', token, { operation: 'create', record_type: 'task',
    record_schema_version: 1, lifecycle_status: 'active', scope: d.scope, idempotency_key: d.uuid(), authority: 'observed',
    confidence_reason: 'synthetic train executor fixture', source_refs: [], source_unavailable_reason: 'fixture',
    mutation: { title: `Train executor fixture ${pr}`, content: 'Synthetic database fixture only.',
      type_fields: { execution_bucket: 'next' }, relations: {} } })).target_refs[0].id;
  const result = committed(await workerGatewayRpc(gateway, 'whimwren_work_claim_v1', token, { scope: d.scope, idempotency_key: d.uuid(),
    task_id: task, write_set: [`work/train-executor-fixture/${pr}/**`], holder_session_ref: `train-executor-fixture-${pr}` }));
  const { execution_epoch: epoch } = await d.one(d.admin, 'select execution_epoch from whimwren_private.work_claims_v1 where claim_id=$1',
    [result.claim.claim_id]);
  const item = { pr, head_sha: d.sha(`s7-head-${pr}`), claim_id: result.claim.claim_id, claim_fence: Number(result.claim.fence),
    execution_epoch: Number(epoch) };
  leaseKeys.set(item.claim_id, result.lease_key);
  committed(await workerGatewayRpc(gateway, 'whimwren_work_renew_v1', token, { scope: d.scope, action: 'authorize_head',
    claim_id: item.claim_id, fence: item.claim_fence, lease_version: result.claim.lease_version,
    ...(result.lease_key ? { lease_key: result.lease_key } : {}), repository: d.repository, head_sha: item.head_sha,
    target_branch: 'main', pr_number: pr, idempotency_key: d.uuid() }));
  const admitted = await hostedVerify(d, item);
  assert.deepEqual([admitted.verdict, admitted.train_queue], ['ADMITTED', 'queued'], JSON.stringify(admitted));
  return item;
}

export async function setup(t, { nodes = 1, landingRef = true, activateExecution = true } = {}) {
  const d = await drill(t, { activateExecution });
  const fleet = [];
  for (let i = 0; i < nodes; i++) fleet.push(await d.addNode(`executor-node-${i}`));
  await d.enableV2({ landingRef });
  await d.hostedConnection();
  const joins = async () => (await d.admin.query(`select pr::int,head_sha,state from whimwren_private.ci_train_work_v2
    where project_id=$1 and action='merge_queue_join' order by pr`, [d.project])).rows;
  // 节点准入领了没发成：判定已出，租约到期，没有结清的检查。
  async function abandon(node, item) {
    const acquired = await d.command(node, 'head_acquire', item);
    assert.equal(acquired.status, 'leased', JSON.stringify(acquired));
    const admitted = await d.command(node, 'verify_head', { ...leaseOf(acquired), base_sha: d.sha('base'), changed_paths: d.paths });
    assert.equal(admitted.verdict, 'ADMITTED', JSON.stringify(admitted));
    await d.admin.query(`update whimwren_private.ci_train_work_v2 set expires_at=clock_timestamp()-interval '1 millisecond'
      where work_key=$1`, [acquired.work_key]);
  }
  return { d, nodes: fleet, joins, abandon };
}

// 托管执行者首次到达自建配置（PLAN-train-not-configured-20261201 第 2.1、2.4 节，迁移 20261201130000）。
// 夹具照 2026-12-01 生产现场的形状：池表整表空（没有池策略、没有仓库登记）、执行者表空、执行开关未启用；
// 托管连接（ci-admission、用途“其他”）的 context_keys 是 ['global','project:<P>']；账号的 PR 绑定里有该仓库；有一份现行封版。
// 修前：服务端对执行者一律答 ci_train_v2_not_configured（全库没有入口能写出它要的配置）。
export const LIVE_REPOSITORY = 'tdoljyj/cross-memory-system', LIVE_REPOSITORY_ID = 1334673495;

export async function production(t, { projects = 1, bound = true, sealed = true } = {}) {
  const db = await schedulingFixture();
  t.after(db.close);
  const { admin, user, binding } = db;
  const one = async (sql, args = []) => (await admin.query(sql, args)).rows[0];
  const keys = count => admin.query('update public.whimwren_agent_bindings set context_keys=$2 where id=$1',
    [binding, ['global', ...[db.project, db.project2].slice(0, count).map(id => `project:${id}`)]]);
  const purpose = value => admin.query(`update whimwren_private.binding_roles_v1 set purpose=$2
    where binding_id=$1 and role='ci-admission' and revoked_at is null`, [binding, value]);
  const bind = () => admin.query(`insert into whimwren_private.work_claim_pr_task_bindings_v1(user_id,repo_id,pr_number,task_id,status)
    values($1,$2,1,$3,'active')`, [user, LIVE_REPOSITORY, db.task]);
  const unbind = () => admin.query('delete from whimwren_private.work_claim_pr_task_bindings_v1 where user_id=$1', [user]);
  const source = { manifest: sha256('sealed train source'), commit: sha1('sealed train commit') };
  // 现行封版：已接受、已封存、带源码摘要与提交的一包，仓库是发布登记的那一个。接受与封存各有自己的门和测试，
  // 这里只要结果行：外键指向的批准与回执不造，写入时关掉外键触发器。
  async function seal() {
    const grant = newId();
    await admin.query('set session_replication_role=replica');
    try {
      await admin.query(`insert into whimwren_private.owner_grants_v1(id,user_id,grantee_binding_id,action,resources,expires_at,
          auto_approve_id,receipt_id,granted_session_id)
        values($1,$2,$3,'fixture.seal',array['fixture'],clock_timestamp()+interval '1 day',$4,$5,'fixture')`,
      [grant, user, binding, newId(), newId()]);
      await admin.query(`insert into whimwren_private.fleet_accepted_v1(user_id,repository,version,archive_sha256,request_sha256,grant_id,
          receipt_id,binding_id,accepted_at,sealed_at,acceptance_sha256,source_sha256,source_commit)
        values($1,$2,'g000026',$3,$4,$5,$6,$7,clock_timestamp(),clock_timestamp(),$8,$9,$10)`,
      [user, LIVE_REPOSITORY, sha256('archive'), sha256('request'), grant, newId(), binding, sha256('acceptance'), source.manifest, source.commit]);
      await admin.query(`insert into whimwren_private.release_identity_v1(user_id,repository,anchor_binding_id,receipt_id)
        values($1,$2,$3,$4)`, [user, LIVE_REPOSITORY, binding, newId()]);
    } finally { await admin.query('set session_replication_role=origin'); }
    assert.deepEqual((await admin.query('select classification,source,source_commit from whimwren_private.fleet_seals_v1($1)', [user])).rows,
      [{ classification: 'current', source: source.manifest, source_commit: source.commit }]);
  }
  await keys(projects);
  await purpose('other');
  if (bound) await bind();
  if (sealed) await seal();
  const anon = await db.connect('anon');
  // 与托管入口（scripts/ci/whimwren-train-hosted.mjs）发的同形：外层不带 scope；探测之后的命令由受保护端口钉上 scope。
  const command = async (action, { repository = LIVE_REPOSITORY, repositoryId = LIVE_REPOSITORY_ID, fields = {} } = {}) =>
    (await anon.query('select public.whimwren_work_verify_v1($1,$2) value', [db.token, { action: 'hosted_train_command',
      repository_id: repositoryId, repository, command: { protocol_version: 2, action, repository, repository_id: repositoryId,
        target_branch: 'main', source_manifest_sha256: sha256('hosted train source'), ...fields } }])).rows[0].value;
  const written = async () => one(`select
    (select count(*)::int from whimwren_private.ci_quota_counters_v1) pool,
    (select count(*)::int from whimwren_private.ci_train_executor_v1) executor,
    (select count(*)::int from whimwren_private.ci_nodes_v1) nodes,
    (select count(*)::int from public.whimwren_audit_receipts where operation in ('ci_repository_register','ci_train_executor_registered')) receipts,
    whimwren_private.work_claim_execution_enabled_v1() enabled`);
  assert.deepEqual(await written(), { pool: 0, executor: 0, nodes: 0, receipts: 0, enabled: false }, '夹具不是生产现场的形状');
  return { db, one, keys, purpose, bind, unbind, seal, source, command, written, scope: `project:${db.project}` };
}

// S1/S2 用例（PLAN-train-queue-chain-20261202 第 4 节 T1、T2、T3、T14；第 5 节 S1、S2）：
// 托管列车的队列只看待办行，原生车头位时钟不在托管路上。拨旧认领时钟使原生条目变死条目——
// 时钟定义 20261009080000:60-70：until=greatest(merge_slot_at,p_start)+45 分钟且 p_start≥merge_queued_at，
// 只拨 merge_slot_at 不足以 lapsed，两个都拨（与既有用例的拨旧写法一致）。
export const ageSlot = (d, claim_id) => d.admin.query(`update whimwren_private.work_claims_v1
  set merge_slot_at=clock_timestamp()-interval '3 hours',merge_queued_at=clock_timestamp()-interval '3 hours'
  where claim_id=$1`, [claim_id]);
