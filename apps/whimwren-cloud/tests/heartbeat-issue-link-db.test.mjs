import assert from 'node:assert/strict';
import test from 'node:test';
import { schedulingFixture, uuid, digest } from './ci-scheduling-stage1-fixture.mjs';

// 签发心跳令牌即挂到所选节点（Task 53326f79，迁移 20261212070000，方案丙）。
// PR-C 删掉了换链接的页面和函数，心跳连接只经 ci_node_heartbeat_link_v1 找节点；
// 链接在签发同一次 Native 确认里建立，换发时旧链接在同一事务里吊销。
// 全链迁移 + 真实 Native 两步确认 + 与生产相同的心跳入口（whimwren_work_verify_v1）。

const BEAT = { action: 'ci_node_heartbeat', scope: 'global', state: 'NORMAL', mode: 'STANDBY', service_running: true, snapshot_age_seconds: 0 };

async function fixture() {
  const f = await schedulingFixture();
  const selected = [{ resource_kind: 'scope', resource_id: 'project:' + f.project, environment: 'canonical', actions: ['read'] }];
  const issue = async (kind, input) => {
    const preview = await f.native('whimwren_headless_' + kind + '_confirmation_issue_v1', input);
    assert.equal(preview.status, 'issued', JSON.stringify(preview));
    return { preview, run: async () => f.native('whimwren_headless_' + kind + '_issue_v1', {
      confirmation_token: preview.confirmation_token, view_digest: preview.view_digest }) };
  };
  const nodeConnection = async (label) => {
    const step = await issue('binding', { label, days: 30, selected });
    const connection = f.committed(await step.run());
    const node = f.committed(await f.native('whimwren_ci_node_registration_v1', { ...f.registration(), binding_id: connection.binding_id, idempotency_key: uuid() }));
    return { ...connection, node_id: node.node_id };
  };
  const client = await f.connect('anon');
  const beat = async (token) => (await client.query('select public.whimwren_work_verify_v1($1,$2) v', [digest(token), BEAT])).rows[0].v;
  const links = async (node) => (await f.admin.query('select * from whimwren_private.ci_node_heartbeat_link_v1 where node_binding_id=$1 order by linked_at', [node])).rows;
  return { f, issue, nodeConnection, beat, links };
}

test('签发心跳令牌时选了节点：令牌立刻能为该节点报心跳（经链接），回执种类为 CI_NODE_HEARTBEAT_LINKED', async () => {
  const { f, issue, nodeConnection, beat, links } = await fixture();
  try {
    const node = await nodeConnection('node A');
    const step = await issue('heartbeat_binding', { label: 'hb A', days: 30, node_binding_id: node.binding_id });
    assert.equal(step.preview.confirmation_view.node.binding_id, node.binding_id);
    assert.equal(step.preview.confirmation_view.node.agent_name, 'node A');
    assert.equal(step.preview.confirmation_view.replaces, null);
    const hb = f.committed(await step.run());
    assert.equal(hb.node_binding_id, node.binding_id);
    const heard = await beat(hb.token);
    assert.equal(heard.status, 'ok', JSON.stringify(heard));
    assert.equal(heard.via_link, true);
    assert.equal(heard.node_binding_id, node.binding_id);
    assert.deepEqual(heard.node_ids, [node.node_id]);
    const rows = await links(node.binding_id);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].heartbeat_binding_id, hb.binding_id);
    assert.equal(rows[0].revoked_at, null);
    const receipt = (await f.admin.query('select metadata from public.whimwren_audit_receipts where id=$1', [rows[0].linked_receipt_id])).rows[0].metadata;
    assert.equal(receipt.receipt_kind, 'CI_NODE_HEARTBEAT_LINKED');
    assert.equal(receipt.heartbeat.binding_id, hb.binding_id);
    assert.equal(receipt.node.binding_id, node.binding_id);
  } finally { await f.close(); }
});

test('再次为同一节点签发：确认视图写明被替换的旧心跳连接，旧链接同事务吊销，新令牌可用、旧令牌不再对应节点', async () => {
  const { f, issue, nodeConnection, beat, links } = await fixture();
  try {
    const node = await nodeConnection('node B');
    const first = f.committed(await (await issue('heartbeat_binding', { label: 'hb old', days: 30, node_binding_id: node.binding_id })).run());
    assert.equal((await beat(first.token)).via_link, true);
    const step = await issue('heartbeat_binding', { label: 'hb new', days: 30, node_binding_id: node.binding_id });
    assert.equal(step.preview.confirmation_view.replaces.binding_id, first.binding_id);
    assert.equal(step.preview.confirmation_view.replaces.agent_name, 'hb old');
    const second = f.committed(await step.run());
    const rows = await links(node.binding_id);
    assert.equal(rows.length, 2);
    assert.equal(rows[0].heartbeat_binding_id, first.binding_id);
    assert.ok(rows[0].revoked_at, 'old link is revoked');
    assert.ok(rows[0].revoked_receipt_id);
    assert.equal(rows[1].heartbeat_binding_id, second.binding_id);
    assert.equal(rows[1].revoked_at, null);
    const heard = await beat(second.token);
    assert.equal(heard.status, 'ok', JSON.stringify(heard));
    assert.equal(heard.via_link, true);
    assert.equal((await beat(first.token)).error_code, 'ci_node_not_registered');
  } finally { await f.close(); }
});

test('不选节点：与此前一致，只签发令牌、不建链接；无效节点一律拒绝且不建任何连接', async () => {
  const { f, issue, nodeConnection, beat } = await fixture();
  try {
    const plain = f.committed(await (await issue('heartbeat_binding', { label: 'hb free', days: 30 })).run());
    assert.equal(plain.node_binding_id, null);
    assert.equal((await beat(plain.token)).error_code, 'ci_node_not_registered');
    assert.equal((await f.admin.query('select count(*)::int n from whimwren_private.ci_node_heartbeat_link_v1')).rows[0].n, 0);

    const node = await nodeConnection('node C');
    const before = async () => (await f.admin.query('select count(*)::int n from public.whimwren_agent_bindings')).rows[0].n;
    const rejects = async (input, label) => {
      const count = await before();
      const result = await f.native('whimwren_headless_heartbeat_binding_confirmation_issue_v1', { label: 'hb x', days: 30, ...input });
      assert.equal(result.status, 'rejected', label + ': ' + JSON.stringify(result));
      assert.equal(result.error_code, 'heartbeat_issue_node_invalid', label);
      assert.equal(await before(), count);
    };
    await rejects({ node_binding_id: 'not-a-uuid' }, 'bad uuid');
    await rejects({ node_binding_id: uuid() }, 'unknown binding');
    await rejects({ node_binding_id: plain.binding_id }, 'a connection that is not a node');
    await f.admin.query("update whimwren_private.ci_nodes_v1 set state='retired' where node_id=$1", [node.node_id]);
    await rejects({ node_binding_id: node.binding_id }, 'retired node');
    const node2 = await nodeConnection('node D');
    await f.admin.query('update public.whimwren_agent_bindings set revoked_at=clock_timestamp() where id=$1', [node2.binding_id]);
    await rejects({ node_binding_id: node2.binding_id }, 'revoked node connection');
    assert.equal((await f.admin.query('select count(*)::int n from whimwren_private.ci_node_heartbeat_link_v1')).rows[0].n, 0);
  } finally { await f.close(); }
});

test('两步之间节点退役：第二步拒绝，不建连接也不建链接；两步之间有人换了该节点的链接：按过时拒绝', async () => {
  const { f, issue, nodeConnection, links } = await fixture();
  try {
    const node = await nodeConnection('node E');
    const bindings = async () => (await f.admin.query('select count(*)::int n from public.whimwren_agent_bindings')).rows[0].n;
    const step = await issue('heartbeat_binding', { label: 'hb e', days: 30, node_binding_id: node.binding_id });
    await f.admin.query("update whimwren_private.ci_nodes_v1 set state='retired' where node_id=$1", [node.node_id]);
    const count = await bindings();
    const result = await step.run();
    assert.equal(result.status, 'rejected', JSON.stringify(result));
    assert.equal(result.error_code, 'heartbeat_issue_node_invalid');
    assert.equal(await bindings(), count);
    assert.equal((await links(node.binding_id)).length, 0);

    const node2 = await nodeConnection('node F');
    // 确认令牌按“新心跳连接”这一主题互相顶替，所以确认之后换链接只能来自别的路径（这里直接写表模拟）。
    const other = f.committed(await (await issue('heartbeat_binding', { label: 'hb other', days: 30 })).run());
    const stale = await issue('heartbeat_binding', { label: 'hb f', days: 30, node_binding_id: node2.binding_id });
    await f.admin.query(`insert into whimwren_private.ci_node_heartbeat_link_v1(user_id,heartbeat_binding_id,node_binding_id,linked_at,linked_receipt_id)
      values($1,$2,$3,clock_timestamp(),$4)`, [f.user, other.binding_id, node2.binding_id, other.receipt_id]);
    const count2 = await bindings();
    const lost = await stale.run();
    assert.equal(lost.status, 'rejected', JSON.stringify(lost));
    assert.equal(lost.error_code, 'confirmation_view_stale');
    assert.equal(await bindings(), count2);
    const live = (await links(node2.binding_id)).filter(row => !row.revoked_at);
    assert.deepEqual(live.map(row => row.heartbeat_binding_id), [other.binding_id]);
  } finally { await f.close(); }
});
