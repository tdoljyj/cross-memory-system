import assert from 'node:assert/strict';
import test from 'node:test';
import sample from './fixtures/ci-connection-self-v1.json' with { type: 'json' };
import { digest, schedulingFixture, sha, uuid } from './ci-scheduling-stage1-fixture.mjs';
import { setWorkerGatewayCaller } from './worker-gateway-caller-fixture.mjs';

const responseKeys = ['binding_id', 'connection_expires_at', 'contract', 'node', 'status'];
const nodeKeys = ['binding_generation', 'identity_fingerprint', 'name', 'node_id', 'rebind_receipt_id', 'state'];

test('CI 连接自查使用完整迁移链和匿名 RPC', { timeout: 900000 }, async t => {
  const f = await schedulingFixture();
  t.after(() => f.close());
  const caller = await f.connect('anon');
  const scope = 'project:' + f.project;
  const ask = async (hash, input = { scope }) => (await caller.query(
    'select public.whimwren_ci_connection_self_v1($1,$2) v', [hash, JSON.stringify(input)])).rows[0].v;
  const issue = async label => {
    const preview = await f.native('whimwren_headless_binding_confirmation_issue_v1', { label, days: 30,
      selected: [{ resource_kind: 'scope', resource_id: scope, environment: 'canonical', actions: ['read'] }] });
    assert.equal(preview.status, 'issued');
    return f.committed(await f.native('whimwren_headless_binding_issue_v1', {
      confirmation_token: preview.confirmation_token, view_digest: preview.view_digest }));
  };
  const register = async binding => f.committed(await f.native('whimwren_ci_node_registration_v1', {
    ...f.registration(), name: sample.node.name, binding_id: binding.binding_id }));

  const old = await issue('旧连接');
  const next = await issue('新连接');
  const unbound = await issue('独立只读连接');
  const first = await issue('首装连接');
  const installed = await register(first);
  const node = await register(old);
  await f.approve(node.node_id);
  const before = (await f.admin.query('select * from whimwren_private.ci_nodes_v1 where node_id=$1', [node.node_id])).rows[0];
  await f.admin.query("update whimwren_private.authorizations_v12 set expires_at=clock_timestamp()-interval '1 second' where binding_id=$1", [old.binding_id]);
  await f.admin.query('select whimwren_private.binding_expiry_sweep_v1()');
  const preview = await f.native('whimwren_ci_node_binding_rebind_confirmation_issue_v1', {
    project_id: f.project, node_id: node.node_id, old_binding_id: old.binding_id, new_binding_id: next.binding_id,
    base_version: Number(before.version), binding_generation: Number(before.binding_generation),
    accepted_ref: 'connection-self-fixture', idempotency_key: uuid() });
  assert.equal(preview.status, 'issued');
  const rebound = f.committed(await f.native('whimwren_ci_node_binding_rebind_apply_v1', {
    confirmation_token: preview.confirmation_token, view_digest: preview.view_digest }));

  await t.test('1 到期清扫及换绑后，新令牌返回原身份、新代次和换绑回执', async () => {
    const result = await ask(digest(next.token));
    assert.deepEqual(Object.keys(result).sort(), responseKeys);
    assert.deepEqual(Object.keys(result.node).sort(), nodeKeys);
    assert.deepEqual(Object.keys(sample).sort(), responseKeys);
    assert.deepEqual(Object.keys(sample.node).sort(), nodeKeys);
    assert.equal(sample.contract, 'whimwren.ci.connection-self/1');
    assert.equal(sample.status, 'ok');
    assert.equal(sample.node.binding_generation, Number(before.binding_generation) + 1);
    assert.equal(sample.node.state, before.state);
    // 样例与节点解析器共用。把样例中的实例值换成本轮真实签发、登记、换绑得到的值，再逐字段比较数据库应答。
    assert.deepEqual(result, { ...sample, binding_id: next.binding_id, connection_expires_at: rebound.connection_expires_at,
      node: { ...sample.node, node_id: node.node_id, identity_fingerprint: before.identity_fingerprint, rebind_receipt_id: rebound.receipt_id } });
  });

  await t.test('2 已清扫的旧令牌返回 42501', async () => {
    await assert.rejects(() => ask(digest(old.token)), { code: '42501', message: /binding_not_authorized|authorization_revoked_or_expired/ });
  });

  await t.test('3 只有 context:read 的普通连接可查自身，未挂节点时 node 为 null', async () => {
    const result = await ask(digest(unbound.token));
    const expiry = (await f.admin.query('select to_jsonb(expires_at) v from whimwren_private.authorizations_v12 where binding_id=$1',
      [unbound.binding_id])).rows[0].v;
    assert.deepEqual(result, { status: 'ok', contract: sample.contract, binding_id: unbound.binding_id, connection_expires_at: expiry, node: null });
    const acl = await f.admin.query(`select rolname,
      has_function_privilege(rolname,'public.whimwren_ci_connection_self_v1(text,jsonb)','EXECUTE') actual,
      has_function_privilege(rolname,'public.whimwren_work_merge_slot_holders_v1(text,jsonb)','EXECUTE') expected
      from pg_roles`);
    for (const role of acl.rows) assert.equal(role.actual, role.expected, role.rolname);
  });

  await t.test('4 首装节点没有换绑回执', async () => {
    const result = await ask(digest(first.token));
    assert.equal(result.node.node_id, installed.node_id);
    assert.equal(result.node.state, 'pending');
    assert.equal(result.node.binding_generation, 1);
    assert.equal(result.node.rebind_receipt_id, null);
  });

  await t.test('5 退役和撤销的节点均不可见', async () => {
    for (const state of ['retired', 'revoked']) {
      await f.admin.query('update whimwren_private.ci_nodes_v1 set state=$2 where node_id=$1', [installed.node_id, state]);
      assert.equal((await ask(digest(first.token))).node, null);
    }
  });

  await t.test('6 同一连接的节点按用户和项目隔离，拒绝额外、缺失或无效的输入', async () => {
    // 在两个项目登记同一个有权限的连接。唯一索引是 (user_id,project_id,binding_id)。
    const own = await f.register();
    assert.equal((await ask(f.token, { scope: 'global' })).node.node_id, own.node_id);
    const sibling = await f.register(f.project2);
    assert.equal((await ask(f.token)).node.node_id, own.node_id);
    assert.equal((await ask(f.token, { scope: 'project:' + f.project2 })).node.node_id, sibling.node_id);
    // 全局查询遇到两个本人的候选节点时，标量子查询拒绝任挑一行。
    await assert.rejects(() => ask(f.token, { scope: 'global' }), { code: '21000' });
    // 构造 binding_id 碰巧相同的外部账号行，确保 SECURITY DEFINER 查询仍检查 user_id。
    await f.admin.query('update whimwren_private.ci_nodes_v1 set user_id=$2, project_id=$3 where node_id=$1',
      [sibling.node_id, f.other, f.otherProject]);
    assert.equal((await ask(f.token, { scope: 'project:' + f.otherProject })).node, null);
    await assert.rejects(() => ask(digest(next.token), { scope: 'project:' + f.project2 }), { code: '42501' });
    for (const input of [{ scope, binding_id: old.binding_id }, {}, { scope: null }, { scope: 1 }, { scope: '' }, null, []]) {
      await assert.rejects(() => ask(digest(next.token), input), { code: '22023' });
    }
  });

  await t.test('7 有节点和无节点的调用前后，授权、节点、活性和回执逐行相同', async () => {
    // 用固定合成行重放 N1 样例。历史样例过期后，仅将测试连接的到期日平移到将来。
    // raw-binding-grants: schedulingFixture 已通过 allowRawTestBindings 配置了隔离库。
    const exampleHash = digest(uuid());
    const example = sample.node;
    await f.admin.query("set time zone 'UTC'");
    await caller.query("set time zone 'UTC'");
    const expiry = (await f.admin.query(`insert into public.whimwren_agent_bindings
      (id,user_id,vendor,agent_name,token_hash,scopes,context_keys,expires_at)
      values ($1,$2,'synthetic','N1 sample',$3,array['context:read'],array[$4],
        $5::timestamptz + greatest(0, current_date + 1 - $5::timestamptz::date) * interval '1 day')
      returning to_jsonb(expires_at) v, expires_at = $5::timestamptz as original`,
    [sample.binding_id, f.user, exampleHash, scope, sample.connection_expires_at])).rows[0];
    f.committed(await f.native('whimwren_ci_node_registration_v1', { ...f.registration(), node_id: example.node_id,
      binding_id: sample.binding_id, name: example.name }));
    await f.admin.query('update whimwren_private.ci_nodes_v1 set identity_fingerprint=$2,state=$3,binding_generation=$4 where node_id=$1',
      [example.node_id, example.identity_fingerprint, example.state, example.binding_generation]);
    await f.admin.query(`insert into public.whimwren_audit_receipts(id,user_id,context_key,operation,object_type,object_id,version,metadata)
      values ($1,$2,$3,'ci_node_binding_rebind','ci_scheduling',$4,1,'{}')`, [example.rebind_receipt_id, f.user, scope, example.node_id]);
    // 两个同连接回执取最新，另一连接的更晚回执也不能遮住它。
    await f.admin.query(`insert into whimwren_private.ci_node_binding_rebinds_v1
      (user_id, project_id, node_id, idempotency_key, request_digest, receipt_id, result, created_at)
      select $1,$2,$3,x.key,$4,x.receipt,jsonb_build_object('binding_id',x.binding),now()+x.age from (values
        ('older',$5::uuid,$6::uuid,interval '-1 day'), ('sample',$7::uuid,$6::uuid,interval '0 days'),
        ('other',$5::uuid,$8::uuid,interval '1 day')) x(key,receipt,binding,age)`,
    [f.user, f.project, example.node_id, digest('sample'), rebound.receipt_id, sample.binding_id, example.rebind_receipt_id, old.binding_id]);
    await f.live(node.node_id);
    const tables = ['auth.users', 'public.whimwren_agent_bindings', 'public.whimwren_projects', 'public.whimwren_audit_receipts',
      ...['authorizations_v12', 'authorization_entries_v12', 'authorization_audit_v12', 'binding_retirements_v1',
        'binding_roles_v1', 'ci_nodes_v1', 'ci_node_liveness_v1', 'ci_node_heartbeat_link_v1', 'ci_node_binding_rebinds_v1',
        'ci_connection_expiry_reminders_v1'].map(name => 'whimwren_private.' + name)];
    const snapshot = async () => {
      const rows = {};
      for (const table of tables) rows[table] = (await f.admin.query(`select to_jsonb(r) v from ${table} r order by v`)).rows;
      return rows;
    };
    const original = await snapshot();
    await ask(digest(next.token));
    await ask(digest(unbound.token));
    const exported = await ask(exampleHash);
    assert.deepEqual(exported, expiry.original ? sample : { ...sample, connection_expires_at: expiry.v });
    if (expiry.original) t.diagnostic('数据库返回的完整 JSON 与 N1 共用样例相等');
    assert.deepEqual(await snapshot(), original);
  });
});

// 定向测试准入（PLAN-targeted-balanced-allocation-20261130 §12.1，Decision d4d78dc5）。
// 发起资格只从节点登记读：连接有效、节点已批准、未吊销未退役。不要求在班。
test('定向测试准入按节点登记签发：完整迁移链和匿名 RPC', async t => {
  const f = await schedulingFixture();
  t.after(() => f.close());
  const caller = await f.connect('anon');
  const scope = 'project:' + f.project;
  const repositoryId = 12345, repository = 'fixture/repository-12345';
  f.committed(await f.pool(f.project, repositoryId));
  const head = label => sha('targeted-' + label);
  const request = (label, extra = {}) => ({ scope, repository_id: repositoryId, repository, head_sha: head(label), visibility: 'private', ...extra });
  const ask = async (hash, input) => (await caller.query(
    'select public.whimwren_ci_targeted_admission_v1($1,$2) v', [hash, JSON.stringify(input)])).rows[0].v;
  const issue = async label => {
    const preview = await f.native('whimwren_headless_binding_confirmation_issue_v1', { label, days: 30,
      selected: [{ resource_kind: 'scope', resource_id: scope, environment: 'canonical', actions: ['read'] }] });
    assert.equal(preview.status, 'issued');
    return f.committed(await f.native('whimwren_headless_binding_issue_v1', {
      confirmation_token: preview.confirmation_token, view_digest: preview.view_digest }));
  };
  // 一台节点＝一条连接登记一次；approve=false 留在 pending。
  const node = async (name, { approve = true } = {}) => {
    const connection = await issue(name);
    const registered = f.committed(await f.native('whimwren_ci_node_registration_v1', {
      ...f.registration(), name, binding_id: connection.binding_id }));
    if (approve) await f.approve(registered.node_id);
    return { id: registered.node_id, hash: digest(connection.token), binding: connection.binding_id };
  };
  const rows = async () => (await f.admin.query(
    'select to_jsonb(r) v from whimwren_private.ci_targeted_admissions_v1 r order by issued_at, admission_id')).rows.map(row => row.v);
  const refused = (answer, reasons) => assert.deepEqual(answer,
    { status: 'refused', contract: 'whimwren.ci.targeted-admission/1', reasons });

  const first = await node('第一台节点');

  await t.test('1 已批准的登记节点：签发，记一行（节点、提交号、时间），返回准入号', async () => {
    const answer = await ask(first.hash, request('first'));
    assert.deepEqual(Object.keys(answer).sort(), ['admission_id', 'contract', 'external_id', 'head_sha', 'issued_at', 'node_id',
      'ref', 'repository', 'repository_id', 'status']);
    assert.match(answer.admission_id, /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
    assert.deepEqual({ ...answer, admission_id: null, issued_at: null }, { status: 'issued', contract: 'whimwren.ci.targeted-admission/1',
      admission_id: null, external_id: 'independent-ci:targeted-admission:v1:' + answer.admission_id, node_id: first.id,
      repository, repository_id: repositoryId, head_sha: head('first'), ref: 'refs/heads/whimwren-test/' + head('first'), issued_at: null });
    const recorded = await rows();
    assert.equal(recorded.length, 1);
    assert.deepEqual({ admission: recorded[0].admission_id, node: recorded[0].node_id, binding: recorded[0].binding_id,
      user: recorded[0].user_id, project: recorded[0].project_id, repo: recorded[0].repository_id, name: recorded[0].repository_name,
      head: recorded[0].head_sha },
    { admission: answer.admission_id, node: first.id, binding: first.binding, user: f.user, project: f.project, repo: repositoryId,
      name: repository, head: head('first') });
    assert.equal(Date.parse(recorded[0].issued_at), Date.parse(answer.issued_at));
  });

  await t.test('2 未登记的连接：不认识的令牌 42501；有效连接但没挂节点，不发', async () => {
    await assert.rejects(() => ask(digest(uuid()), request('stranger')), { code: '42501' });
    const unbound = await issue('没有节点的连接');
    refused(await ask(digest(unbound.token), request('unbound')), ['node_not_registered']);
    assert.equal((await rows()).length, 1);
  });

  await t.test('3 登记了但没批准、已吊销、已退役：不发', async () => {
    const pending = await node('待批准节点', { approve: false });
    refused(await ask(pending.hash, request('pending')), ['node_not_approved']);
    const gone = await node('被吊销节点');
    assert.equal((await ask(gone.hash, request('before-revoke'))).status, 'issued');
    await f.admin.query("update whimwren_private.ci_nodes_v1 set state='revoked' where node_id=$1", [gone.id]);
    refused(await ask(gone.hash, request('revoked')), ['node_revoked']);
    const left = await node('已退役节点');
    await f.admin.query("update whimwren_private.ci_nodes_v1 set state='retired' where node_id=$1", [left.id]);
    refused(await ask(left.hash, request('retired')), ['node_retired']);
    assert.equal((await rows()).length, 2);
  });

  await t.test('4 连接到期被清扫（身份绑定失效）：42501', async () => {
    const expiring = await node('连接到期节点');
    assert.equal((await ask(expiring.hash, request('before-expiry'))).status, 'issued');
    await f.admin.query("update whimwren_private.authorizations_v12 set expires_at=clock_timestamp()-interval '1 second' where binding_id=$1", [expiring.binding]);
    await f.admin.query('select whimwren_private.binding_expiry_sweep_v1()');
    await assert.rejects(() => ask(expiring.hash, request('expired')), { code: '42501' });
    assert.equal((await rows()).length, 3);
  });

  await t.test('5 摘牌、排空、没有心跳、没有 ci-admission 角色的登记节点：照发（不要求在班）', async () => {
    const off = await node('摘牌节点');
    await f.admin.query("update whimwren_private.ci_nodes_v1 set state='draining' where node_id=$1", [off.id]);
    await f.admin.query(`insert into whimwren_private.fleet_maintenance_v1(node_id,user_id,binding_generation,operation_id,state,method)
      select node_id,user_id,binding_generation,$2,'delisted','in_place' from whimwren_private.ci_nodes_v1 where node_id=$1`, [off.id, uuid()]);
    assert.equal((await f.admin.query('select count(*)::int n from whimwren_private.ci_node_liveness_v1 where node_id=$1', [off.id])).rows[0].n, 0);
    assert.equal((await f.admin.query('select count(*)::int n from whimwren_private.binding_roles_v1 where binding_id=$1 and revoked_at is null',
      [off.binding])).rows[0].n, 0);
    const answer = await ask(off.hash, request('delisted'));
    assert.equal(answer.status, 'issued', JSON.stringify(answer));
    assert.equal(answer.node_id, off.id);
  });

  await t.test('6 可见性不是私有、仓库没登记：不发；几项不符一次报全', async () => {
    for (const visibility of ['public', 'internal']) {
      refused(await ask(first.hash, request('public', { visibility })), ['repository_not_private']);
    }
    refused(await ask(first.hash, request('other-repo', { repository_id: 999 })), ['repository_not_registered']);
    refused(await ask(first.hash, request('renamed', { repository: 'fixture/another' })), ['repository_not_registered']);
    const pending = await node('又一台待批准节点', { approve: false });
    refused(await ask(pending.hash, request('all', { visibility: 'public', repository_id: 999 })),
      ['node_not_approved', 'repository_not_registered', 'repository_not_private']);
  });

  await t.test('7 往登记表加一台新节点，不改代码：发', async () => {
    const before = (await rows()).length;
    const added = await node('后来登记的节点-' + uuid().slice(0, 8));
    const answer = await ask(added.hash, request('added'));
    assert.equal(answer.status, 'issued', JSON.stringify(answer));
    assert.equal(answer.node_id, added.id);
    assert.equal((await rows()).length, before + 1);
    // 同一提交再申请一次是另一张准入：钩子按时间窗只认本次事件的那张。
    const again = await ask(added.hash, request('added'));
    assert.equal(again.status, 'issued');
    assert.notEqual(again.admission_id, answer.admission_id);
  });

  await t.test('8 签发与拒发都不建认领、不进列车队列、不碰别的表', async () => {
    const tables = (await f.admin.query(`select format('%I.%I', n.nspname, c.relname) name from pg_class c
      join pg_namespace n on n.oid=c.relnamespace where c.relkind='r' and n.nspname in ('public','whimwren_private')
        and c.relname<>'ci_targeted_admissions_v1' order by 1`)).rows.map(row => row.name);
    for (const required of ['whimwren_private.work_claims_v1', 'whimwren_private.ci_train_work_v2', 'whimwren_private.ci_train_batches_v2',
      'whimwren_private.ci_jobs_v1', 'whimwren_private.work_claim_head_authorizations_v1', 'public.whimwren_audit_receipts']) {
      assert.ok(tables.includes(required), required);
    }
    const snapshot = async () => {
      const state = {};
      for (const table of tables) state[table] = (await f.admin.query(`select md5(coalesce(string_agg(r::text, ',' order by r::text), '')) v from ${table} r`)).rows[0].v;
      return state;
    };
    const before = await snapshot(), issued = (await rows()).length;
    assert.equal((await ask(first.hash, request('quiet'))).status, 'issued');
    refused(await ask(first.hash, request('quiet-public', { visibility: 'public' })), ['repository_not_private']);
    assert.deepEqual(await snapshot(), before);
    assert.equal((await rows()).length, issued + 1);
  });

  await t.test('9 输入多一项、少一项、形状不对：22023；另一个项目的作用域不发', async () => {
    const good = request('input');
    for (const input of [{ ...good, node_id: first.id }, { ...good, head_sha: 'main' }, { ...good, head_sha: head('input').slice(1) },
      { ...good, repository_id: '12345' }, { ...good, repository: 'no-slash' }, { ...good, visibility: 'secret' }, { ...good, scope: 'global' },
      Object.fromEntries(Object.entries(good).filter(([key]) => key !== 'visibility')), {}, null, []]) {
      await assert.rejects(() => ask(first.hash, input), { code: '22023' }, JSON.stringify(input));
    }
    await assert.rejects(() => ask(first.hash, { ...good, scope: 'project:' + f.otherProject }), { code: '42501' });
  });

  await t.test('10 只有匿名入口可调；签发函数和准入表不对任何角色开放', async () => {
    const roles = ['anon', 'authenticated', 'service_role', 'whimwren_worker_gateway'];
    for (const role of roles) {
      const acl = (await f.admin.query(`select
        has_function_privilege($1,'public.whimwren_ci_targeted_admission_v1(text,jsonb)','EXECUTE') entry,
        has_function_privilege($1,'whimwren_private.ci_targeted_admission_issue_v1(public.whimwren_agent_bindings,jsonb)','EXECUTE') issue,
        has_table_privilege($1,'whimwren_private.ci_targeted_admissions_v1','SELECT,INSERT,UPDATE,DELETE') rows`, [role])).rows[0];
      assert.deepEqual(acl, { entry: role === 'anon', issue: false, rows: false }, role);
    }
    assert.equal((await f.admin.query(`select relrowsecurity v from pg_class
      where oid='whimwren_private.ci_targeted_admissions_v1'::regclass`)).rows[0].v, true);
  });
});

test('被轮换替换的节点 CI 连接：宽限到点清扫后经节点续期换新，须 Owner 当次批准', async t => {
  const f = await schedulingFixture();
  t.after(() => f.close());
  await setWorkerGatewayCaller(f.gateway);
  const caller = await f.connect('anon');
  const scope = 'project:' + f.project;
  const sql = async (q, args) => (await f.admin.query(q, args)).rows[0];
  const issue = async label => {
    const preview = await f.native('whimwren_headless_binding_confirmation_issue_v1', { label, days: 30,
      selected: [{ resource_kind: 'scope', resource_id: scope, environment: 'canonical', actions: ['read'] }] });
    assert.equal(preview.status, 'issued');
    return f.committed(await f.native('whimwren_headless_binding_issue_v1', {
      confirmation_token: preview.confirmation_token, view_digest: preview.view_digest }));
  };
  const node = async label => {
    const binding = await issue(label);
    const n = f.committed(await f.native('whimwren_ci_node_registration_v1', {
      ...f.registration(), name: label, binding_id: binding.binding_id }));
    await f.approve(n.node_id);
    const { identity_fingerprint } = await sql('select identity_fingerprint from whimwren_private.ci_nodes_v1 where node_id=$1', [n.node_id]);
    return { id: n.node_id, binding, identity_fingerprint };
  };
  // 直调数据库续期函数（节点签名由 Worker 验，这里不经 Worker）。next 为 null 是探询，否则是带新令牌的续期。
  const send = async (n, next = null) => (await f.gateway.query(`select public.whimwren_ci_connection_renew_v1(
      $1::jsonb || jsonb_build_object('issued_at', to_char(statement_timestamp() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
    ) v`, [{ contract: 'whimwren.ci-connection-renew/1', kind: 'ci', project_id: f.project, node_id: n.id,
    identity_fingerprint: n.identity_fingerprint, old_binding_id: n.binding.binding_id, old_token_hash: digest(n.binding.token),
    generation: 1, new_token_hash: next === null ? null : digest(next) }])).rows[0].v;
  // 修后连接页的轮换拒绝节点连接，这里按签发迁移写的同三处造出"已被轮换"：退役行、截短授权、headless_replaced 审计。
  const rotate = async (n, label) => {
    const heir = await issue(label);
    const receipt = await sql(`insert into public.whimwren_audit_receipts(user_id,binding_id,context_key,operation,object_type,object_id,version,metadata)
      values($1,$2,'global','binding_role_set','binding_role','fixture',1,'{}') returning id`, [f.user, heir.binding_id]);
    await sql(`insert into whimwren_private.binding_retirements_v1(binding_id,owner_id,replaced_by,retire_at,receipt_id)
      values($1,$2,$3,clock_timestamp()+interval '1 hour',$4)`, [n.binding.binding_id, f.user, heir.binding_id, receipt.id]);
    await sql(`update whimwren_private.authorizations_v12 set expires_at=least(expires_at,clock_timestamp()+interval '1 hour')
      where binding_id=$1`, [n.binding.binding_id]);
    await sql(`insert into whimwren_private.authorization_audit_v12(owner_id,binding_id,request_id,operation,version,selected)
      values($1,$2,null,'headless_replaced',null,$3)`, [f.user, n.binding.binding_id, { replaced_by: heir.binding_id }]);
    return heir;
  };
  const retire = async n => {
    await sql("update whimwren_private.binding_retirements_v1 set retire_at=clock_timestamp()-interval '1 second' where binding_id=$1", [n.binding.binding_id]);
    await sql("update whimwren_private.authorizations_v12 set expires_at=clock_timestamp()-interval '1 second' where binding_id=$1", [n.binding.binding_id]);
    await sql('select whimwren_private.binding_expiry_sweep_v1()');
  };

  const first = await node('rotated-node');
  const heir = await rotate(first, 'rotated-node-heir');

  await t.test('1 宽限未到：被轮换的连接不能续期', async () => {
    const refused = await send(first);
    assert.deepEqual([refused.status, refused.error_code], ['rejected', 'RENEW_BINDING_UNAVAILABLE']);
  });

  await t.test('2 宽限到点清扫后：探询可用，续期待 Owner 当次批准，批准后换新连接、代次加一、来源到期跟随新连接', async () => {
    // Task 76b9825e: ci.connection_renew exceptions follow the automatic approval switch now; this case
    // walks the Owner's confirmation page, so the switch is off before the first call.
    const switchState = (await f.native('whimwren_owner_grants_list_v1', {})).auto_approve;
    if (switchState.on) f.committed(await f.native('whimwren_owner_auto_approve_set_v1', { enabled: false, base_version: switchState.version }));
    await retire(first);
    const probe = await send(first);
    assert.equal(probe.status, 'ok', JSON.stringify(probe));
    assert.equal(probe.binding_id, first.binding.binding_id);
    const token = 'whimwren_bnd_' + uuid();
    const pending = await send(first, token);
    assert.equal(pending.status, 'pending_approval', JSON.stringify(pending));
    const note = (await sql('select agent_note from whimwren_private.owner_requests_v1 where id=$1', [pending.request_id])).agent_note;
    assert.match(note, /被轮换替换/);
    assert.ok(note.includes(heir.binding_id) && note.includes('仍有效'), note);
    const approved = await f.native('whimwren_owner_grant_confirmation_issue_v1', { request_id: pending.request_id, choice: 'once' });
    assert.equal(approved.status, 'issued', JSON.stringify(approved));
    f.committed(await f.native('whimwren_owner_grant_v1', { confirmation_token: approved.confirmation_token, view_digest: approved.view_digest }));
    const done = await send(first, token);
    assert.equal(done.status, 'committed', JSON.stringify(done));
    assert.equal(done.binding_generation, 2);
    assert.notEqual(done.binding_id, first.binding.binding_id);
    const lifetime = (await sql('select expires_at from whimwren_private.authorizations_v12 where binding_id=$1', [done.binding_id])).expires_at;
    const sources = (await f.admin.query('select expires_at from whimwren_private.authorization_sources_v2 where binding_id=$1', [done.binding_id])).rows;
    assert.ok(sources.length > 0);
    for (const s of sources) assert.equal(s.expires_at.getTime(), lifetime.getTime());
    const self = (await caller.query('select public.whimwren_ci_connection_self_v1($1,$2) v', [digest(token), JSON.stringify({ scope })])).rows[0].v;
    assert.deepEqual([self.status, self.binding_id, self.node.binding_generation], ['ok', done.binding_id, 2]);
  });

  await t.test('3 常设决定在时：未被轮换的过期连接自动续期，被轮换的仍待 Owner 批准', async () => {
    const decision = '26490bf6' + uuid().slice(8);
    await sql(`insert into public.whimwren_memories(id,user_id,title,content,scope,project_id,record_type,status,
      record_schema_version,lifecycle_status,canonical_scope,type_fields,relations,source_refs,authority,confidence_reason)
      values($1,$2,'Renew','Fixture only','project',$3,'decision','active',1,'active',$4,'{"rationale":"Fixture"}','{}','{}','user_explicit','Owner confirmed')`,
    [decision, f.user, f.project, 'project:' + f.project]);
    await sql('insert into whimwren_private.ci_renew_standing_decision_v1(decision_id) values($1)', [decision]);
    const plain = await node('expired-node');
    await sql("update whimwren_private.authorizations_v12 set expires_at=clock_timestamp()-interval '1 second' where binding_id=$1", [plain.binding.binding_id]);
    await sql('select whimwren_private.binding_expiry_sweep_v1()');
    const automatic = await send(plain, 'whimwren_bnd_' + uuid());
    assert.equal(automatic.status, 'committed', JSON.stringify(automatic));
    assert.equal((await sql('select automatic from whimwren_private.ci_connection_renewals_v1 where receipt_id=$1', [automatic.receipt_id])).automatic, true);
    const rotated = await node('rotated-with-decision');
    await rotate(rotated, 'rotated-with-decision-heir');
    await retire(rotated);
    const pending = await send(rotated, 'whimwren_bnd_' + uuid());
    assert.equal(pending.status, 'pending_approval', JSON.stringify(pending));
  });

  await t.test('4 被轮换后又被显式吊销的连接不能换新', async () => {
    const revoked = await node('rotated-then-revoked');
    await rotate(revoked, 'rotated-then-revoked-heir');
    await retire(revoked);
    await sql(`insert into whimwren_private.authorization_audit_v12(owner_id,binding_id,request_id,operation,version,selected)
      values($1,$2,null,'revoked',null,'{}')`, [f.user, revoked.binding.binding_id]);
    const refused = await send(revoked);
    assert.deepEqual([refused.status, refused.error_code], ['rejected', 'CI_REBIND_OLD_REVOCATION_UNSAFE']);
  });
});
