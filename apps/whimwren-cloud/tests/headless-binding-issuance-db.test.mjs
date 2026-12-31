import { stopCluster, removeTestDirectory, EPHEMERAL_POSTGRES_FLAGS, EPHEMERAL_INITDB_FLAGS, startCluster } from './cluster-cleanup.mjs';
import { allowTestIssuerCredentials } from './issuer-credentials-fixture.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { newCluster } from './pg-cluster-fixture.mjs';
import { allowRawTestBindings } from './raw-binding-grants-fixture.mjs';
import { fitNode } from './fit-node-fixture.mjs';
import { buildProjectionBuilderStateSql, buildProjectionBuilderRegisterSql, proofOf, verifierOf } from '../scripts/issuer-provision.mjs';

// Headless Binding issuance (migration 20261004120000, Task 364212a1, Owner
// Decision 6e0371e3): the Owner issues a least-privilege, expiring Binding
// token for a client that cannot do OAuth, in two Native steps on the signed-in
// page. No Binding can issue one; the token is shown once and only its hash is
// stored; rotation moves roles and lets the old token expire an hour later.

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const uuid = () => crypto.randomUUID();
const hex = () => crypto.randomBytes(32).toString('hex');
const sha256 = (value) => crypto.createHash('sha256').update(value, 'utf8').digest('hex');
const nowEpoch = () => Math.floor(Date.now() / 1000);
const fresh = (sub, session = 'sess-main') =>
  ({ sub, role: 'authenticated', session_id: session, aal: 'aal1', amr: [{ method: 'password', timestamp: nowEpoch() }] });


test('headless Binding issuance: Native two steps, least privilege, expiry, rotation', { timeout: 300000 }, async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'whimwren-headless-binding-'));
  const server = newCluster({
    databaseDir: directory, user: 'postgres', password: hex(), 
    persistent: false, initdbFlags: [...EPHEMERAL_INITDB_FLAGS], postgresFlags: [...EPHEMERAL_POSTGRES_FLAGS],
    onLog() {}, onError(message) { process.stderr.write(`${message}\n`); },
  });
  const clients = [];
  try {
    await startCluster(server);
    const admin = server.getPgClient();
    clients.push(admin);
    await admin.connect();
    await admin.query(`create role anon nologin; create role authenticated nologin;
      create role service_role nologin bypassrls; create role authenticator nologin noinherit;
      create schema auth; create schema extensions; create extension pgcrypto with schema extensions;
      create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz,
        banned_until timestamptz,deleted_at timestamptz);
      create function auth.uid() returns uuid language sql stable as
        $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
      create function auth.jwt() returns jsonb language sql stable as
        $$select coalesce(nullif(current_setting('request.jwt.claims',true),''),'{}')::jsonb$$;
      grant usage on schema auth,extensions to anon,authenticated,service_role;
      grant execute on function auth.uid(),auth.jwt() to anon,authenticated,service_role;`);
    for (const name of (await fs.readdir(path.join(root, 'supabase/migrations')))
      .filter((name) => name.endsWith('.sql')).sort()) {
      try { await admin.query(await fs.readFile(path.join(root, 'supabase/migrations', name), 'utf8')); }
      catch (error) { throw new Error(`Migration ${name}: ${error.message}`, { cause: error }); }
    }
    await allowRawTestBindings(admin);
    await allowTestIssuerCredentials(admin);

    const userId = uuid();
    const otherUser = uuid();
    const projectId = uuid();
    const otherProject = uuid();
    await admin.query(`insert into auth.users(id,email,email_confirmed_at)
      values($1,'headless@example.invalid',now()),($2,'headless-other@example.invalid',now())`, [userId, otherUser]);
    await admin.query(`insert into public.whimwren_projects(id,user_id,name,normalized_name,context_key,certainty_status,confirmed_at)
      values($1,$2,'Alpha','alpha',$3,'confirmed',now()),($4,$5,'Other','other',$6,'confirmed',now())`,
    [projectId, userId, `project:${projectId}`, otherProject, otherUser, `project:${otherProject}`]);
    // A pre-v12 CI Binding (no authorization row), as created out of band today.
    const legacyToken = hex();
    const legacyId = (await admin.query(`insert into public.whimwren_agent_bindings
      (user_id,vendor,agent_name,token_hash,scopes,context_keys)
      values($1,'GitHub Actions','ci legacy',$2,array['context:read'],array['*']) returning id`,
    [userId, legacyToken])).rows[0].id;

    const anon = server.getPgClient();
    clients.push(anon);
    await anon.connect();
    await anon.query('set role anon');
    const human = server.getPgClient();
    clients.push(human);
    await human.connect();
    await human.query('set role authenticated');
    const native = async (name, input, claims = fresh(userId)) => {
      await human.query("select set_config('request.jwt.claim.sub',$1,false),set_config('request.jwt.claims',$2,false)",
        [claims.sub ?? '', JSON.stringify(claims)]);
      return (await human.query(`select public.${name}($1) v`, [input])).rows[0].v;
    };
    const resolve = (tokenHash, scope, key) =>
      admin.query('select (whimwren_private.resolve_binding($1,$2,$3)).id', [tokenHash, scope, key]);
    const readGlobal = [{ resource_kind: 'scope', resource_id: 'global', environment: 'canonical', actions: ['read'] }];
    const issue = async (input, claims) => {
      const confirmation = await native('whimwren_headless_binding_confirmation_issue_v1', input, claims);
      assert.equal(confirmation.status, 'issued', JSON.stringify(confirmation));
      return { confirmation, result: await native('whimwren_headless_binding_issue_v1',
        { confirmation_token: confirmation.confirmation_token, view_digest: confirmation.view_digest }, claims) };
    };

    // --- Only the Owner's Native account session can issue. ---
    for (const name of ['whimwren_headless_binding_list_v1', 'whimwren_headless_binding_confirmation_issue_v1',
      'whimwren_headless_binding_issue_v1', 'whimwren_headless_binding_revoke_v1']) {
      await assert.rejects(() => anon.query(`select public.${name}($1)`, [{}]), /permission denied/, name);
    }
    for (const name of ['headless_binding_eligible_v1', 'binding_expiry_sweep_v1']) {
      await assert.rejects(() => human.query(`select whimwren_private.${name}(${name === 'headless_binding_eligible_v1' ? `'${userId}'` : ''})`),
        /permission denied/, name);
    }
    // An OAuth-delegated JWT (client_id claim) is not a direct human session.
    await assert.rejects(() => native('whimwren_headless_binding_confirmation_issue_v1',
      { label: 'x', days: 7, selected: readGlobal }, { ...fresh(userId), client_id: 'some-oauth-client' }),
    /direct_human_session_required/);
    assert.equal((await native('whimwren_headless_binding_confirmation_issue_v1',
      { label: 'x', days: 7, selected: readGlobal }, { ...fresh(userId), session_id: undefined })).error_code,
    'confirmation_token_session_id_required');
    // Every public RPC that makes the Native owner check is VOLATILE (PostgREST
    // runs STABLE RPCs read-only, and the check locks the account row).
    assert.deepEqual((await admin.query(`select p.proname from pg_proc p join pg_namespace n on n.oid=p.pronamespace
      where n.nspname='public' and p.provolatile<>'v' and p.prosrc like '%authorization_owner_v12%' order by 1`)).rows, []);

    // --- Step 1 validates the choice. ---
    const step1Error = async (input) => (await native('whimwren_headless_binding_confirmation_issue_v1', input)).error_code;
    assert.equal(await step1Error({ label: 'ci', days: 7, selected: [] }), 'explicit_nonempty_selection_required');
    assert.equal(await step1Error({ label: 'ci', days: 0, selected: readGlobal }), 'headless_binding_expiry_invalid');
    assert.equal(await step1Error({ label: 'ci', days: 91, selected: readGlobal }), 'headless_binding_expiry_invalid');
    assert.equal(await step1Error({ label: 'ci', days: 7.5, selected: readGlobal }), 'headless_binding_expiry_invalid');
    assert.equal(await step1Error({ label: 'ci', selected: readGlobal }), 'headless_binding_expiry_invalid');
    assert.equal(await step1Error({ label: '', days: 7, selected: readGlobal }), 'headless_binding_label_invalid');
    assert.equal(await step1Error({ label: 'a\nb', days: 7, selected: readGlobal }), 'headless_binding_label_invalid');
    assert.equal(await step1Error({ label: 'x'.repeat(81), days: 7, selected: readGlobal }), 'headless_binding_label_invalid');
    assert.equal(await step1Error({ label: 'ci', days: 7, selected: readGlobal, extra: 1 }), 'headless_binding_input_invalid');
    assert.equal(await step1Error({ label: 'ci', days: 7, selected: [{ resource_kind: 'scope',
      resource_id: `project:${otherProject}`, environment: 'canonical', actions: ['read'] }] }),
    'selection_exceeds_requested_or_owned_permissions');
    assert.equal(await step1Error({ label: 'ci', days: 7, selected: [{ resource_kind: 'scope',
      resource_id: 'global', environment: 'canonical', actions: ['read', 'admin'] }] }),
    'selection_exceeds_requested_or_owned_permissions');
    assert.equal(await step1Error({ label: 'ci', days: 7, selected: readGlobal, replaces_binding_id: uuid() }),
      'headless_binding_replace_target_invalid');

    // --- Issue a read-only Global Binding. ---
    const selected = [
      { resource_kind: 'scope', resource_id: 'global', environment: 'canonical', actions: ['read'] },
      { resource_kind: 'scope', resource_id: `project:${projectId}`, environment: 'canonical', actions: ['read', 'write'] },
    ];
    const { confirmation, result } = await issue({ label: 'CI reader', days: 30, selected });
    assert.equal(confirmation.confirmation_view.label, 'CI reader');
    assert.equal(confirmation.confirmation_view.days, 30);
    assert.deepEqual(confirmation.confirmation_view.scopes, ['context:read', 'context:write']);
    assert.equal(confirmation.confirmation_view.selected[1].name, 'Alpha');
    assert.equal(result.status, 'committed', JSON.stringify(result));
    assert.match(result.token, /^whimwren_bnd_[A-Za-z0-9_-]{43}$/);
    const binding = (await admin.query(`select b.*,a.issuance,a.request_id,a.expires_at auth_expires,a.client_id
      from public.whimwren_agent_bindings b join whimwren_private.authorizations_v12 a on a.binding_id=b.id where b.id=$1`,
    [result.binding_id])).rows[0];
    assert.equal(binding.token_hash, (await admin.query('select whimwren_private.credential_verifier_v2($1) v', [sha256(result.token)])).rows[0].v,
      'the Binding stores the verifier of sha256(token)');
    assert.equal(binding.vendor, 'Headless');
    assert.equal(binding.issuance, 'headless');
    assert.equal(binding.request_id, null);
    assert.equal(binding.client_id, 'whimwren-headless');
    assert.deepEqual(binding.scopes, ['context:read', 'context:write']);
    assert.deepEqual(binding.context_keys, ['global', `project:${projectId}`]);
    const days = (binding.auth_expires.getTime() - Date.now()) / 86400000;
    assert.ok(days > 29.9 && days <= 30, String(days));
    // The raw token is nowhere in the database.
    const dump = JSON.stringify((await admin.query(`select (select jsonb_agg(r) from public.whimwren_audit_receipts r) a,
      (select jsonb_agg(t) from whimwren_private.native_confirmation_tokens t) b,
      (select jsonb_agg(x) from whimwren_private.authorization_audit_v12 x) c`)).rows);
    assert.ok(!dump.includes(result.token));
    const receipt = (await admin.query('select * from public.whimwren_audit_receipts where id=$1', [result.receipt_id])).rows[0];
    assert.equal(receipt.metadata.receipt_kind, 'HEADLESS_BINDING_ISSUED');
    assert.equal(receipt.metadata.binding_id, result.binding_id);

    // Least privilege: exactly what was chosen.
    const tokenHash = sha256(result.token);
    assert.equal((await resolve(tokenHash, 'context:read', 'global')).rows[0].id, result.binding_id);
    assert.equal((await resolve(tokenHash, 'context:read', `project:${projectId}`)).rows[0].id, result.binding_id);
    await assert.rejects(() => resolve(tokenHash, 'context:write', 'global'), /binding_not_authorized|resource_action_not_authorized/);
    await assert.rejects(() => resolve(tokenHash, 'context:read', 'profile'), /binding_not_authorized|resource_action_not_authorized/);
    await assert.rejects(() => resolve(tokenHash, 'audit:read', 'global'), /binding_not_authorized|resource_action_not_authorized/);

    // The confirmation token is single use; a replay never shows the token again.
    const replay = await native('whimwren_headless_binding_issue_v1',
      { confirmation_token: confirmation.confirmation_token, view_digest: confirmation.view_digest });
    assert.deepEqual([replay.status, replay.replayed, replay.token], ['committed', true, null]);
    assert.equal((await admin.query("select count(*)::int n from public.whimwren_agent_bindings where vendor='Headless'")).rows[0].n, 1);

    // --- Step 2 binds to the session and the exact view. ---
    let pending = await native('whimwren_headless_binding_confirmation_issue_v1', { label: 'other session', days: 7, selected: readGlobal });
    let refused = await native('whimwren_headless_binding_issue_v1',
      { confirmation_token: pending.confirmation_token, view_digest: pending.view_digest }, fresh(userId, 'sess-other'));
    assert.equal(refused.error_code, 'confirmation_token_binding_mismatch');
    refused = await native('whimwren_headless_binding_issue_v1',
      { confirmation_token: pending.confirmation_token, view_digest: pending.view_digest });
    assert.equal(refused.error_code, 'confirmation_token_reused');
    pending = await native('whimwren_headless_binding_confirmation_issue_v1', { label: 'digest', days: 7, selected: readGlobal });
    refused = await native('whimwren_headless_binding_issue_v1',
      { confirmation_token: pending.confirmation_token, view_digest: '0'.repeat(64) });
    assert.equal(refused.error_code, 'confirmation_token_binding_mismatch');
    // Another user cannot use this user's confirmation token.
    pending = await native('whimwren_headless_binding_confirmation_issue_v1', { label: 'theft', days: 7, selected: readGlobal });
    refused = await native('whimwren_headless_binding_issue_v1',
      { confirmation_token: pending.confirmation_token, view_digest: pending.view_digest }, fresh(otherUser));
    assert.equal(refused.error_code, 'confirmation_token_invalid');

    // --- Listed, reduced and revoked by the existing OAuth connection management. ---
    const managed = await native('whimwren_authorization_manage_v12', { op: 'list' });
    const entry = managed.bindings.find((b) => b.binding_id === result.binding_id);
    assert.equal(entry.client_id, 'whimwren-headless');
    assert.equal(entry.active, true);
    const reduced = await native('whimwren_authorization_manage_v12', { op: 'reduce', binding_id: result.binding_id,
      base_version: 1, selection_format: 'sources_v1', exceptions: [],
      sources: entry.sources.map((source) => ({ source_id: source.source_id, base_version: source.version,
        action_cap: source.contributions.some((row) => row.resource_id === 'global') ? ['read'] : [] })) });
    assert.equal(reduced.version, 2);
    await assert.rejects(() => resolve(tokenHash, 'context:read', `project:${projectId}`), /resource_action_not_authorized/);

    // --- The headless list shows headless and legacy Bindings, with roles. ---
    let listed = await native('whimwren_headless_binding_list_v1', {});
    assert.deepEqual(listed.bindings.map((b) => [b.binding_id, b.kind]).sort(),
      [[result.binding_id, 'headless'], [legacyId, 'legacy']].sort());
    assert.ok(listed.eligible.some((e) => e.resource_id === `project:${projectId}`));
    assert.ok(!listed.eligible.some((e) => e.resource_id === `project:${otherProject}`));

    // --- Rotation of the legacy CI Binding, which holds the ci-admission role. ---
    // Marked as a resident node, the role starts 5 minutes later (C10, Task bb13efb5); the connection's node must be fit
    // to hold it (20261114120000).
    await fitNode(admin, { userId, bindingId: legacyId, projectId });
    const role = await native('whimwren_binding_role_confirmation_issue_v1',
      { binding_id: legacyId, role: 'ci-admission', enabled: true, purpose: 'resident-node' });
    assert.equal((await native('whimwren_binding_role_set_v1',
      { confirmation_token: role.confirmation_token, view_digest: role.view_digest })).status, 'committed');
    const markedRow = (await admin.query(`select effective_at,purpose from whimwren_private.binding_roles_v1
      where binding_id=$1 and role='ci-admission' and revoked_at is null`, [legacyId])).rows[0];
    assert.ok(markedRow.effective_at.getTime() > Date.now(), 'the marked row has not started yet');
    // --- A node's connection is not rotated from this page (Task 77208505). ---
    listed = await native('whimwren_headless_binding_list_v1', {});
    const useOf = (id) => listed.bindings.find((b) => b.binding_id === id).node_use;
    assert.equal(useOf(legacyId), 'ci');
    assert.equal(useOf(result.binding_id), null);
    assert.equal(await step1Error({ label: 'CI admission', days: 90, selected: readGlobal, replaces_binding_id: legacyId }),
      'headless_binding_replace_target_node_connection');
    // The hosted train executor's node row is the exception: its connection is still rotated here.
    await admin.query(`insert into whimwren_private.ci_train_executor_v1(user_id,project_id,node_id)
      select user_id,project_id,node_id from whimwren_private.ci_nodes_v1 where binding_id=$1
      on conflict (user_id,project_id) do update set node_id=excluded.node_id`, [legacyId]);
    listed = await native('whimwren_headless_binding_list_v1', {});
    assert.equal(useOf(legacyId), null);
    // The new Binding must hold each moving role's scope.
    assert.equal(await step1Error({ label: 'CI admission', days: 90, replaces_binding_id: legacyId,
      selected: [{ resource_kind: 'scope', resource_id: 'global', environment: 'canonical', actions: ['audit'] }] }),
    'headless_binding_role_scope_missing');
    const rotated = await issue({ label: 'CI admission', days: 90, selected: readGlobal, replaces_binding_id: legacyId });
    assert.deepEqual(rotated.confirmation.confirmation_view.replaces.roles, ['ci-admission']);
    assert.equal(rotated.result.status, 'committed', JSON.stringify(rotated.result));
    assert.deepEqual(rotated.result.replaced.roles_moved, ['ci-admission']);
    const roles = (await admin.query(`select binding_id,effective_at,purpose from whimwren_private.binding_roles_v1
      where role='ci-admission' and revoked_at is null`)).rows;
    assert.deepEqual(roles.map((r) => r.binding_id), [rotated.result.binding_id]);
    // The moved row keeps its start and purpose: a rotation never shortens the wait.
    assert.equal(roles[0].effective_at.getTime(), markedRow.effective_at.getTime());
    assert.equal(roles[0].purpose, 'resident-node');
    assert.equal((await admin.query(`select whimwren_private.binding_role_admits_v1(b,'ci-admission') ok
      from public.whimwren_agent_bindings b where b.id=$1`, [rotated.result.binding_id])).rows[0].ok, false);
    // The old token keeps working for the one-hour grace period; then the sweep revokes it.
    const retirement = (await admin.query(`select r.retire_at,r.replaced_by,b.revoked_at from whimwren_private.binding_retirements_v1 r
      join public.whimwren_agent_bindings b on b.id=r.binding_id where r.binding_id=$1`, [legacyId])).rows[0];
    const grace = (retirement.retire_at.getTime() - Date.now()) / 60000;
    assert.ok(grace > 59 && grace <= 60, String(grace));
    assert.equal(retirement.replaced_by, rotated.result.binding_id);
    assert.equal(retirement.revoked_at, null);
    assert.equal((await resolve(legacyToken, 'context:read', 'global')).rows[0].id, legacyId);
    assert.equal((await admin.query('select whimwren_private.binding_expiry_sweep_v1() n')).rows[0].n, 0, 'not due yet');
    // 任务 a1710ee1：清扫每 10 分钟才跑一次，判存活与存储连接查询必须自己读到期时间。
    const live = async (id) => (await admin.query(
      'select whimwren_private.binding_live_v1(b) v from public.whimwren_agent_bindings b where b.id=$1', [id])).rows[0].v;
    const connections = (hash) => admin.query('select public.whimwren_storage_connections_v1($1) v', [hash]);
    assert.equal(await live(legacyId), true);
    await connections(legacyToken);
    await admin.query("update whimwren_private.binding_retirements_v1 set retire_at=now()-interval '1 second' where binding_id=$1", [legacyId]);
    assert.equal(await live(legacyId), false, '宽限期过了、清扫还没跑');
    await assert.rejects(() => connections(legacyToken), /storage_connections_denied/);
    assert.equal((await admin.query('select whimwren_private.binding_expiry_sweep_v1() n')).rows[0].n, 1);
    await assert.rejects(() => resolve(legacyToken, 'context:read', 'global'), /binding_not_authorized/);
    // A replaced or expired Binding cannot be replaced again.
    assert.equal(await step1Error({ label: 'again', days: 7, selected: readGlobal, replaces_binding_id: legacyId }),
      'headless_binding_replace_target_invalid');

    // A rotation confirmed against a Binding that changed in between is stale.
    const sourceState = (await native('whimwren_authorization_manage_v12', { op: 'list' })).bindings.find((row) => row.binding_id === result.binding_id);
    pending = await native('whimwren_headless_binding_confirmation_issue_v1',
      { label: 'stale', days: 7, selected: [], replaces_binding_id: result.binding_id, selection_format: 'sources_v1',
        sources: sourceState.sources.map((s) => ({ source_id: s.source_id, base_version: s.version, action_cap: s.actions })),
        exceptions: sourceState.overrides.map((o) => ({ override_id: o.override_id, base_version: o.version })) });
    await native('whimwren_authorization_manage_v12', { op: 'revoke', binding_id: result.binding_id, base_version: 2 });
    refused = await native('whimwren_headless_binding_issue_v1',
      { confirmation_token: pending.confirmation_token, view_digest: pending.view_digest });
    assert.equal(refused.error_code, 'headless_binding_replace_target_invalid');
    assert.equal((await admin.query('select consume_outcome from whimwren_private.native_confirmation_tokens where id=$1',
      [pending.token_id])).rows[0].consume_outcome, 'rejected');
    await assert.rejects(() => resolve(tokenHash, 'context:read', 'global'), /binding_not_authorized/);

    // --- Expiry: the resolvers refuse at once; the sweep revokes for every other path. ---
    const rotatedHash = sha256(rotated.result.token);
    assert.equal(await live(rotated.result.binding_id), true);
    await connections(rotatedHash);
    await admin.query("update whimwren_private.authorizations_v12 set expires_at=now()-interval '1 second' where binding_id=$1",
      [rotated.result.binding_id]);
    await assert.rejects(() => resolve(rotatedHash, 'context:read', 'global'), /authorization_revoked_or_expired/);
    assert.equal(await live(rotated.result.binding_id), false, '授权已到期、清扫还没跑');
    await assert.rejects(() => connections(rotatedHash), /storage_connections_denied/);
    const swept = (await admin.query('select whimwren_private.binding_expiry_sweep_v1() n')).rows[0].n;
    assert.equal(swept, 1);
    const revoked = (await admin.query(`select b.id,b.revoked_at is not null b_revoked,a.revoked_at is not null a_revoked
      from public.whimwren_agent_bindings b left join whimwren_private.authorizations_v12 a on a.binding_id=b.id
      where b.id = any($1) order by b.id`, [[legacyId, rotated.result.binding_id]])).rows;
    assert.deepEqual(revoked.map((r) => r.b_revoked), [true, true]);
    assert.equal(revoked.find((r) => r.id === rotated.result.binding_id).a_revoked, true);
    assert.equal((await admin.query('select whimwren_private.binding_expiry_sweep_v1() n')).rows[0].n, 0);
    // OAuth Bindings and legacy Bindings never replaced are not swept.
    const untouchedHash = hex();
    const untouched = (await admin.query(`insert into public.whimwren_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys)
      values($1,'Other','untouched',$2,array['context:read'],array['*']) returning id`, [userId, untouchedHash])).rows[0].id;
    const oauthLike = (await admin.query(`insert into public.whimwren_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys)
      values($1,'OAuth','expired oauth',$2,array['context:read'],array['global']) returning id`, [userId, hex()])).rows[0].id;
    const issuer = hex();
    await admin.query("insert into whimwren_private.authorization_issuers_v12(token_hash,resource,name) values($1,'https://whimwren.test/mcp','t')", [issuer]);
    const requestId = (await admin.query(`insert into whimwren_private.authorization_requests_v12(owner_id,issuer_hash,request_digest,client_id,client_name,
      redirect_uri,resource,requested_scopes,eligible,status) values($1,$2,$3,'c','c','https://x','https://whimwren.test/mcp',array['context:read'],'[]','approved')
      returning id`, [userId, issuer, hex()])).rows[0].id;
    await admin.query(`insert into whimwren_private.authorizations_v12(binding_id,request_id,owner_id,client_id,client_name,resource,expires_at)
      values($1,$2,$3,'c','c','https://whimwren.test/mcp',now()-interval '1 day')`, [oauthLike, requestId, userId]);
    assert.equal((await admin.query('select whimwren_private.binding_expiry_sweep_v1() n')).rows[0].n, 0);
    assert.deepEqual((await admin.query('select revoked_at from public.whimwren_agent_bindings where id = any($1)',
      [[untouched, oauthLike]])).rows.map((r) => r.revoked_at), [null, null]);
    listed = await native('whimwren_headless_binding_list_v1', {});
    assert.deepEqual(listed.bindings.map((b) => b.binding_id), [untouched]);

    // --- A legacy Binding is revoked from the connections page; its roles stay locked (re-review 4, M1). ---
    const revokeLegacy = (input, claims) => native('whimwren_headless_binding_revoke_v1', input, claims);
    await assert.rejects(() => revokeLegacy({ binding_id: untouched }, { ...fresh(userId), client_id: 'some-oauth-client' }),
      /direct_human_session_required/);
    for (const input of [{}, { binding_id: 'nope' }, { binding_id: untouched, extra: 1 }, { binding_id: 7 }]) {
      await assert.rejects(() => revokeLegacy(input), /headless_binding_input_invalid/, JSON.stringify(input));
    }
    // Only the Owner's own, live, legacy Bindings: OAuth and headless ones go through manage_v12.
    await assert.rejects(() => revokeLegacy({ binding_id: untouched }, fresh(otherUser)), /headless_binding_revoke_target_invalid/);
    await assert.rejects(() => revokeLegacy({ binding_id: oauthLike }), /headless_binding_revoke_target_invalid/);
    await assert.rejects(() => revokeLegacy({ binding_id: rotated.result.binding_id }), /headless_binding_revoke_target_invalid/);
    await assert.rejects(() => revokeLegacy({ binding_id: legacyId }), /headless_binding_revoke_target_invalid/);
    const untouchedRole = await native('whimwren_binding_role_confirmation_issue_v1',
      { binding_id: untouched, role: 'ci-admission', enabled: true, purpose: 'other' });
    assert.equal((await native('whimwren_binding_role_set_v1',
      { confirmation_token: untouchedRole.confirmation_token, view_digest: untouchedRole.view_digest })).status, 'committed');
    assert.equal((await resolve(untouchedHash, 'context:read', 'global')).rows[0].id, untouched);
    const legacyRevoked = await revokeLegacy({ binding_id: untouched });
    assert.equal(legacyRevoked.status, 'committed', JSON.stringify(legacyRevoked));
    assert.deepEqual(legacyRevoked.roles_kept, ['ci-admission']);
    assert.equal(legacyRevoked.roles_ended, undefined);
    await assert.rejects(() => resolve(untouchedHash, 'context:read', 'global'), /binding_not_authorized/);
    // The role row stays, so the role stays locked: no other Binding of the
    // Owner is admitted for it until the Owner marks a live one or ends it.
    assert.equal((await admin.query(`select count(*)::int n from whimwren_private.binding_roles_v1
      where binding_id=$1 and revoked_at is null`, [untouched])).rows[0].n, 1);
    assert.equal((await admin.query(`select whimwren_private.binding_role_admits_v1(b,'ci-admission') ok
      from public.whimwren_agent_bindings b where b.id=$1`, [oauthLike])).rows[0].ok, false);
    const legacyReceipt = (await admin.query('select * from public.whimwren_audit_receipts where id=$1', [legacyRevoked.receipt_id])).rows[0];
    assert.equal(legacyReceipt.metadata.receipt_kind, 'LEGACY_BINDING_REVOKED');
    assert.equal(legacyReceipt.metadata.binding_id, untouched);
    assert.deepEqual(legacyReceipt.metadata.roles_kept, ['ci-admission']);
    assert.equal(legacyReceipt.metadata.principal, 'native_account_session');
    assert.equal((await admin.query(`select count(*)::int n from whimwren_private.authorization_audit_v12
      where binding_id=$1 and operation='legacy_revoke'`, [untouched])).rows[0].n, 1);
    await assert.rejects(() => revokeLegacy({ binding_id: untouched }), /headless_binding_revoke_target_invalid/);
    assert.deepEqual((await native('whimwren_headless_binding_list_v1', {})).bindings, []);

    // --- Limit: at most 50 live headless Bindings per Owner. ---
    for (let i = 0; i < 50; i++) {
      const id = (await admin.query(`insert into public.whimwren_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys)
        values($1,'Headless',$2,$3,array['context:read'],array['global']) returning id`, [userId, `bulk ${i}`, hex()])).rows[0].id;
      await admin.query(`insert into whimwren_private.authorizations_v12(binding_id,request_id,owner_id,client_id,client_name,resource,expires_at,issuance)
        values($1,null,$2,'whimwren-headless','bulk','whimwren:headless',now()+interval '1 day','headless')`, [id, userId]);
    }
    assert.equal(await step1Error({ label: 'one too many', days: 7, selected: readGlobal }), 'headless_binding_limit_reached');

    // --- 20261224232000 revokes the listed unused Bindings, and leaves one that is in use again alone. ---
    const revokeSql = await fs.readFile(path.join(root, 'supabase/migrations/20261224232000_whimwren_revoke_unused_legacy_bindings_v1.sql'), 'utf8');
    const revokeIds = [...revokeSql.matchAll(/'([0-9a-f-]{36})'/g)].map((m) => m[1]);
    assert.equal(new Set(revokeIds).size, 14);
    const [unused, busy, notListed] = (await admin.query(`select id::text from public.whimwren_agent_bindings
      where agent_name in ('bulk 0','bulk 1','bulk 2') order by agent_name`)).rows.map((r) => r.id);
    await admin.query(`insert into public.whimwren_audit_receipts(user_id,binding_id,context_key,operation,object_type,created_at)
      values($1,$2,'global','ci_admission_failover_alert','agent_binding',now()),($1,$3,'global','work_claim','work_claim',now())`,
    [userId, unused, busy]);
    const rewritten = revokeSql.replace(revokeIds[0], unused).replace(revokeIds[1], busy);
    const revokeState = async () => (await admin.query(`select b.id::text, b.revoked_at is not null gone, a.revoked_at is not null auth_gone,
        a.version::int v, (select count(*)::int from public.whimwren_audit_receipts r where r.binding_id=b.id and r.operation='authorization_revoke') receipts,
        (select count(*)::int from whimwren_private.authorization_audit_v12 l where l.binding_id=b.id and l.operation='revoke') audits
      from public.whimwren_agent_bindings b join whimwren_private.authorizations_v12 a on a.binding_id=b.id where b.id=any($1)`,
    [[unused, busy, notListed]])).rows.reduce((all, { id, ...row }) => ({ ...all, [id]: row }), {});
    const before = await revokeState();
    const untouchedRow = (id) => ({ ...before[id] });
    await admin.query(rewritten);
    const revokedRow = { gone: true, auth_gone: true, v: before[unused].v + 1, receipts: 1, audits: 1 };
    assert.deepEqual(await revokeState(), { [unused]: revokedRow, [busy]: untouchedRow(busy), [notListed]: untouchedRow(notListed) });
    await admin.query(rewritten);
    assert.deepEqual((await revokeState())[unused], revokedRow, 'a second run changes nothing');

    // --- 20261225031000 revokes one replaced Binding: only when the replacement can sign and the old one is idle. ---
    const replacedSql = await fs.readFile(path.join(root, 'supabase/migrations/20261225031000_whimwren_revoke_replaced_claude_binding_v1.sql'), 'utf8');
    const replacedIds = [...new Set([...replacedSql.matchAll(/'([0-9a-f-]{36})'/g)].map((m) => m[1]))];
    assert.equal(replacedIds.length, 2);
    const [replaced, replacement, claimed] = (await admin.query(`select id::text from public.whimwren_agent_bindings
      where agent_name in ('bulk 3','bulk 4','bulk 5') order by agent_name`)).rows.map((r) => r.id);
    const replacedRun = (oldId) => admin.query(replacedSql.replaceAll(replacedIds[0], oldId).replaceAll(replacedIds[1], replacement));
    const gone = async (id) => (await admin.query(`select b.revoked_at is not null gone, a.revoked_at is not null auth_gone, a.version::int v,
        (select count(*)::int from public.whimwren_audit_receipts r where r.binding_id=b.id and r.operation='authorization_revoke') receipts,
        (select count(*)::int from whimwren_private.authorization_audit_v12 l where l.binding_id=b.id and l.operation='revoke') audits
      from public.whimwren_agent_bindings b join whimwren_private.authorizations_v12 a on a.binding_id=b.id where b.id=$1`, [id])).rows[0];
    const kept = await gone(replaced);
    assert.equal(kept.gone, false);
    await replacedRun(replaced);
    assert.deepEqual(await gone(replaced), kept, 'left alone while the replacement has no signing key');
    // Only the row's presence matters here, not how a key is registered.
    await admin.query('set session_replication_role=replica');
    await admin.query(`insert into whimwren_private.script_identity_v1(anchor_binding_id,user_id,public_jwk,thumbprint,scopes,grant_id,receipt_id,registered_at)
      values($1,$2,$3::jsonb,whimwren_private.script_identity_thumbprint_v1($3::jsonb),array['context:read'],gen_random_uuid(),gen_random_uuid(),now())`,
    [replacement, userId, JSON.stringify(crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ format: 'jwk' }))]);
    await admin.query('set session_replication_role=origin');
    await admin.query(`insert into public.whimwren_audit_receipts(user_id,binding_id,context_key,operation,object_type,created_at)
      values($1,$2,'global','work_claim','work_claim','2026-12-25 12:00:00+00')`, [userId, claimed]);
    await replacedRun(claimed);
    assert.equal((await gone(claimed)).gone, false, 'left alone when it was used after the review');
    await replacedRun(replaced);
    const replacedRow = { gone: true, auth_gone: true, v: kept.v + 1, receipts: 1, audits: 1 };
    assert.deepEqual(await gone(replaced), replacedRow);
    await replacedRun(replaced);
    assert.deepEqual(await gone(replaced), replacedRow, 'a second run changes nothing');
    assert.equal((await gone(replacement)).gone, false);

    // --- The release step's replacement for an old-prefix projection builder resolves like the one it replaces. ---
    const oldBuilder = (await admin.query(`insert into public.whimwren_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys,created_at)
      values($1,'system','builder',$2,array['context:read'],array['*'],'2026-09-22') returning id`, [userId, hex()])).rows[0].id;
    await admin.query(`insert into whimwren_private.projection_builder_grants(binding_id,user_id,target_scope,projection_key,granted_by)
      values($1,$2,'global','global.__aggregate__','test')`, [oldBuilder, userId]);
    await admin.query(`update whimwren_private.raw_binding_grants_v1 set context_key='global', actions=array['read'] where binding_id=$1`, [oldBuilder]);
    // Without the fixture's own grant, so the step has to copy it.
    await admin.query('alter table public.whimwren_agent_bindings disable trigger test_raw_binding_grant_v1');
    const builderState = async () => (await admin.query(buildProjectionBuilderStateSql())).find((r) => r.rows?.length).rows[0].json_build_object;
    assert.deepEqual(JSON.parse(await builderState()), { old: [oldBuilder], refreshed: false });
    const builderProof = proofOf(`whimwren_bnd_${crypto.randomBytes(32).toString('base64url')}`);
    const newBuilder = (await admin.query(buildProjectionBuilderRegisterSql({ oldId: oldBuilder, verifier: verifierOf(builderProof) })))
      .find((r) => r.rows?.length).rows[0].binding_id;
    await admin.query('alter table public.whimwren_agent_bindings enable trigger test_raw_binding_grant_v1');
    assert.equal((await admin.query(`select (whimwren_private.projection_refresh_builder_binding($1,'global.__aggregate__')).id`,
      [builderProof])).rows[0].id, newBuilder);
    assert.deepEqual((await admin.query('select context_key, actions from whimwren_private.raw_binding_grants_v1 where binding_id=$1',
      [newBuilder])).rows, [{ context_key: 'global', actions: ['read'] }]);
    await admin.query(`insert into whimwren_private.projection_refresh_attempts(user_id,target_scope,projection_key,target_invalidation_revision,
        attempt_number,lease_id,builder_binding_id,source_vector_digest,outcome)
      values($1,'global','global.__aggregate__',1,1,gen_random_uuid(),$2,repeat('a',64),'RUNNING')`, [userId, newBuilder]);
    assert.equal(JSON.parse(await builderState()).refreshed, true);

    // --- 20261225231000 revokes the old builder: only when it is idle and the new one has refreshed every projection it had. ---
    const builderSql = await fs.readFile(path.join(root, 'supabase/migrations/20261225231000_whimwren_revoke_replaced_projection_builder_v1.sql'), 'utf8');
    const builderIds = [...new Set([...builderSql.matchAll(/'([0-9a-f-]{36})'/g)].map((m) => m[1]))];
    assert.equal(builderIds.length, 2);
    const builderRun = () => admin.query(builderSql.replaceAll(builderIds[0], oldBuilder).replaceAll(builderIds[1], newBuilder));
    const builderRow = async (id) => (await admin.query(`select b.revoked_at is not null gone,
        (select bool_or(g.active) from whimwren_private.projection_builder_grants g where g.binding_id=b.id) active,
        (select count(*)::int from public.whimwren_audit_receipts r where r.binding_id=b.id and r.operation='authorization_revoke') receipts
      from public.whimwren_agent_bindings b where b.id=$1`, [id])).rows[0];
    const builderKept = { gone: false, active: true, receipts: 0 };
    await builderRun();
    assert.deepEqual(await builderRow(oldBuilder), builderKept, 'left alone while the replacement has not finished a refresh');
    await admin.query(`update whimwren_private.projection_refresh_attempts set outcome='SUCCEEDED' where builder_binding_id=$1`, [newBuilder]);
    const late = (await admin.query(`insert into public.whimwren_audit_receipts(user_id,binding_id,context_key,operation,object_type,created_at)
      values($1,$2,'global','projection_rebuild','projection','2026-12-25 13:00:00+00') returning id`, [userId, oldBuilder])).rows[0].id;
    await builderRun();
    assert.deepEqual(await builderRow(oldBuilder), builderKept, 'left alone when it was used after the review');
    await admin.query('set session_replication_role=replica');
    await admin.query('delete from public.whimwren_audit_receipts where id=$1', [late]);
    await admin.query('set session_replication_role=origin');
    for (let run = 0; run < 2; run += 1) {
      await builderRun();
      assert.deepEqual(await builderRow(oldBuilder), { gone: true, active: false, receipts: 1 });
      assert.deepEqual(await builderRow(newBuilder), builderKept);
    }
    assert.deepEqual(JSON.parse(await builderState()), { old: [], refreshed: true });

    // --- 20261225234000 revokes two builders that were never used: each only while it stays unused and the current one refreshes. ---
    const unusedSql = await fs.readFile(path.join(root, 'supabase/migrations/20261225234000_whimwren_revoke_unused_projection_builders_v1.sql'), 'utf8');
    const unusedIds = [...new Set([...unusedSql.matchAll(/'([0-9a-f-]{36})'/g)].map((m) => m[1]))];
    assert.equal(unusedIds.length, 3);
    const unusedBuilders = [];
    for (let n = 0; n < 2; n += 1) {
      unusedBuilders.push((await admin.query(`insert into public.whimwren_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys)
        values($1,'system','builder',$2,array['context:read'],array['*']) returning id`, [userId, hex()])).rows[0].id);
      await admin.query(`insert into whimwren_private.projection_builder_grants(binding_id,user_id,target_scope,projection_key,granted_by)
        values($1,$2,'global','global.__aggregate__','test')`, [unusedBuilders[n], userId]);
    }
    const unusedRun = () => admin.query([...unusedBuilders, newBuilder].reduce((sql, id, n) => sql.replaceAll(unusedIds[n], id), unusedSql));
    await admin.query(`update whimwren_private.projection_refresh_attempts set outcome='RETRYABLE_FAILURE' where builder_binding_id=$1`, [newBuilder]);
    await unusedRun();
    for (const id of unusedBuilders) assert.deepEqual(await builderRow(id), builderKept, 'left alone while the current builder has not finished a refresh');
    await admin.query(`update whimwren_private.projection_refresh_attempts set outcome='SUCCEEDED' where builder_binding_id=$1`, [newBuilder]);
    await admin.query(`insert into public.whimwren_audit_receipts(user_id,binding_id,context_key,operation,object_type)
      values($1,$2,'global','projection_rebuild','projection')`, [userId, unusedBuilders[1]]);
    for (let run = 0; run < 2; run += 1) {
      await unusedRun();
      assert.deepEqual(await builderRow(unusedBuilders[0]), { gone: true, active: false, receipts: 1 });
      assert.deepEqual(await builderRow(unusedBuilders[1]), builderKept, 'left alone once it has been used');
      assert.deepEqual(await builderRow(newBuilder), builderKept);
    }

    // --- The table keeps OAuth authorizations tied to their request. ---
    await assert.rejects(() => admin.query(`insert into whimwren_private.authorizations_v12
      (binding_id,request_id,owner_id,client_id,client_name,resource,expires_at)
      values($1,null,$2,'c','c','https://x',now()+interval '1 day')`, [untouched, userId]), /authorizations_v12_issuance_request/);

    // --- 任务 a1710ee1：匿名与网关角色能调、自己按令牌查 Binding 却不看到期的函数，只有写明理由的这几个。 ---
    const direct = (await admin.query(`select p.proname,p.prosrc from pg_proc p
      where (has_function_privilege('anon',p.oid,'execute') or has_function_privilege('whimwren_worker_gateway',p.oid,'execute'))
        and p.prosrc ~* 'agent_bindings'
        and p.prosrc ~* 'token_hash\s*=\s*(any[(]whimwren_private[.]credential_verifiers_v2|whimwren_private\.credential_verifier_v1|p_token_hash)' order by 1`)).rows;
    assert.ok(direct.length >= 5, '枚举条件失效');
    const open = direct.filter((r) => !/binding_live_v1|resolve_binding|storage_binding_v1|expires_at/i.test(r.prosrc))
      .map((r) => r.proname);
    assert.deepEqual(open, [
      // 只做转发，下游 development_execute_v14 一路读授权与到期时间。
      'whimwren_development_call_v14',
      // 只按连接选择锁与版本分支，随后进入的存储命令各自经 storage_binding_v1 复核。
      'whimwren_storage_jobs_router_v2',
    ]);
  } finally {
    for (const client of clients.reverse()) await client.end().catch(() => {});
    await stopCluster(server);
    await removeTestDirectory(directory);
  }
});
