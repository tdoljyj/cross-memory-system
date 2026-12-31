import { stopCluster, removeTestDirectory, EPHEMERAL_POSTGRES_FLAGS, EPHEMERAL_INITDB_FLAGS, startCluster } from './cluster-cleanup.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { newCluster } from './pg-cluster-fixture.mjs';
import { allowRawTestBindings } from './raw-binding-grants-fixture.mjs';
import { allowTestIssuerCredentials } from './issuer-credentials-fixture.mjs';
import { setWorkerGatewayCaller, workerGatewayRpc } from './worker-gateway-caller-fixture.mjs';

// Project operations the Owner asked for (migration 20261226010000; Task 96b52978).
// Five reversible operations run with a real write permission on the Project plus the Owner's words;
// a connection never merges by itself: it registers project.merge and the Owner approves it once on the
// confirmation page, which merges in the same transaction. No connection keeps any project management
// permission before or after.

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const uuid = () => crypto.randomUUID();
const proof = () => crypto.randomBytes(32).toString('hex');
const sha = (value) => crypto.createHash('sha256').update(value).digest('hex');
const WORDS = 'Owner: rename Sample Alpha, then tidy it up.';

test('owner-declared project operations and owner-confirmed merge', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'whimwren-project-owner-ops-'));
  const server = newCluster({ databaseDir: directory, user: 'postgres', password: proof(),
    persistent: false, initdbFlags: [...EPHEMERAL_INITDB_FLAGS], postgresFlags: [...EPHEMERAL_POSTGRES_FLAGS],
    onLog() {}, onError(message) { process.stderr.write(`${message}\n`); } });
  const clients = [];
  try {
    await startCluster(server);
    async function connect(role = null) {
      const db = server.getPgClient(); clients.push(db); await db.connect();
      if (role) await db.query(`set role ${role}`);
      return db;
    }
    const admin = await connect();
    await admin.query(`create role anon nologin; create role authenticated nologin;
      create role service_role nologin bypassrls; create role authenticator nologin noinherit;
      create schema auth; create schema extensions; create extension pgcrypto with schema extensions;
      create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz,banned_until timestamptz,deleted_at timestamptz);
      create table auth.sessions(id uuid primary key,user_id uuid references auth.users(id),not_after timestamptz);
      create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
      create function auth.jwt() returns jsonb language sql stable as $$select coalesce(nullif(current_setting('request.jwt.claims',true),''),'{}')::jsonb$$;
      grant usage on schema auth,extensions to anon,authenticated,service_role;
      grant execute on function auth.uid(),auth.jwt() to anon,authenticated,service_role;`);
    const migrations = (await fs.readdir(path.join(root, 'supabase/migrations'))).filter((n) => n.endsWith('.sql')).sort();
    for (const name of migrations) {
      try { await admin.query(await fs.readFile(path.join(root, 'supabase/migrations', name), 'utf8')); }
      catch (error) { throw new Error(`Migration ${name}: ${error.message}`, { cause: error }); }
    }
    await allowRawTestBindings(admin); await allowTestIssuerCredentials(admin);

    const owner = uuid();
    const other = uuid();
    await admin.query("insert into auth.users(id,email,email_confirmed_at) values($1,'owner-ops@example.invalid',now()),($2,'owner-ops-other@example.invalid',now())", [owner, other]);
    const dbNow = (await admin.query("select extract(epoch from now())::bigint epoch, now()+interval '1 day' expires")).rows[0];
    async function ownerClient(sub) {
      const db = await connect('authenticated');
      await db.query("select set_config('request.jwt.claim.sub',$1,false),set_config('request.jwt.claims',$2,false)", [sub,
        JSON.stringify({ sub, role: 'authenticated', session_id: `owner-ops-${sub}`, aal: 'aal1',
          amr: [{ method: 'password', timestamp: Number(dbNow.epoch) - 30 }] })]);
      return db;
    }
    const human = await ownerClient(owner);
    const second = await ownerClient(owner);
    const stranger = await ownerClient(other);
    const gateway = await connect(); await setWorkerGatewayCaller(gateway);
    const resource = 'https://owner-ops.example.invalid/mcp'; const issuer = proof();
    await admin.query("insert into whimwren_private.authorization_issuers_v12(token_hash,resource,name) values($1,$2,'Owner ops fixture')", [issuer, resource]);

    const committed = (result) => { assert.equal(result.status, 'committed', JSON.stringify(result)); return result; };
    const native = async (name, input, db = human) => (await db.query(`select public.${name}($1) v`, [input])).rows[0].v;
    const userMutate = async (input, db = human) => (await db.query('select public.whimwren_user_project_mutate_v2($1::jsonb,$2) v',
      [JSON.stringify(input), sha(JSON.stringify(input))])).rows[0].v;
    async function nativeProject(name, db = human) {
      const input = { operation: 'create', canonical_project_id: uuid(), project_schema_version: 2, base_version: null,
        idempotency_key: uuid(), mutation: { name, progress_status: 'not_started', aliases: [] },
        recognition: { source: 'v2_explicit_create', reason: 'Fixture.' } };
      committed(await userMutate(input, db));
      return input.canonical_project_id;
    }
    const scope = (resource_id, actions) => ({ resource_kind: 'scope', resource_id, environment: 'canonical', actions });
    async function authorize(selected, requested = ['context:read', 'context:write', 'audit:read']) {
      const request = (await human.query('select public.whimwren_authorization_prepare_v12($1,$2::jsonb) v', [issuer, JSON.stringify({
        request_digest: proof(), client_id: uuid(), client_name: 'Owner ops fixture', redirect_uri: 'https://client.invalid/cb',
        resource, requested_scopes: requested })])).rows[0].v;
      const token = proof();
      const result = (await human.query('select public.whimwren_authorization_approve_v12($1,$2,$3,$4::jsonb,$5,$6) v',
        [issuer, request.request_id, request.version, JSON.stringify(selected), token, dbNow.expires.toISOString()])).rows[0].v;
      assert.ok(result.binding_id, JSON.stringify(result));
      return { id: result.binding_id, token };
    }
    const writeOn = (...ids) => authorize(ids.map((id) => scope(`project:${id}`, ['read', 'write'])));
    async function legacyConnection(contextKeys) {
      const token = proof();
      const { rows } = await admin.query(`insert into public.whimwren_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys)
        values($1,'synthetic','Legacy manager',$2,array['context:read','context:write'],$3) returning id`, [owner, token, contextKeys]);
      return { id: rows[0].id, token };
    }

    const project = async (id) => (await admin.query(`select name,aliases,progress_status,lifecycle_status,merged_into_project_id,
      (dismissed_at is not null) dismissed,version::int from public.whimwren_projects where id=$1`, [id])).rows[0];
    // Everything a refused or trial operation must leave alone.
    const world = async () => (await admin.query(`select
      (select jsonb_agg(to_jsonb(p) order by p.id) from public.whimwren_projects p) projects,
      (select count(*)::int from public.whimwren_context_events) events,
      (select count(*)::int from public.whimwren_audit_receipts where operation_family='project_mutation_v2') receipts`)).rows[0];
    const permissions = async (connection) => (await admin.query(`select
      (select version::int from whimwren_private.authorizations_v12 where binding_id=$1) version,
      (select jsonb_agg(jsonb_build_object('id',resource_id,'actions',actions) order by resource_id)
        from whimwren_private.authorization_entries_v12 where binding_id=$1) entries,
      (select to_jsonb(context_keys) from public.whimwren_agent_bindings where id=$1) keys,
      (select to_jsonb(scopes) from public.whimwren_agent_bindings where id=$1) scopes`, [connection.id])).rows[0];

    const mutate = (connection, input) => workerGatewayRpc(gateway, 'whimwren_project_mutate_v2', connection.token, input);
    const op = (operation, id, base_version, extra = {}) => ({ operation, canonical_project_id: id, project_schema_version: 2,
      base_version, idempotency_key: uuid(), mutation: {}, user_confirmed: true, owner_instruction: WORDS, ...extra });
    async function refused(connection, input, code) {
      const before = await world();
      const result = await mutate(connection, input);
      assert.equal(result.status, 'rejected', JSON.stringify(result));
      assert.equal(result.error_code, code, JSON.stringify(result));
      assert.deepEqual(await world(), before);
      return result;
    }
    const summaryOf = async (receipt_id) => (await admin.query(
      'select change_summary from public.whimwren_context_events where receipt_id=$1', [receipt_id])).rows.map((r) => r.change_summary);

    const ownerRequest = (connection, input) => workerGatewayRpc(gateway, 'whimwren_owner_request_v1', connection.token, input);
    const pair = (source, sourceVersion, target, targetVersion) => `project-merge:${source}/${sourceVersion}/${target}/${targetVersion}`;
    const mergeInput = (target, resources, extra = {}) => ({ scope: `project:${target}`, action: 'project.merge', resources,
      idempotency_key: uuid(), ...extra });
    const requestRow = async (id) => (await admin.query('select status,grant_id from whimwren_private.owner_requests_v1 where id=$1', [id])).rows[0];
    const grantCount = async () => Number((await admin.query("select count(*) n from whimwren_private.owner_grants_v1 where action='project.merge'")).rows[0].n);
    async function pending(connection, input) {
      const result = committed(await ownerRequest(connection, input));
      assert.equal(result.request.status, 'pending', JSON.stringify(result));
      return result.request;
    }
    async function issue(request, db = human) {
      const issued = await native('whimwren_owner_grant_confirmation_issue_v1', { request_id: request.request_id, choice: 'once' }, db);
      assert.equal(issued.status, 'issued', JSON.stringify(issued));
      return issued;
    }
    const approve = (issued, db = human) => native('whimwren_owner_grant_v1',
      { confirmation_token: issued.confirmation_token, view_digest: issued.view_digest }, db);
    async function failedApproval(issued, request, pattern) {
      const before = await world();
      const grants = await grantCount();
      const result = await approve(issued);
      assert.notEqual(result.status, 'committed', JSON.stringify(result));
      assert.match(String(result.error_code), pattern, JSON.stringify(result));
      assert.deepEqual(await world(), before);
      assert.equal(await grantCount(), grants);
      assert.deepEqual(await requestRow(request.request_id), { status: 'pending', grant_id: null });
    }

    const A = await nativeProject('Sample Alpha');
    const B = await nativeProject('Sample Beta');
    const foreign = await nativeProject('Sample Foreign', stranger);
    const onA = await writeOn(A);
    const readB = await authorize([scope(`project:${A}`, ['read', 'write']), scope(`project:${B}`, ['read'])]);

    await t.test('1. write on one Project renames, completes, restores, archives, deletes and restores it', async () => {
      const before = await permissions(onA);
      const steps = [
        ['update', 1, { mutation: { name: 'Sample Atlas' } }],
        ['complete', 2, {}], ['restore', 3, {}], ['archive', 4, {}], ['restore', 5, {}],
        ['delete', 6, { expected_name: 'Sample Atlas' }], ['restore', 7, {}],
      ];
      for (const [operation, version, extra] of steps) {
        const input = op(operation, A, version, extra);
        const result = committed(await mutate(onA, input));
        assert.equal((await project(A)).version, version + 1, operation);
        assert.deepEqual(await summaryOf(result.receipt_id),
          [[{ field: 'owner_instruction', text: WORDS, declared_by: 'connection' }]], operation);
        // Replaying the same key returns the original receipt, even after the name or state moved on.
        const world1 = await world();
        const again = committed(await mutate(onA, input));
        assert.equal(again.replayed, true, operation);
        assert.equal(again.receipt_id, result.receipt_id);
        assert.deepEqual(await world(), world1);
        const conflict = await mutate(onA, { ...input, owner_instruction: 'Different words.' });
        assert.equal(conflict.error_code, 'IDEMPOTENCY_KEY_CONFLICT', JSON.stringify(conflict));
      }
      const row = await project(A);
      assert.deepEqual([row.name, row.dismissed, row.progress_status, row.version], ['Sample Atlas', false, 'active', 8]);
      assert.ok(row.aliases.includes('Sample Alpha'), JSON.stringify(row.aliases));
      assert.deepEqual(await permissions(onA), before);
    });

    await t.test('2. a missing or loose declaration is refused and the same key then works', async () => {
      const version = (await project(A)).version;
      for (const extra of [
        { user_confirmed: undefined }, { user_confirmed: 'true' }, { user_confirmed: 1 }, { user_confirmed: false },
        { user_confirmed: null }, { owner_instruction: undefined }, { owner_instruction: '' },
        { owner_instruction: ' \n\t ' }, { owner_instruction: true }, { owner_instruction: ['x'] },
        { owner_instruction: 'x'.repeat(501) },
      ]) {
        const result = await refused(onA, op('archive', A, version, extra), 'project_operation_requires_owner_request');
        assert.match(result.message, /owner_instruction/);
        assert.match(result.message, /user_confirmed/);
      }
      const input = op('update', A, version, { mutation: { summary: 'declared later' }, owner_instruction: undefined });
      await refused(onA, input, 'project_operation_requires_owner_request');
      committed(await mutate(onA, { ...input, owner_instruction: 'x'.repeat(500) }));
    });

    await t.test('3. no write on the Project: absent, foreign, read-only and unwritable all answer alike', async () => {
      const answers = [];
      for (const [connection, id] of [[onA, B], [onA, uuid()], [onA, foreign], [readB, B]]) {
        const version = (await admin.query('select version::int v from public.whimwren_projects where id=$1', [id])).rows[0]?.v ?? 1;
        for (const [operation, extra] of [['archive', {}], ['delete', { expected_name: 'Sample Beta' }]]) {
          const result = await refused(connection, op(operation, id, version, extra), 'project_write_not_authorized');
          assert.equal(result.suggested_request.action, 'connection.permission');
          assert.deepEqual(result.suggested_request.resources, [`permission:project:${id}/write`]);
          answers.push(JSON.stringify(result).replaceAll(id, '<id>')
            .replace(/"idempotency_key":"[^"]*"/, '"idempotency_key":"<key>"'));
        }
      }
      assert.equal(new Set(answers).size, 1, [...new Set(answers)].join('\n'));
      // The suggested request can be sent as it is.
      const result = await mutate(onA, op('archive', B, 1));
      committed(await ownerRequest(onA, result.suggested_request));
    });

    await t.test('4. delete needs the current name; every problem is reported at once', async () => {
      const version = (await project(A)).version;
      for (const expected_name of [undefined, 'Sample Alpha', 'sample atlas', 7]) {
        const result = await refused(onA, op('delete', A, version, { expected_name }), 'project_expected_name_mismatch');
        assert.match(result.message, /expected_name/);
      }
      const all = await refused(onA, op('delete', B, 1, { owner_instruction: undefined }), 'project_operation_requires_owner_request');
      assert.match(all.message, /owner_instruction/);
      assert.match(all.message, /write/);
      const two = await refused(onA, op('delete', A, version, { user_confirmed: undefined, expected_name: 'Wrong' }),
        'project_operation_requires_owner_request');
      assert.match(two.message, /expected_name/);
    });

    await t.test('5. a stale version is the core\'s refusal', async () => {
      const result = await mutate(onA, op('archive', A, 1));
      assert.equal(result.status, 'rejected', JSON.stringify(result));
      assert.equal(result.error_code, 'project_version_conflict');
    });

    await t.test('6. holding every permission is no way around the declaration', async () => {
      const everything = await legacyConnection(['*']);
      const managerOnly = await legacyConnection(['system:projects']);
      const version = (await project(A)).version;
      for (const connection of [everything, managerOnly]) {
        await refused(connection, op('archive', A, version, { user_confirmed: undefined, owner_instruction: undefined }),
          'project_operation_requires_owner_request');
      }
      // A legacy manager has no write on the Project itself, so the statement alone does not let it through.
      await refused(everything, op('archive', A, version), 'project_write_not_authorized');
      // A writer that also holds system:projects states the Owner's words like anyone else.
      const both = await writeOn(A);
      await admin.query("update public.whimwren_agent_bindings set context_keys=context_keys||'system:projects'::text where id=$1", [both.id]);
      await refused(both, op('archive', A, version, { user_confirmed: undefined, owner_instruction: undefined }),
        'project_operation_requires_owner_request');
      committed(await mutate(both, op('update', A, version, { mutation: { summary: 'declared by a manager' } })));
    });

    await t.test('7. read-only, revoked and expired connections are refused as before', async () => {
      const readOnly = await authorize([scope(`project:${A}`, ['read'])], ['context:read']);
      const revoked = await writeOn(A);
      const expired = await writeOn(A);
      await admin.query('update public.whimwren_agent_bindings set revoked_at=now() where id=$1', [revoked.id]);
      await admin.query("update whimwren_private.authorizations_v12 set expires_at=now()-interval '1 minute' where binding_id=$1", [expired.id]);
      const version = (await project(A)).version;
      for (const connection of [readOnly, revoked, expired]) {
        const before = await world();
        await assert.rejects(() => mutate(connection, op('archive', A, version)),
          /binding_not_authorized|resource_action_not_authorized|authorization_revoked_or_expired/);
        await assert.rejects(() => mutate(connection, op('merge', A, version, { target_project_id: B, target_base_version: 1 })),
          /binding_not_authorized|resource_action_not_authorized|authorization_revoked_or_expired/);
        assert.deepEqual(await world(), before);
      }
    });

    await t.test('8. a connection never merges by itself; its suggested_request can be sent as it is', async () => {
      const [S, T] = [await nativeProject('Sample Cedar'), await nativeProject('Sample Delta')];
      const both = await writeOn(S, T);
      const everything = await legacyConnection(['*']);
      const forged = { owner_approval: { grant_id: uuid() }, grant_id: uuid(), request_id: uuid(), approved: true };
      const merge = op('merge', S, 1, { target_project_id: T, target_base_version: 1 });
      for (const [connection, input] of [[both, merge], [both, { ...merge, ...forged }], [everything, merge]]) {
        const result = await refused(connection, input, 'project_merge_requires_owner_confirmation');
        assert.equal(result.suggested_request.action, 'project.merge');
        assert.equal(result.suggested_request.scope, `project:${T}`);
        assert.deepEqual(result.suggested_request.resources, [pair(S, 1, T, 1)]);
      }
      // Without ids there is nothing to suggest, and still nothing runs.
      const bare = await refused(both, op('merge', S, 1), 'project_merge_requires_owner_confirmation');
      assert.equal(bare.suggested_request, undefined);
      const suggested = (await mutate(both, merge)).suggested_request;
      const before = await world();
      const request = await pending(both, suggested);
      assert.equal(request.confirm_path, `/confirm/${request.request_id}`);
      assert.deepEqual(await world(), before);
    });

    await t.test('9. one confirmation merges, records the approval and changes no permission', async () => {
      const [S, T] = [await nativeProject('Sample Ember'), await nativeProject('Sample Fjord')];
      const both = await writeOn(S, T);
      const granted = await permissions(both);
      const list = await native('whimwren_owner_grants_list_v1', {});
      assert.equal(list.auto_approve.on, true, 'the request must stay pending with auto approval on');
      const before = await world();
      const request = await pending(both, mergeInput(T, [pair(S, 1, T, 1)]));
      assert.deepEqual(await world(), before, 'the trial run leaves nothing');
      const view = await native('whimwren_owner_request_view_v1', { request_id: request.request_id });
      assert.deepEqual(view.resource_options, [{ resource: pair(S, 1, T, 1), options: [pair(S, 1, T, 1)] }], JSON.stringify(view));
      for (const choice of ['grant']) {
        const refusedChoice = await native('whimwren_owner_grant_confirmation_issue_v1', { request_id: request.request_id, choice });
        assert.notEqual(refusedChoice.status, 'issued', JSON.stringify(refusedChoice));
      }
      const direct = await native('whimwren_owner_grant_confirmation_issue_v1', { action: 'project.merge',
        resources: [pair(S, 1, T, 1)], choice: 'once', grantee_binding_id: both.id });
      assert.notEqual(direct.status, 'issued', JSON.stringify(direct));
      const issued = await issue(request);
      const shown = issued.confirmation_view.project_merge;
      assert.equal(shown.length, 1, JSON.stringify(issued));
      assert.deepEqual([shown[0].source.id, shown[0].source.name, shown[0].source.version, shown[0].source.status,
        shown[0].source.records, shown[0].source.tasks], [S, 'Sample Ember', 1, 'not_started', 0, 0]);
      assert.deepEqual([shown[0].target.id, shown[0].target.name, shown[0].target.version], [T, 'Sample Fjord', 1]);
      assert.deepEqual(shown[0].target.aliases_after, ['Sample Ember']);
      const approved = await approve(issued);
      assert.equal(approved.status, 'committed', JSON.stringify(approved));
      const [s, target] = [await project(S), await project(T)];
      assert.deepEqual([s.lifecycle_status, s.merged_into_project_id, s.version], ['merged', T, 2]);
      assert.deepEqual([target.version, target.aliases], [2, ['Sample Ember']]);
      const events = (await admin.query(`select change_summary,idempotency_key from public.whimwren_context_events
        where canonical_event_type='project_merged' and context_key=$1`, [`project:${T}`])).rows;
      assert.equal(events.length, 1);
      const grantId = (await requestRow(request.request_id)).grant_id;
      assert.ok(grantId);
      assert.deepEqual(events[0].change_summary, [{ field: 'owner_approval', grant_id: grantId, request_id: request.request_id }]);
      assert.equal((await requestRow(request.request_id)).status, 'approved_once');
      const grant = (await admin.query('select uses,max_uses from whimwren_private.owner_grants_v1 where id=$1', [grantId])).rows[0];
      assert.deepEqual([grant.uses, grant.max_uses], [1, 1]);
      const after = await permissions(both);
      assert.deepEqual([after.scopes, after.keys, after.entries], [granted.scopes, granted.keys, granted.entries]);
      const status = await workerGatewayRpc(gateway, 'whimwren_owner_request_status_v1', both.token, { request_id: request.request_id });
      assert.equal(status.request.status, 'approved_once', JSON.stringify(status));
      // A second approval of the same page returns the first result and changes nothing.
      const world1 = await world();
      const replay = await approve(issued);
      assert.equal(replay.replayed, true, JSON.stringify(replay));
      assert.deepEqual(await world(), world1);
    });

    await t.test('10. one confirmation merges two sources into the same target', async () => {
      const [S1, S2, T] = [await nativeProject('Sample Grove'), await nativeProject('Sample Heath'), await nativeProject('Sample Inlet')];
      const all = await writeOn(S1, S2, T);
      const request = await pending(all, mergeInput(T, [pair(S1, 1, T, 1), pair(S2, 1, T, 1)]));
      const approved = await approve(await issue(request));
      assert.equal(approved.status, 'committed', JSON.stringify(approved));
      for (const id of [S1, S2]) assert.equal((await project(id)).merged_into_project_id, T);
      const target = await project(T);
      assert.equal(target.version, 3);
      assert.deepEqual(target.aliases.slice().sort(), ['Sample Grove', 'Sample Heath']);
    });

    await t.test('11. a request that cannot merge is refused at once', async () => {
      const [S, T, U] = [await nativeProject('Sample Jetty'), await nativeProject('Sample Knoll'), await nativeProject('Sample Lagoon')];
      const all = await writeOn(S, T, U);
      const oneSide = await writeOn(S);
      async function declined(connection, target, resources, code) {
        const before = await world();
        const count = async () => Number((await admin.query("select count(*) n from whimwren_private.owner_requests_v1 where action='project.merge'")).rows[0].n);
        const requests = await count();
        const result = await ownerRequest(connection, mergeInput(target, resources));
        assert.equal(result.status, 'rejected', JSON.stringify(result));
        assert.match(String(result.error_code), code, JSON.stringify(result));
        assert.deepEqual(await world(), before);
        assert.equal(await count(), requests);
        return result;
      }
      // Missing write on either side, another Owner's Project and no such Project answer alike.
      const answers = [];
      for (const [connection, source, target] of [[oneSide, S, T], [all, foreign, T], [all, uuid(), T], [all, S, foreign]]) {
        const result = await declined(connection, target, [pair(source, 1, target, 1)], /^project_write_not_authorized$/);
        answers.push(result.error_code);
      }
      assert.equal(new Set(answers).size, 1);
      await declined(all, T, [pair(S, 1, S, 1)], /merge_same_project/);
      await declined(all, T, [pair(S, 1, T, 1), pair(S, 1, U, 1)], /duplicate_source/);
      await declined(all, T, [pair(S, 1, T, 1), pair(T, 1, U, 1)], /target_is_source/);
      await declined(all, T, [pair(S, 2, T, 1)], /project_version_conflict/);
      await declined(all, T, [pair(S, 1, T, 2)], /project_version_conflict/);
      await declined(all, T, [`project-merge:${S}/0/${T}/1`], /resource/);
      await declined(all, T, ['project-merge:nonsense'], /resource/);
      committed(await userMutate(op('archive', U, 1, { user_confirmed: undefined, owner_instruction: undefined })));
      await declined(all, U, [pair(S, 1, U, 2)], /merge_target_terminal/);
      await assert.rejects(() => ownerRequest(all, mergeInput(T, [pair(S, 1, T, 1)], { task_id: uuid() })),
        /owner_request_project_merge_fields_invalid/);
      await assert.rejects(() => ownerRequest(all, mergeInput(T, [pair(S, 1, T, 1)], { suggested_grant: { max_uses: 5 } })),
        /owner_request_project_merge_fields_invalid/);
    });

    await t.test('12. what changed between the request and the approval stops the whole merge', async () => {
      const make = async (label) => {
        const ids = [await nativeProject(`Sample ${label} One`), await nativeProject(`Sample ${label} Two`), await nativeProject(`Sample ${label} Home`)];
        const connection = await writeOn(...ids);
        const request = await pending(connection, mergeInput(ids[2], [pair(ids[0], 1, ids[2], 1), pair(ids[1], 1, ids[2], 1)]));
        return { ids, connection, request };
      };
      const rename = (id) => userMutate({ operation: 'update', canonical_project_id: id, project_schema_version: 2,
        base_version: 1, idempotency_key: uuid(), mutation: { summary: 'moved on' } });
      for (const [label, index] of [['Marsh', 0], ['Nook', 2]]) {
        const { ids, request } = await make(label);
        const early = await issue(request);
        committed(await rename(ids[index]));
        await failedApproval(early, request, /confirmation_view_stale|project_version_conflict/);
        await failedApproval(await issue(request), request, /project_version_conflict/);
      }
      for (const [label, side] of [['Orchid', 0], ['Pine', 2]]) {
        const { ids, connection, request } = await make(label);
        const issued = await issue(request);
        await admin.query(`update whimwren_private.authorization_contributions_v2 c set actions=array['read']
          from whimwren_private.authorization_sources_v2 s where s.id=c.source_id and s.binding_id=$1 and c.resource_id=$2`,
        [connection.id, `project:${ids[side]}`]);
        await failedApproval(issued, request, /project_write_not_authorized|confirmation_view_stale/);
      }
      {
        const { connection, request } = await make('Quay');
        const issued = await issue(request);
        await admin.query('update public.whimwren_agent_bindings set revoked_at=now() where id=$1', [connection.id]);
        await failedApproval(issued, request, /binding_not_authorized|confirmation_view_stale|revoked|grantee/);
      }
      {
        // The second merge of the batch fails: the first one is undone and the approval is not spent.
        const { ids, request } = await make('Reef');
        const issued = await issue(request);
        const last = [ids[0], ids[1]].sort()[1];
        await admin.query(`create function public.test_refuse_merge() returns trigger language plpgsql as
          $$begin if new.id='${last}' then raise exception 'injected_merge_failure' using errcode='55000'; end if; return new; end$$;
          create trigger test_refuse_merge before update on public.whimwren_projects for each row execute function public.test_refuse_merge()`);
        try {
          await failedApproval(issued, request, /injected_merge_failure/);
        } finally {
          await admin.query('drop trigger test_refuse_merge on public.whimwren_projects; drop function public.test_refuse_merge()');
        }
        const approved = await approve(await issue(request));
        assert.equal(approved.status, 'committed', JSON.stringify(approved));
        assert.equal((await project(ids[2])).version, 3);
      }
    });

    await t.test('13. approving while the Project is renamed or the connection revoked neither deadlocks nor half-merges', async () => {
      const failures = (settled) => settled.filter((x) => x.status === 'rejected').map((x) => String(x.reason?.message ?? x.reason));
      for (let round = 0; round < 6; round += 1) {
        const S = await nativeProject(`Sample Race ${round}`);
        const T = await nativeProject(`Sample Race Home ${round}`);
        const connection = await writeOn(S, T);
        const issued = await issue(await pending(connection, mergeInput(T, [pair(S, 1, T, 1)])));
        const rival = round % 2 === 0
          ? () => userMutate({ operation: 'update', canonical_project_id: S, project_schema_version: 2, base_version: 1,
            idempotency_key: uuid(), mutation: { summary: 'raced' } }, second)
          : () => admin.query('select public.whimwren_authorization_revoke_self_v12($1)', [connection.token]);
        const settled = await Promise.allSettled(round % 4 < 2 ? [approve(issued), rival()] : [rival(), approve(issued)].reverse());
        assert.doesNotMatch(failures(settled).join(' '), /deadlock/);
        const approval = settled[0];
        assert.equal(approval.status, 'fulfilled', failures(settled).join(' '));
        assert.doesNotMatch(JSON.stringify(approval.value), /deadlock/);
        const source = await project(S);
        if (approval.value.status === 'committed') {
          assert.equal(source.merged_into_project_id, T);
          if (round % 2 === 0) assert.notEqual(settled[1].value?.status, 'committed', JSON.stringify(settled[1].value));
        } else {
          assert.equal(source.merged_into_project_id, null);
          assert.equal((await project(T)).version, 1);
        }
      }
    });

    await t.test('the new private functions are not callable by API roles', async () => {
      const rows = (await admin.query(`select p.proname,
          (has_function_privilege('anon',p.oid,'execute') or has_function_privilege('authenticated',p.oid,'execute')
           or has_function_privilege('service_role',p.oid,'execute') or has_function_privilege('whimwren_worker_gateway',p.oid,'execute')) exposed
        from pg_proc p where p.pronamespace='whimwren_private'::regnamespace
          and (p.proname like 'project_owner\\_%' or p.proname like 'project_merge\\_%') and p.proname not like 'project_owner_create%'
        order by 1`)).rows;
      assert.ok(rows.length >= 4, JSON.stringify(rows));
      assert.deepEqual(rows.filter((row) => row.exposed), []);
    });
  } finally {
    for (const client of clients) await client.end().catch(() => {});
    await stopCluster(server).catch(() => {});
    await removeTestDirectory(directory).catch(() => {});
  }
});
