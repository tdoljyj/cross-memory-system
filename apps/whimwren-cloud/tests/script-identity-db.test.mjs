// 脚本身份登记（任务 7a226a65，PLAN-7a226a65-auto-credential-20261211 §4 块 A，迁移 20261212000000）：
// 脚本的 P-256 公钥登记在锚定连接名下（调用登记工具的那条连接）。开关打开时同一调用里自动批准并落账；
// 关闭时开一条待批请求，Owner 在确认页批准后由 whimwren_owner_grant_v1 落账。经门调用时库按登记行认出锚定连接，
// 只放行认领五件套，不合之处一次列全。这里测数据库一侧（§5 S1–S10）。
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { schedulingFixture, uuid } from './ci-scheduling-stage1-fixture.mjs';
import { setWorkerGatewayCaller, workerGatewayRpc } from './worker-gateway-caller-fixture.mjs';

// raw-binding-grants: every Binding inserted here is inserted after schedulingFixture(), which calls
// allowRawTestBindings; its trigger grants each later insert.

const keyPair = () => {
  const k = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ format: 'jwk' });
  return { kty: k.kty, crv: k.crv, x: k.x, y: k.y };
};
const thumbprint = (jwk) => crypto.createHash('sha256')
  .update(`{"crv":"P-256","kty":"EC","x":"${jwk.x}","y":"${jwk.y}"}`, 'utf8').digest('hex');

test('脚本身份：登记、自动或页面批准落账、经门调用认领五件套、换钥与吊销', async (t) => {
  const f = await schedulingFixture({});
  try {
    const { admin, gateway, native, committed, user, project, project2, binding, token } = f;
    const scope = 'project:' + project;
    const one = async (q, args) => (await admin.query(q, args)).rows[0];
    const count = async (q, args) => Number((await one(q, args)).n);
    const register = async (input, proof = token) => {
      await setWorkerGatewayCaller(gateway);
      return (await gateway.query('select public.whimwren_script_identity_register_v1($1::text,$2::jsonb) v',
        [proof, JSON.stringify(input)])).rows[0].v;
    };
    const trust = async (anchor, print) => {
      await setWorkerGatewayCaller(gateway);
      return (await gateway.query('select public.whimwren_script_identity_trust_v1($1::uuid,$2::text) v', [anchor, print])).rows[0].v;
    };
    const door = async (print, rpc, input, anchor = binding) => {
      await setWorkerGatewayCaller(gateway);
      return (await gateway.query('select public.whimwren_script_identity_rpc_v1($1::uuid,$2::text,$3::text,$4::jsonb) v',
        [anchor, print, rpc, JSON.stringify(input)])).rows[0].v;
    };
    const ok = (reply) => { assert.equal(reply.script_identity, 'ok', JSON.stringify(reply)); return reply.result; };
    const row = () => one('select * from whimwren_private.script_identity_v1 where anchor_binding_id=$1', [binding]);
    const switchState = async () => (await native('whimwren_owner_grants_list_v1', {})).auto_approve;
    const setSwitch = async (enabled) => {
      const state = await switchState();
      if (state.on !== enabled) committed(await native('whimwren_owner_auto_approve_set_v1', { enabled, base_version: state.version }));
      assert.equal((await switchState()).on, enabled);
    };
    const newTask = async (title) => committed(await workerGatewayRpc(gateway, 'whimwren_record_mutate', token, {
      operation: 'create', record_type: 'task', record_schema_version: 1, lifecycle_status: 'active', scope,
      idempotency_key: uuid(), authority: 'observed', confidence_reason: 'script identity database fixture', source_refs: [],
      source_unavailable_reason: 'fixture', mutation: { title, content: 'Synthetic.', type_fields: { execution_bucket: 'next' }, relations: {} } }))
      .target_refs[0].id;
    const key1 = keyPair(), key2 = keyPair(), key3 = keyPair();
    let s1, c2;

    await t.test('S9a 登记表：script.identity 自动可批、门 script-identity；connection.permission 与 ci.hosted_identity 仍永不自动', async () => {
      assert.deepEqual(await one(`select doors,risk,auto_approvable from whimwren_private.owner_grant_actions where action='script.identity'`),
        { doors: ['script-identity'], risk: 'high', auto_approvable: true });
      assert.deepEqual((await admin.query(`select action,auto_approvable from whimwren_private.owner_grant_actions
        where action in ('connection.permission','ci.hosted_identity') order by action`)).rows,
      [{ action: 'ci.hosted_identity', auto_approvable: false }, { action: 'connection.permission', auto_approvable: false }]);
      for (const action of ['connection.permission', 'ci.hosted_identity'])
        await assert.rejects(() => admin.query(`update whimwren_private.owner_grant_actions set auto_approvable=true where action=$1`, [action]),
          /owner_grant_actions_auto_approvable_check/);
      assert.equal(await count(`select count(*) n from whimwren_private.work_claim_resource_kinds where kind='script-key'`), 1);
    });

    await t.test('S3 JWK 带 d、曲线不对、x 长度不对、RSA：一律拒，不留任何行', async () => {
      const priv = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' });
      const p384 = crypto.generateKeyPairSync('ec', { namedCurve: 'P-384' }).publicKey.export({ format: 'jwk' });
      const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ format: 'jwk' });
      for (const [jwk, reason] of [[priv, 'jwk_private_key'], [p384, 'jwk_invalid'],
        [{ ...key1, x: key1.x.slice(0, 40) }, 'jwk_invalid'], [rsa, 'jwk_invalid']]) {
        const reply = await register({ public_jwk: jwk, scopes: ['global'] });
        assert.deepEqual([reply.status, reply.error_code], ['rejected', 'SCRIPT_IDENTITY_INPUT'], JSON.stringify(reply));
        assert.ok(reply.reasons.includes(reason), JSON.stringify(reply));
      }
      assert.equal(await count('select count(*) n from whimwren_private.script_identity_v1'), 0);
      assert.equal(await count(`select count(*) n from whimwren_private.owner_requests_v1 where action='script.identity'`), 0);
    });

    await t.test('S4 scopes 不合正则、或锚定连接没有的范围：拒，并一次列全', async () => {
      const bad = await register({ public_jwk: key1, scopes: ['project:abc', 'global'], extra: 1 });
      assert.deepEqual([bad.status, bad.error_code, [...bad.reasons].sort()],
        ['rejected', 'SCRIPT_IDENTITY_INPUT', ['scope_invalid', 'unknown_field']], JSON.stringify(bad));
      assert.equal((await register({ public_jwk: key1, scopes: [] })).status, 'rejected');
      const limitedToken = crypto.randomBytes(32).toString('hex');
      await admin.query(`insert into public.whimwren_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys)
        values($1,'synthetic','script-identity-limited',$2,array['context:read','context:write'],array['global',$3])`,
      [user, limitedToken, scope]);
      const limited = await register({ public_jwk: key1, scopes: ['global', 'project:' + project2] }, limitedToken);
      assert.deepEqual([limited.status, limited.error_code, limited.reasons, limited.refused_scopes],
        ['rejected', 'SCRIPT_IDENTITY_INPUT', ['scope_not_authorized'], ['project:' + project2]], JSON.stringify(limited));
      assert.equal(await count('select count(*) n from whimwren_private.script_identity_v1'), 0);
      assert.equal(await count(`select count(*) n from whimwren_private.owner_requests_v1 where action='script.identity'`), 0);
    });

    await t.test('S1 开关打开：同一调用里自动批准并落账，回执写 owner_auto_approve；同钥同范围再登记即重放', async () => {
      assert.equal((await switchState()).on, true, '开关默认打开');
      s1 = await register({ public_jwk: key1, scopes: [scope, 'global'] });
      assert.deepEqual([s1.status, s1.anchor_binding_id, s1.thumbprint, s1.scopes, s1.used_by],
        ['registered', binding, thumbprint(key1), ['global', scope], 'owner_auto_approve'], JSON.stringify(s1));
      const r = await row();
      assert.deepEqual([r.user_id, r.thumbprint, r.public_jwk, r.scopes, r.grant_id, r.receipt_id],
        [user, thumbprint(key1), key1, ['global', scope], s1.grant_id, s1.receipt_id]);
      const g = await one('select * from whimwren_private.owner_grants_v1 where id=$1', [s1.grant_id]);
      assert.notEqual(g.auto_approve_id, null);
      assert.equal(g.token_id, null);
      assert.deepEqual([g.action, g.resources, g.uses, g.max_uses, g.grantee_binding_id],
        ['script.identity', [`script-key:${binding}/${thumbprint(key1)}`], 1, 1, binding]);
      const used = (await one('select metadata from public.whimwren_audit_receipts where id=$1', [s1.receipt_id])).metadata;
      assert.deepEqual([used.receipt_kind, used.used_by, used.door], ['OWNER_GRANT_USED', 'owner_auto_approve', 'script-identity']);
      const again = await register({ public_jwk: key1, scopes: ['global', scope] });
      assert.deepEqual([again.status, again.replayed, again.grant_id], ['registered', true, s1.grant_id], JSON.stringify(again));
      assert.equal(await count(`select count(*) n from whimwren_private.owner_grants_v1 where action='script.identity'`), 1);
      assert.deepEqual(await trust(binding, thumbprint(key1)), { script_identity: 'ok', public_jwk: key1 });
    });

    await t.test('S5 白名单外的 RPC、未登记的 scope：原因一次列全，什么都不执行', async () => {
      const reply = await door(thumbprint(key1), 'whimwren_record_mutate', { scope: 'project:' + project2 });
      assert.deepEqual([reply.script_identity, reply.error_code, reply.reasons],
        ['refused', 'SCRIPT_IDENTITY_REFUSED', ['rpc_not_listed', 'scope_not_registered']], JSON.stringify(reply));
      const shape = await door(thumbprint(key1), 'whimwren_work_verify_v1', []);
      assert.deepEqual([shape.script_identity, shape.error_code, shape.reasons], ['refused', 'SCRIPT_IDENTITY_REQUEST', ['request_shape']]);
    });

    await t.test('S6 在途认领接得上：直连开的认领经门按幂等键重放、续期、释放；经门新认领的持有者就是锚定连接', async () => {
      const t1 = await newTask('script identity C1'), key = uuid(), writeSet = ['work/script-identity-c1/**'];
      const c1 = committed(await workerGatewayRpc(gateway, 'whimwren_work_claim_v1', token,
        { scope, idempotency_key: key, task_id: t1, write_set: writeSet, holder_session_ref: 'direct' })).claim;
      const replay = committed(ok(await door(thumbprint(key1), 'whimwren_work_claim_v1',
        { scope, idempotency_key: key, task_id: t1, write_set: writeSet, holder_session_ref: 'direct' })));
      assert.deepEqual([replay.replayed, replay.claim.claim_id], [true, c1.claim_id]);
      const renewed = committed(ok(await door(thumbprint(key1), 'whimwren_work_renew_v1',
        { scope, claim_id: c1.claim_id, fence: c1.fence, lease_version: c1.lease_version, progress_ref: 'via-door' })));
      assert.equal(renewed.claim.claim_id, c1.claim_id);
      committed(ok(await door(thumbprint(key1), 'whimwren_work_release_v1',
        { scope, claim_id: c1.claim_id, fence: c1.fence, outcome: 'abandoned' })));
      const t2 = await newTask('script identity C2');
      const opened = await door(thumbprint(key1), 'whimwren_work_claim_v1',
        { scope, idempotency_key: uuid(), task_id: t2, write_set: ['work/script-identity-c2/**'], holder_session_ref: 'script' });
      assert.equal(opened.anchor_binding_id, binding);
      c2 = committed(ok(opened)).claim;
      assert.equal((await one('select holder_binding_id from whimwren_private.work_claims_v1 where claim_id=$1', [c2.claim_id])).holder_binding_id, binding);
    });

    await t.test('S7 换一把新钥匙：旧指纹即被拒，在途认领用新钥照常续期', async () => {
      const s7 = await register({ public_jwk: key2, scopes: ['global', scope] });
      assert.deepEqual([s7.status, s7.thumbprint, s7.used_by], ['registered', thumbprint(key2), 'owner_auto_approve'], JSON.stringify(s7));
      assert.equal(await count('select count(*) n from whimwren_private.script_identity_v1'), 1, '每条锚定连接只一行');
      const old = await trust(binding, thumbprint(key1));
      assert.deepEqual([old.script_identity, old.error_code, old.reasons], ['refused', 'SCRIPT_IDENTITY_NOT_REGISTERED', ['key_not_registered']]);
      const oldRpc = await door(thumbprint(key1), 'whimwren_work_renew_v1', { scope, claim_id: c2.claim_id, fence: c2.fence, lease_version: c2.lease_version });
      assert.deepEqual([oldRpc.script_identity, oldRpc.error_code, oldRpc.reasons], ['refused', 'SCRIPT_IDENTITY_NOT_REGISTERED', ['key_not_registered']]);
      const renewed = committed(ok(await door(thumbprint(key2), 'whimwren_work_renew_v1',
        { scope, claim_id: c2.claim_id, fence: c2.fence, lease_version: c2.lease_version, progress_ref: 'new-key' })));
      c2 = renewed.claim;
    });

    await t.test('S2 开关关闭：只开待批请求、不动登记行；Owner 页面批准后由 whimwren_owner_grant_v1 落账', async () => {
      await setSwitch(false);
      const pending = await register({ public_jwk: key3, scopes: ['global', scope] });
      assert.equal(pending.status, 'pending', JSON.stringify(pending));
      assert.match(pending.confirm_path, /^\/confirm\/[0-9a-f-]{36}$/);
      assert.equal((await register({ public_jwk: key3, scopes: ['global', scope] })).request_id, pending.request_id, '同一把钥匙复用待批请求');
      assert.equal((await row()).thumbprint, thumbprint(key2));
      const p = await native('whimwren_owner_grant_confirmation_issue_v1', { request_id: pending.request_id, choice: 'once' });
      assert.equal(p.status, 'issued', JSON.stringify(p));
      committed(await native('whimwren_owner_grant_v1', { confirmation_token: p.confirmation_token, view_digest: p.view_digest }));
      const r = await row();
      assert.deepEqual([r.thumbprint, r.public_jwk, r.scopes], [thumbprint(key3), key3, ['global', scope]]);
      const g = await one('select * from whimwren_private.owner_grants_v1 where id=$1', [r.grant_id]);
      assert.deepEqual([g.auto_approve_id, g.token_id === null, g.uses, g.request_id], [null, false, 1, pending.request_id]);
      const used = (await one('select metadata from public.whimwren_audit_receipts where id=$1', [r.receipt_id])).metadata;
      assert.deepEqual([used.used_by, used.door], ['owner_approval', 'script-identity']);
      ok(await door(thumbprint(key3), 'whimwren_work_renew_v1',
        { scope, claim_id: c2.claim_id, fence: c2.fence, lease_version: c2.lease_version, progress_ref: 'page-approved-key' }));
      await setSwitch(true);
    });

    await t.test('S9b script.identity 的 grant 违反只一次、24 小时、只给提请求的连接：约束拒', async () => {
      const copy = (column, value) => admin.query(`insert into whimwren_private.owner_grants_v1(user_id,grantee_binding_id,action,resources,
          task_id,max_uses,uses,granted_at,expires_at,request_id,token_id,receipt_id,granted_session_id,auto_approve_id)
        select user_id,${column === 'grantee_binding_id' ? 'null' : 'grantee_binding_id'},action,resources,task_id,
          ${column === 'max_uses' ? value : 'max_uses'},0,granted_at,
          ${column === 'expires_at' ? `granted_at+interval '${value}'` : 'expires_at'},request_id,token_id,receipt_id,
          granted_session_id,auto_approve_id from whimwren_private.owner_grants_v1 where id=$1`, [s1.grant_id]);
      await assert.rejects(() => copy('max_uses', 2), /owner_grants_v1_script_identity_check/);
      await assert.rejects(() => copy('expires_at', '48 hours'), /owner_grants_v1_script_identity_check/);
      await assert.rejects(() => copy('grantee_binding_id'), /owner_grants_v1_script_identity_check/);
    });

    await t.test('S10 trust、rpc、register 只授网关登录', async () => {
      for (const sig of ['public.whimwren_script_identity_trust_v1(uuid,text)', 'public.whimwren_script_identity_rpc_v1(uuid,text,text,jsonb)',
        'public.whimwren_script_identity_register_v1(text,jsonb)']) {
        const acl = (await admin.query(`select r,has_function_privilege(r,$1,'EXECUTE') ok
          from unnest(array['anon','authenticated','service_role','clued_worker_gateway']) r`, [sig])).rows.map(x => [x.r, x.ok]);
        assert.deepEqual(acl, [['anon', false], ['authenticated', false], ['service_role', false], ['clued_worker_gateway', true]], sig);
      }
      for (const sig of ['whimwren_private.script_identity_apply_v1(uuid,uuid)', 'whimwren_private.script_identity_thumbprint_v1(jsonb)'])
        assert.equal(await count(`select count(*) n from unnest(array['anon','authenticated','service_role','clued_worker_gateway']) r
          where has_function_privilege(r,$1,'EXECUTE')`, [sig]), 0, sig);
      // DESK 的连接器走委托 OAuth：whimwren_oauth_call 把同名工具交给同一个登记函数。
      assert.match((await one(`select pg_get_functiondef('public.whimwren_oauth_call(text,jsonb)'::regprocedure) d`)).d,
        /when 'whimwren_script_identity_register','clued_script_identity_register' then return public\.whimwren_script_identity_register_v1\(v_binding\.token_hash,v_input\);/);
    });

    // S11、S12 用一条只登记了 global 的锚定连接；它自身能到达 project:X（审查 REVIEW-7a226a65-AB 问题 1、3）。
    const narrowToken = crypto.randomBytes(32).toString('hex'), key4 = keyPair();
    const narrow = (await one(`insert into public.whimwren_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys)
      values($1,'synthetic','script-identity-narrow',$2,array['context:read','context:write'],array['global',$3]) returning id`,
    [user, narrowToken, scope])).id;

    await t.test('S11 只登记 global 的钥匙经门调 verify 不带 scope：门核的 scope 就是 RPC 动作的 scope，不越到 project:X', async () => {
      const reg = await register({ public_jwk: key4, scopes: ['global'] }, narrowToken);
      assert.deepEqual([reg.status, reg.anchor_binding_id, reg.scopes], ['registered', narrow, ['global']], JSON.stringify(reg));
      const taskX = await newTask('script identity scope X');
      const repo = 'whimwren/script-identity-scope', pr = 4242;
      await admin.query(`insert into whimwren_private.work_claim_pr_task_bindings_v1(user_id,repo_id,pr_number,task_id,status)
        values($1,$2,$3,$4,'active')`, [user, repo, pr, taskX]);
      const input = { action: 'resolve_pr_claim', pr_ref: `${repo}#${pr}`, head_sha: 'a'.repeat(40), base_sha: 'b'.repeat(40),
        target_branch: 'main', read_only: true };
      const reply = await door(thumbprint(key4), 'whimwren_work_verify_v1', input, narrow);
      const result = ok(reply);
      assert.notEqual(result.scope, scope, '门按 global 核过，RPC 不得在 project:X 解析：' + JSON.stringify(result));
      assert.deepEqual([result.scope, result.task_id, result.binding_status, result.reason],
        ['global', null, 'conflict', 'scope_not_served'], JSON.stringify(result));
      // 显式带 project:X：登记里没有，门拒。
      const explicit = await door(thumbprint(key4), 'whimwren_work_verify_v1', { ...input, scope }, narrow);
      assert.deepEqual([explicit.script_identity, explicit.reasons], ['refused', ['scope_not_registered']], JSON.stringify(explicit));
    });

    await t.test('S12 门检中途遇意外错误码（锚定连接行锁超时）：不抛出，原因一次列全并带 sqlstate', async () => {
      await admin.query('begin');
      try {
        await admin.query('select id from public.whimwren_agent_bindings where id=$1 for update', [narrow]);
        await gateway.query(`set lock_timeout='200ms'`);
        const reply = await door(thumbprint(key4), 'whimwren_record_mutate', {}, narrow);
        assert.deepEqual([reply.script_identity, reply.error_code, reply.reasons, reply.sqlstate],
          ['refused', 'SCRIPT_IDENTITY_REFUSED', ['rpc_not_listed', 'anchor_not_authorized'], '55P03'], JSON.stringify(reply));
      } finally {
        await gateway.query('reset lock_timeout');
        await admin.query('rollback');
      }
    });

    await t.test('S13 旧名仍认：旧名认领经门通过、旧名 verify 走 context:read、白名单外新旧名都拒', async () => {
      // ① 旧名 clued_work_claim_v1 经门认领能通过（任务 3759e4ec）
      const t13 = await newTask('script identity old name claim');
      const opened = await door(thumbprint(key3), 'whimwren_work_claim_v1',
        { scope, idempotency_key: uuid(), task_id: t13, write_set: ['work/script-identity-old-name/**'], holder_session_ref: 'script' });
      assert.equal(opened.anchor_binding_id, binding, JSON.stringify(opened));
      const claimed = committed(ok(opened)).claim;
      assert.ok(claimed.claim_id, JSON.stringify(claimed));
      // ② 旧名 clued_work_verify_v1 仍走 context:read：窄钥匙只保留 read 授权仍能过门，verify 照常按 global 核
      await admin.query(`update whimwren_private.raw_binding_grants_v1 set actions=array['read'] where binding_id=$1`, [narrow]);
      const taskX = await newTask('script identity old name scope X');
      const repo = 'clued/script-identity-old-name-scope', pr = 4343;
      await admin.query(`insert into whimwren_private.work_claim_pr_task_bindings_v1(user_id,repo_id,pr_number,task_id,status)
        values($1,$2,$3,$4,'active')`, [user, repo, pr, taskX]);
      const input = { action: 'resolve_pr_claim', pr_ref: `${repo}#${pr}`, head_sha: 'a'.repeat(40), base_sha: 'b'.repeat(40),
        target_branch: 'main', read_only: true };
      const reply = await door(thumbprint(key4), 'whimwren_work_verify_v1', input, narrow);
      const result = ok(reply);
      assert.deepEqual([result.scope, result.task_id, result.binding_status, result.reason],
        ['global', null, 'conflict', 'scope_not_served'], JSON.stringify(result));
      // ③ 白名单外的名字新旧都不认：whimwren_record_mutate 与 clued_record_mutate 都是 rpc_not_listed
      for (const name of ['whimwren_record_mutate', 'clued_record_mutate']) {
        const refused = await door(thumbprint(key3), name, { scope });
        assert.deepEqual([refused.script_identity, refused.error_code, refused.reasons],
          ['refused', 'SCRIPT_IDENTITY_REFUSED', ['rpc_not_listed']], name + ' ' + JSON.stringify(refused));
      }
    });

    await t.test('S8 锚定连接过期或吊销：经门调用一律拒', async () => {
      const renew = { scope, claim_id: c2.claim_id, fence: c2.fence, lease_version: c2.lease_version };
      await admin.query(`update public.whimwren_agent_bindings set expires_at=clock_timestamp()-interval '1 minute' where id=$1`, [binding]);
      const expired = await door(thumbprint(key3), 'whimwren_work_renew_v1', renew);
      assert.deepEqual([expired.script_identity, expired.error_code, expired.reasons],
        ['refused', 'SCRIPT_IDENTITY_REFUSED', ['anchor_not_authorized']], JSON.stringify(expired));
      await admin.query(`update public.whimwren_agent_bindings set expires_at=null,revoked_at=clock_timestamp() where id=$1`, [binding]);
      const revoked = await door(thumbprint(key3), 'whimwren_work_renew_v1', renew);
      assert.deepEqual([revoked.script_identity, revoked.error_code, revoked.reasons],
        ['refused', 'SCRIPT_IDENTITY_REFUSED', ['anchor_revoked']], JSON.stringify(revoked));
    });
  } finally {
    await f.close();
  }
});

// 生产应用形状（任务 860d31b8）：首文件事务先消费发布门，无有效授权时门在同事务向 owner_requests_v1
// 开一条待批 migration.production 请求（20261119130000:151/176 → 20261004200000:111-132，插入在
// 20261004200000:126-130），挂起 owner_notify_wake_v1 延迟约束触发器事件（20261206100000:329-330）；
// 迁移正文的 ALTER TABLE 在有挂起事件时被 PostgreSQL 拒绝。这里用同一会话同一事务复刻：库停在被修复
// 文件之前，先开请求，再应用正文。修前以生产同句报错，修后（正文顶部 set constraints all immediate）通过。
test('20261212000000 在发布门开请求的同一事务里也能应用（生产应用形状）', async () => {
  const f = await schedulingFixture({ through: '20261211130000_owner_node_alert_wake_v1.sql' });
  try {
    const text = fs.readFileSync(new URL('../supabase/migrations/20261212000000_script_identity_v1.sql', import.meta.url), 'utf8');
    const one = async (q, args) => (await f.admin.query(q, args)).rows[0];
    await f.admin.query('begin');
    try {
      // 发布门消费路径的同一动作：开一条待批 migration.production 请求（资源形状 20261119130000:63-65）。
      const req = await one(
        `select (whimwren_private.owner_grant_door_request_v1(b,'migration.production',$2::text[])).id
           from public.whimwren_agent_bindings b where b.id=$1`,
        [f.binding, [`repo:tdoljyj/cross-memory-system/${'0'.repeat(40)}/apps/whimwren-cloud/supabase/migrations/20261212000000_script_identity_v1.sql`]]);
      assert.ok(req.id, '发布门开出了待批请求');
      // 修前：此处抛生产同句 ERROR: cannot ALTER TABLE "owner_requests_v1" because it has pending trigger events
      await f.admin.query(text);
      await f.admin.query('commit');
    } catch (error) {
      await f.admin.query('rollback');
      throw error;
    }
    assert.equal(Number((await one(`select count(*) n from whimwren_private.work_claim_resource_kinds where kind='script-key'`)).n), 1);
    const conNames = (await f.admin.query(`select conname from pg_constraint
      where conname in ('owner_requests_v1_script_identity_check','owner_grants_v1_script_identity_check') order by conname`)).rows.map(x => x.conname);
    assert.deepEqual(conNames, ['owner_grants_v1_script_identity_check', 'owner_requests_v1_script_identity_check']);
  } finally {
    await f.close();
  }
});
