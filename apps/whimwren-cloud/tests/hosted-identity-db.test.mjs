// 托管身份登记（PLAN-train-executor-credential-20261205，框架修订 23）：GitHub 托管作业凭 GitHub 签发的身份证明调用，
// 不带 Whimwren 令牌。Worker 验过的声明经网关登录交给 public.whimwren_ci_hosted_rpc_v1；这里测数据库一侧：登记、续期、拒绝。
import test from 'node:test';
import assert from 'node:assert/strict';
import { drill } from './merge-train-rollout-db.test.mjs';
import { setWorkerGatewayCaller } from './worker-gateway-caller-fixture.mjs';
import { TRAIN_PROTOCOL_VERSION } from '../../../work/actions-hosted-migration/independent-ci-v1/src/merge-train-v2-contract.mjs';

test('托管身份：Owner 确认一次登记，带证明的调用顺带续期，过了原到期时刻列车不停', async t => {
  const d = await drill(t);
  await d.addNode('executor-node-0');
  await d.enableV2({ landingRef: true });
  const { admin } = d, { native, committed, gateway } = d.db;
  const one = async (q, args) => (await admin.query(q, args)).rows[0];
  // 锚定连接：真实无头签发（30 天），ci-admission、用途“其他”。夹具主连接仍是“常驻节点”用途，所以它是唯一一条。
  const selected = ['global', d.scope].map(resource_id => ({ resource_kind: 'scope', resource_id, environment: 'canonical', actions: ['read'] }));
  const preview = await native('whimwren_headless_binding_confirmation_issue_v1', { label: 'hosted-identity-anchor', days: 30, selected });
  const anchor = committed(await native('whimwren_headless_binding_issue_v1', {
    confirmation_token: preview.confirmation_token, view_digest: preview.view_digest })).binding_id;
  await admin.query(`insert into whimwren_private.binding_roles_v1(user_id,binding_id,role,granted_at,granted_receipt_id,effective_at,purpose)
    select user_id,$2,role,clock_timestamp(),granted_receipt_id,clock_timestamp(),'other'
    from whimwren_private.binding_roles_v1 where binding_id=$1 and role='ci-admission' and revoked_at is null`, [d.db.binding, anchor]);
  // 作业 12-16 起在 GitHub 环境 whimwren-admission 里跑；旧名 clued-admission 照认，直到清理（20261225005000）。
  const claims = (changes = {}) => ({ repository_id: String(d.repositoryId), repository: d.repository, environment: 'whimwren-admission',
    job_workflow_ref: `${d.repository}/.github/workflows/whimwren-train-hosted.yml@refs/heads/main`, ref: 'refs/heads/main',
    run_id: '1', run_attempt: '1', ...changes });
  const probe = { action: 'hosted_train_command', repository_id: d.repositoryId, repository: d.repository,
    command: { protocol_version: TRAIN_PROTOCOL_VERSION, action: 'role_probe', scope: d.scope, repository: d.repository,
      repository_id: d.repositoryId, target_branch: 'main', source_manifest_sha256: d.digest('hosted train source') } };
  await setWorkerGatewayCaller(gateway);
  const hosted = async (c, rpc = 'whimwren_work_verify_v1', input = probe) => (await gateway.query(
    'select public.whimwren_ci_hosted_rpc_v1($1::jsonb,$2::text,$3::jsonb) v', [JSON.stringify(c), rpc, JSON.stringify(input)])).rows[0].v;
  const version = async () => (await one('select version::int v from whimwren_private.authorizations_v12 where binding_id=$1', [anchor])).v;
  const days = async () => Number((await one(`select extract(epoch from expires_at-clock_timestamp())/86400 d
    from whimwren_private.authorizations_v12 where binding_id=$1`, [anchor])).d);
  const audits = async () => Number((await one(`select count(*) n from whimwren_private.authorization_audit_v12
    where binding_id=$1 and operation='hosted_identity_extend'`, [anchor])).n);
  const remaining = interval => admin.query(
    `update whimwren_private.authorizations_v12 set expires_at=clock_timestamp()+$2::interval where binding_id=$1`, [anchor, interval]);

  await t.test('③ 未登记：答 hosted_identity_unregistered、恰开一条待确认；只有 Worker 网关调得到；Owner 确认后写入登记', async () => {
    const first = await hosted(claims()), again = await hosted(claims());
    assert.deepEqual([first.hosted_identity, first.error_code, first.status, first.missing],
      ['refused', 'HOSTED_IDENTITY_UNREGISTERED', 'hosted_identity_unregistered', []], JSON.stringify(first));
    assert.match(first.confirm_path, /^\/confirm\/[0-9a-f-]{36}$/);
    assert.equal(again.request_id, first.request_id);
    assert.deepEqual((await admin.query(`select id,status,resources from whimwren_private.owner_requests_v1 where action='ci.hosted_identity'`)).rows,
      [{ id: first.request_id, status: 'pending', resources: [`ci-hosted:${d.repositoryId}/whimwren-admission/${anchor}`] }]);
    // 旧环境名的声明开的是同一条请求：资源名只看连接，新登记一律用新名（20261225005000）。
    assert.equal((await hosted(claims({ environment: 'clued-admission' }))).request_id, first.request_id);
    const acl = (await admin.query(`select r,has_function_privilege(r,'public.whimwren_ci_hosted_rpc_v1(jsonb,text,jsonb)','EXECUTE') ok
      from unnest(array['anon','authenticated','service_role','clued_worker_gateway']) r`)).rows.map(x => [x.r, x.ok]);
    assert.deepEqual(acl, [['anon', false], ['authenticated', false], ['service_role', false], ['clued_worker_gateway', true]]);
    const p = await native('whimwren_owner_grant_confirmation_issue_v1', { request_id: first.request_id, choice: 'once' });
    committed(await native('whimwren_owner_grant_v1', { confirmation_token: p.confirmation_token, view_digest: p.view_digest }));
    assert.deepEqual(await one('select anchor_binding_id,environment from whimwren_private.ci_hosted_identity_v1 where repository_id=$1',
      [d.repositoryId]), { anchor_binding_id: anchor, environment: 'whimwren-admission' });
    // 登记表的环境检查新旧两个名字都认，别的名字不认（20261225005000）。
    const check = await one(`select pg_get_constraintdef(oid) d from pg_constraint
      where conname='ci_hosted_identity_v1_environment_check' and conrelid='whimwren_private.ci_hosted_identity_v1'::regclass`);
    assert.match(check.d, /'clued-admission'::text, 'whimwren-admission'::text/);
    // Owner 确认页上的说明写新环境名（20261225005000）。
    const notice = await one(`select title,if_approved from whimwren_private.owner_grant_actions where action='ci.hosted_identity'`);
    assert.ok(notice.title.includes('本仓库 whimwren-admission 环境') && notice.if_approved.startsWith('本仓库 whimwren-admission 环境'), JSON.stringify(notice));
    assert.ok(!notice.title.includes('clued-admission') && !notice.if_approved.includes('clued-admission'), JSON.stringify(notice));
  });

  await t.test('① 已登记：剩 1 天时一次 role_probe 即续到 29 天以后；过了原到期时刻仍 ok，执行器行的连接与代次不变', async () => {
    await remaining('1 day');
    const before = await version();
    const reply = await hosted(claims());
    assert.deepEqual([reply.hosted_identity, reply.result?.status], ['ok', 'ok'], JSON.stringify(reply));
    assert.ok(await days() > 29);
    assert.equal(await version(), before + 1);
    assert.equal(await audits(), 1);
    const row = () => one('select binding_id,binding_generation::int from whimwren_private.ci_nodes_v1 where node_id=$1', [reply.result.node_id]);
    const executor = await row();
    assert.equal(executor.binding_id, anchor);
    assert.equal((await hosted(claims())).result?.status, 'ok');
    assert.equal(await audits(), 1, '一天内不再延');
    // 旧名 clued_work_verify_v1 同样放行（任务 3759e4ec 补迁移）。
    const oldName = await hosted(claims(), 'whimwren_work_verify_v1');
    assert.deepEqual([oldName.hosted_identity, oldName.result?.status], ['ok', 'ok'], JSON.stringify(oldName));
    // 旧环境名 clued-admission 的声明同样放行（清理前新旧都认，20261225005000）。
    const oldEnvironment = await hosted(claims({ environment: 'clued-admission' }));
    assert.deepEqual([oldEnvironment.hosted_identity, oldEnvironment.result?.status], ['ok', 'ok'], JSON.stringify(oldEnvironment));
    assert.equal(await audits(), 1, '旧环境名不多续');
    // 到期时刻已过、清扫还没来：到期即拒，不续活。
    await remaining('-1 minute');
    const late = await hosted(claims());
    assert.deepEqual([late.hosted_identity, late.error_code], ['refused', 'HOSTED_IDENTITY_UNREGISTERED'], JSON.stringify(late));
    assert.equal(await audits(), 1, '过期的不续');
    // 还差一分钟到期：照通并续上，随后的清扫不吊销它。
    await remaining('1 minute');
    const last = await hosted(claims());
    assert.deepEqual([last.hosted_identity, last.result?.status], ['ok', 'ok'], JSON.stringify(last));
    assert.ok(await days() > 29);
    assert.equal(Number((await one('select whimwren_private.binding_expiry_sweep_v1() n')).n), 0);
    assert.equal((await one('select revoked_at from public.whimwren_agent_bindings where id=$1', [anchor])).revoked_at, null);
    assert.deepEqual(await row(), executor);
  });

  await t.test('② 声明不符：原因一次列全、不执行、不续期', async () => {
    await remaining('1 day');
    const wrong = await hosted(claims({ environment: undefined,
      job_workflow_ref: `${d.repository}/.github/workflows/whimwren-train-hosted.yml@refs/heads/feature` }));
    assert.deepEqual([wrong.hosted_identity, wrong.error_code, wrong.reasons],
      ['refused', 'HOSTED_IDENTITY_CLAIMS', ['environment_mismatch', 'job_workflow_ref_not_main']], JSON.stringify(wrong));
    // 只认 clued-admission 和 whimwren-admission 两个名字：别的环境、大小写不同都不放行。
    for (const environment of ['whimwren-release', 'WHIMWREN-ADMISSION', '']) {
      const env = await hosted(claims({ environment }));
      assert.deepEqual([env.hosted_identity, env.error_code, env.reasons],
        ['refused', 'HOSTED_IDENTITY_CLAIMS', ['environment_mismatch']], `${environment}: ${JSON.stringify(env)}`);
    }
    const other = await hosted(claims({ repository_id: '99999' }));
    assert.deepEqual([other.hosted_identity, other.error_code, other.missing],
      ['refused', 'HOSTED_IDENTITY_UNREGISTERED', ['repository_not_registered']], JSON.stringify(other));
    assert.equal((await hosted(claims(), 'whimwren_record_mutate')).error_code, 'HOSTED_IDENTITY_RPC');
    assert.ok(await days() < 2, '被拒的调用不续期');
    assert.equal(await audits(), 2);
  });

  await t.test('④ 剩 20 天（生产现状）：下一次调用即续到 30 天；一天内不再延，满一天再延', async () => {
    await remaining('20 days');
    const n = await audits(), v = await version();
    const first = await hosted(claims());
    assert.deepEqual([first.hosted_identity, first.result?.status], ['ok', 'ok'], JSON.stringify(first));
    assert.ok(first.extended_to, '剩 20 天这次就该续');
    assert.ok(await days() > 29.9);
    assert.deepEqual([await audits(), await version()], [n + 1, v + 1]);
    assert.equal((await hosted(claims())).extended_to, null, '刚续过不再写');
    await remaining('29 days 1 hour');
    assert.equal((await hosted(claims())).extended_to, null, '距上次顺延不满一天不写');
    await remaining('28 days 23 hours');
    assert.ok((await hosted(claims())).extended_to, '满一天就续');
    assert.ok(await days() > 29.9);
    assert.deepEqual([await audits(), await version()], [n + 2, v + 2]);
  });

  await t.test('⑤ 续期时来源与授予跟着连接延长：过了原来源期限，带证明的调用仍 ok（任务 2b74075a）', async () => {
    const ends = async () => one(`select a.expires_at conn,
      array(select s.expires_at from whimwren_private.authorization_sources_v2 s where s.binding_id=a.binding_id and s.revoked_at is null order by s.id) src,
      array(select g.expires_at from whimwren_private.development_grants_v14 g where g.binding_id=a.binding_id and g.revoked_at is null order by g.id) grants
      from whimwren_private.authorizations_v12 a where a.binding_id=$1`, [anchor]);
    // 同寿的现状：连接、来源、授予都在 2 分钟后到期；剩余不足 29 天，下一次调用即续。
    for (const table of ['authorizations_v12', 'authorization_sources_v2', 'development_grants_v14'])
      await admin.query(`update whimwren_private.${table} set expires_at=clock_timestamp()+interval '2 minutes' where binding_id=$1`, [anchor]);
    const n = await audits();
    const reply = await hosted(claims());
    assert.deepEqual([reply.hosted_identity, reply.result?.status], ['ok', 'ok'], JSON.stringify(reply));
    assert.ok(reply.extended_to, '剩 2 分钟这次就该续');
    assert.equal(await audits(), n + 1);
    const e = await ends();
    assert.ok(e.src.length > 0);
    for (const at of [...e.src, ...e.grants]) assert.equal(at.getTime(), e.conn.getTime(), '来源与授予跟着连接到期');
    // 拨时钟：这条连接上的期限一起前移 3 分钟，等于过了原来源期限。
    for (const table of ['authorizations_v12', 'authorization_sources_v2', 'development_grants_v14'])
      await admin.query(`update whimwren_private.${table} set expires_at=expires_at-interval '3 minutes' where binding_id=$1`, [anchor]);
    const late = await hosted(claims());
    assert.deepEqual([late.hosted_identity, late.result?.status], ['ok', 'ok'], JSON.stringify(late));
  });
});
