import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import { digest, schedulingFixture } from './ci-scheduling-stage1-fixture.mjs';
import { setWorkerGatewayCaller } from './worker-gateway-caller-fixture.mjs';

// Task 76b9825e, migration 20261207010000_owner_confirm_auto_approve_v1: two kinds of request that
// used to wait for the Owner join the automatic approval switch.
//
//   * fleet.accept (universal node package acceptance): with the switch on the door approves and
//     records the acceptance in the same call, no confirmation link is opened; with the switch off
//     it still opens the pending request the Owner's page decides, and the receipt says which way.
//   * ci.connection_renew exceptions (a replaced connection, an expiry over thirty days): the
//     approval gives an automatic Grant and consumes it at once, at most once per node and kind in
//     twenty-four hours; the switch off leaves the pending request to the Owner's page.
//
// connection.permission and ci.hosted_identity stay outside the switch.

const MIGRATION = '20261207010000_owner_confirm_auto_approve_v1.sql';
const REPO = 'tdoljyj/cross-memory-system';
const hex = (c) => c.repeat(64);
const resource = (version, archive, request) => `fleet-node:${REPO}/${version}/${hex(archive)}/${hex(request)}`;
const hash = () => crypto.randomBytes(32).toString('hex');

test('owner confirm: fleet.accept and the ci.connection_renew exception follow the automatic approval switch', async (t) => {
  const f = await schedulingFixture({});
  try {
    const sql = async (q, args) => (await f.admin.query(q, args)).rows[0];
    const issue = async (requestId) => {
      const token = await f.native('clued_owner_grant_confirmation_issue_v1', { request_id: requestId, choice: 'once' });
      assert.equal(token.status, 'issued', JSON.stringify(token));
      return token;
    };
    const approve = async (requestId) => {
      const token = await issue(requestId);
      return f.committed(await f.native('clued_owner_grant_v1',
        { confirmation_token: token.confirmation_token, view_digest: token.view_digest }));
    };
    const switchState = async () => (await f.native('clued_owner_grants_list_v1', {})).auto_approve;
    const setSwitch = async (enabled) => {
      const state = await switchState();
      if (state.on === enabled) return state.on;
      f.committed(await f.native('clued_owner_auto_approve_set_v1', { enabled, base_version: state.version }));
      const after = await switchState();
      assert.equal(after.on, enabled);
      return after.on;
    };
    const count = async (table, where = 'true', values = []) =>
      (await f.admin.query(`select count(*)::int n from clued_private.${table} where ${where}`, values)).rows[0].n;

    // --- Registry: the two actions are automatic now, the two that must never be still are not. ---
    assert.deepEqual((await f.admin.query(`select action,auto_approvable from clued_private.owner_grant_actions
      where action in ('fleet.accept','ci.connection_renew','ci.hosted_identity','connection.permission') order by action`)).rows,
    [{ action: 'ci.connection_renew', auto_approvable: true }, { action: 'ci.hosted_identity', auto_approvable: false },
      { action: 'connection.permission', auto_approvable: false }, { action: 'fleet.accept', auto_approvable: true }]);
    await assert.rejects(() => f.admin.query(`update clued_private.owner_grant_actions set auto_approvable=true
      where action='ci.hosted_identity'`), /owner_grant_actions_auto_approvable_check/);
    assert.equal((await switchState()).on, true, 'the switch is on by default');

    // --- The release door's identity, as in 20261125100000: the account holding the release-door role. ---
    // raw-binding-grants: schedulingFixture 已通过 allowRawTestBindings 配置了隔离库。
    const anchor = (await f.admin.query(`insert into public.clued_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys)
      values($1,'synthetic','release-anchor',$2,array['context:read','context:write'],array['*']) returning id`,
    [f.user, hash()])).rows[0].id;
    const roleReceipt = (await f.admin.query(`insert into public.clued_audit_receipts(user_id,binding_id,context_key,operation,object_type,object_id,version,metadata)
      values($1,null,'global','binding_role_set','binding_role','fixture',1,'{}'::jsonb) returning id`, [f.user])).rows[0].id;
    await f.admin.query(`insert into clued_private.binding_roles_v1(user_id,binding_id,role,granted_at,granted_receipt_id)
      values($1,$2,'release-door',now(),$3)`, [f.user, anchor, roleReceipt]);
    await f.admin.query('select clued_private.release_door_install_v1($1)', [REPO]);
    const door = async (res) => (await f.admin.query('select clued_private.fleet_accept_door_v1($1) v',
      [JSON.stringify({ action: 'fleet.accept', resources: [res], run_id: '4242', run_attempt: '1' })])).rows[0].v;

    // --- fleet.accept 1: switch on, a fresh version is accepted by the door itself. ---
    const R18 = resource('18.0.0', 'a', 'b');
    const accepted = await door(R18);
    assert.equal(accepted.status, 'accepted', JSON.stringify(accepted));
    assert.equal(await count('owner_requests_v1', "action='fleet.accept'"), 1, 'one request carries the acceptance');
    const auto = (await f.admin.query(`select g.id grant_id,g.auto_approve_id,g.token_id,g.uses,g.max_uses,r.status request_status
      from clued_private.owner_grants_v1 g join clued_private.owner_requests_v1 r on r.id=g.request_id
      where g.action='fleet.accept'`)).rows[0];
    assert.notEqual(auto.auto_approve_id, null, 'the grant came from the automatic approval');
    assert.equal(auto.token_id, null, 'no page confirmation token');
    assert.deepEqual([auto.uses, auto.max_uses, auto.request_status], [1, 1, 'approved_once']);
    const row18 = await sql('select * from clued_private.fleet_accepted_v1 where version=$1', ['18.0.0']);
    assert.deepEqual([row18.user_id, row18.repository, row18.archive_sha256, row18.request_sha256, row18.grant_id],
      [f.user, REPO, hex('a'), hex('b'), auto.grant_id]);
    const used18 = (await f.admin.query('select metadata from public.clued_audit_receipts where id=$1', [row18.receipt_id])).rows[0].metadata;
    assert.deepEqual([used18.receipt_kind, used18.used_by, used18.door, used18.resources],
      ['OWNER_GRANT_USED', 'owner_auto_approve', 'fleet-accept', [R18]]);
    assert.equal(accepted.grant_id, row18.grant_id);
    assert.equal(accepted.receipt_id, row18.receipt_id);
    assert.equal(accepted.confirm_path, undefined, 'no confirmation link with the switch on');
    // Asking again replays the accepted answer and writes nothing.
    const written = async () => [await count('owner_requests_v1'), await count('owner_grants_v1'), await count('fleet_accepted_v1')];
    const before = await written();
    assert.deepEqual(await door(R18), accepted);
    assert.deepEqual(await written(), before);

    // --- fleet.accept 2: switch off, the pending request and the Owner's page decide; the receipt says so. ---
    assert.equal(await setSwitch(false), false);
    const R19 = resource('19.0.0', 'c', 'd');
    const pending = await door(R19);
    assert.equal(pending.status, 'pending', JSON.stringify(pending));
    assert.equal(pending.confirm_path, `/confirm/${pending.request_id}`);
    const given = await approve(pending.request_id);
    const row19 = await sql('select * from clued_private.fleet_accepted_v1 where version=$1', ['19.0.0']);
    assert.equal(row19.grant_id, given.grant.grant_id);
    const used19 = (await f.admin.query('select metadata from public.clued_audit_receipts where id=$1', [row19.receipt_id])).rows[0].metadata;
    assert.equal(used19.used_by, 'owner_approval');
    const pageGrant = await sql('select auto_approve_id,token_id is not null page from clued_private.owner_grants_v1 where id=$1',
      [given.grant.grant_id]);
    assert.deepEqual([pageGrant.auto_approve_id, pageGrant.page], [null, true]);
    assert.equal((await door(R19)).status, 'accepted');

    // --- fleet.accept 3: the Owner's no is final, also after the switch comes back on. ---
    const R20 = resource('20.0.0', '1', '2');
    const toReject = await door(R20);
    assert.equal(toReject.status, 'pending');
    f.committed(await f.native('clued_owner_request_reject_v1', { request_id: toReject.request_id }));
    assert.equal(await setSwitch(true), true);
    const rejected = await door(R20);
    assert.equal(rejected.status, 'rejected');
    assert.equal(await count('fleet_accepted_v1', 'version=$1', ['20.0.0']), 0);

    // --- fleet.accept 4: one acceptance per version, whatever the hashes. ---
    await assert.rejects(() => door(resource('18.0.0', 'a', 'e')), /fleet_accept_version_already_accepted/);
    await assert.rejects(() => door(resource('18.0.0', 'f', 'b')), /fleet_accept_version_already_accepted/);

    // --- The node side: a registered node and one old connection per scenario. ---
    const newBinding = async (label) => {
      const selected = [{ resource_kind: 'scope', resource_id: `project:${f.project}`, environment: 'canonical', actions: ['read'] }];
      const preview = await f.native('clued_headless_binding_confirmation_issue_v1', { label, days: 30, selected });
      return f.committed(await f.native('clued_headless_binding_issue_v1',
        { confirmation_token: preview.confirmation_token, view_digest: preview.view_digest }));
    };
    const newNode = async (name) => {
      const connection = await newBinding(name);
      const registered = f.committed(await f.native('clued_ci_node_registration_v1',
        { ...f.registration(), name, binding_id: connection.binding_id }));
      return { node_id: registered.node_id, binding_id: connection.binding_id };
    };
    const renew = async (node, oldId, kind, generation) => (await f.admin.query(
      `select clued_private.ci_renew_approval_v1(n,$2,$3,$4,statement_timestamp()-interval '31 days') v
       from clued_private.ci_nodes_v1 n where n.node_id=$1`,
      [node, oldId, kind, generation])).rows[0].v;
    const grantOf = async (id) => sql(`select auto_approve_id,token_id,uses,max_uses,
      (select status from clued_private.owner_requests_v1 r where r.id=g.request_id) request_status
      from clued_private.owner_grants_v1 g where g.id=$1`, [id]);

    // --- ci.connection_renew 1: switch on, an expiry over thirty days renews in the same call. ---
    const nodeA = await newNode('renew-a');
    const a1 = await newBinding('renew-a-1');
    const first = await renew(nodeA.node_id, a1.binding_id, 'ci', 1);
    assert.equal(first.status, 'approved', JSON.stringify(first));
    const grantA = await grantOf(first.grant_id);
    assert.notEqual(grantA.auto_approve_id, null, 'the Grant came from the automatic approval');
    assert.deepEqual([grantA.token_id, grantA.uses, grantA.max_uses, grantA.request_status], [null, 1, 1, 'approved_once']);

    // --- ci.connection_renew 2: the same node and kind once per twenty-four hours. ---
    const a2 = await newBinding('renew-a-2');
    const second = await renew(nodeA.node_id, a2.binding_id, 'ci', 2);
    assert.equal(second.status, 'pending_approval', JSON.stringify(second));
    const limited = await sql(`select g.auto_approve_id,g.uses from clued_private.owner_grants_v1 g
      where g.request_id=$1`, [second.request_id]);
    assert.equal(limited, undefined, 'the rate-limited exception waits for the Owner without a Grant');
    assert.equal((await sql('select status from clued_private.owner_requests_v1 where id=$1', [second.request_id])).status, 'pending');

    // --- ci.connection_renew 3: switch off, pending, then the Owner's page approves and the node retries. ---
    assert.equal(await setSwitch(false), false);
    const nodeB = await newNode('renew-b');
    const b1 = await newBinding('renew-b-1');
    const waiting = await renew(nodeB.node_id, b1.binding_id, 'ci', 1);
    assert.equal(waiting.status, 'pending_approval', JSON.stringify(waiting));
    const page = await approve(waiting.request_id);
    const pageRenewGrant = await grantOf(page.grant.grant_id);
    assert.deepEqual([pageRenewGrant.auto_approve_id, pageRenewGrant.uses], [null, 0]);
    const retried = await renew(nodeB.node_id, b1.binding_id, 'ci', 1);
    assert.deepEqual([retried.status, retried.grant_id], ['approved', page.grant.grant_id]);
    assert.equal((await grantOf(page.grant.grant_id)).uses, 1);
    assert.equal(await setSwitch(true), true);

    // --- ci.connection_renew 4: an explicit revocation is still refused before any approval. ---
    await f.admin.query(`insert into clued_private.authorization_audit_v12(owner_id,binding_id,operation)
      values($1,$2,'revoke')`, [f.user, b1.binding_id]);
    await assert.rejects(() => f.admin.query(`select clued_private.ci_assert_renewable_revocation_v1(b.user_id,b,a)
      from public.clued_agent_bindings b join clued_private.authorizations_v12 a on a.binding_id=b.id where b.id=$1`,
    [b1.binding_id]), /CI_REBIND_OLD_REVOCATION_UNSAFE/);

    // --- ci.connection_renew 5 (PLAN-76b9825e section 3, the case that must be red before the migration):
    // switch on, a connection replaced by rotation and already swept. Built as in ci-connection-self-db's
    // second block (the retirement row, the shortened authorization, the headless_replaced audit, the sweep).
    // One renewal call moves the node to the new connection, the renewal is not the standing decision's
    // automatic one, and the Grant came from the automatic approval. ---
    await setWorkerGatewayCaller(f.gateway);
    const rotate = async (nodeBinding, label) => {
      const heir = await newBinding(label);
      const receipt = (await f.admin.query(`insert into public.clued_audit_receipts(user_id,binding_id,context_key,operation,object_type,object_id,version,metadata)
        values($1,$2,'global','binding_role_set','binding_role','fixture',1,'{}'::jsonb) returning id`, [f.user, heir.binding_id])).rows[0].id;
      await f.admin.query(`insert into clued_private.binding_retirements_v1(binding_id,owner_id,replaced_by,retire_at,receipt_id)
        values($1,$2,$3,clock_timestamp()+interval '1 hour',$4)`, [nodeBinding.binding_id, f.user, heir.binding_id, receipt]);
      await f.admin.query(`update clued_private.authorizations_v12 set expires_at=least(expires_at,clock_timestamp()+interval '1 hour')
        where binding_id=$1`, [nodeBinding.binding_id]);
      await f.admin.query(`insert into clued_private.authorization_audit_v12(owner_id,binding_id,request_id,operation,version,selected)
        values($1,$2,null,'headless_replaced',null,$3)`, [f.user, nodeBinding.binding_id, JSON.stringify({ replaced_by: heir.binding_id })]);
      return heir;
    };
    const sweepPast = async (nodeBinding) => {
      await f.admin.query("update clued_private.binding_retirements_v1 set retire_at=clock_timestamp()-interval '1 second' where binding_id=$1",
        [nodeBinding.binding_id]);
      await f.admin.query("update clued_private.authorizations_v12 set expires_at=clock_timestamp()-interval '1 second' where binding_id=$1",
        [nodeBinding.binding_id]);
      await f.admin.query('select clued_private.binding_expiry_sweep_v1()');
    };
    // The node's own renew door (the Worker's gateway caller): only this path issues the new connection and
    // records how the renewal was approved.
    const renewDoor = async (node, nodeBinding, next) => {
      const fingerprint = (await f.admin.query('select identity_fingerprint from clued_private.ci_nodes_v1 where node_id=$1',
        [node])).rows[0].identity_fingerprint;
      return (await f.gateway.query(`select public.clued_ci_connection_renew_v1(
        $1::jsonb || jsonb_build_object('issued_at', to_char(statement_timestamp() at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))) v`,
      [JSON.stringify({ contract: 'clued.ci-connection-renew/1', kind: 'ci', project_id: f.project, node_id: node,
        identity_fingerprint: fingerprint, old_binding_id: nodeBinding.binding_id, old_token_hash: digest(nodeBinding.token),
        generation: 1, new_token_hash: next })])).rows[0].v;
    };
    const rotatedBinding = await newBinding('renew-rotated');
    const rotatedNode = f.committed(await f.native('clued_ci_node_registration_v1',
      { ...f.registration(), name: 'renew-rotated', binding_id: rotatedBinding.binding_id }));
    await f.approve(rotatedNode.node_id);
    const heir = await rotate(rotatedBinding, 'renew-rotated-heir');
    await sweepPast(rotatedBinding);
    const moved = await renewDoor(rotatedNode.node_id, rotatedBinding, digest(crypto.randomUUID()));
    assert.equal(moved.status, 'committed', JSON.stringify(moved));
    assert.equal(moved.binding_generation, 2, 'the renewal advances the generation');
    assert.notEqual(moved.binding_id, rotatedBinding.binding_id, 'the node moves to the new connection');
    assert.notEqual(moved.binding_id, heir.binding_id, 'the renewed connection is not the replacement itself');
    assert.equal((await sql('select automatic from clued_private.ci_connection_renewals_v1 where receipt_id=$1',
      [moved.receipt_id])).automatic, false, 'an automatic approval is approved, not the standing decision');
    const rotatedGrant = (await f.admin.query(`select g.auto_approve_id,g.token_id,g.uses,g.max_uses,r.status request_status
      from clued_private.owner_grants_v1 g join clued_private.owner_requests_v1 r on r.id=g.request_id
      where g.action='ci.connection_renew' and g.resources[1] like $1`, [`ci-node:${rotatedNode.node_id}/ci/%`])).rows[0];
    assert.notEqual(rotatedGrant.auto_approve_id, null, 'the Grant came from the automatic approval');
    assert.deepEqual([rotatedGrant.token_id, rotatedGrant.uses, rotatedGrant.max_uses, rotatedGrant.request_status],
      [null, 1, 1, 'approved_once']);
  } finally {
    await f.close();
  }
});
