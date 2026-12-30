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
import { allowTestIssuerCredentials, CV1_STOP, testCredentialsToCv2 } from './issuer-credentials-fixture.mjs';
import { setWorkerGatewayCaller, workerGatewayRpc } from './worker-gateway-caller-fixture.mjs';

// Owner-declared Project creation (migration 20261225002000; Decision 37b727d8,
// Task 0b47b996): a connection with a real write permission creates a Project
// when the Owner asked for it in the conversation, and can write it at once.
// A connection creates a Project no other way: its own recognition, an unnamed
// source or a missing confirmation is refused whatever it may already write.
// The other six operations keep the system:projects door.

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const uuid = () => crypto.randomUUID();
const proof = () => crypto.randomBytes(32).toString('hex');
const sha = (value) => crypto.createHash('sha256').update(value).digest('hex');
const REFUSED = /binding_not_authorized|resource_action_not_authorized/;
const OWNER_WORDS = 'Owner: please create the Project Sample Harbor.';
const OWNER_REQUEST_CODE = 'project_create_requires_owner_request';
const RULE_MIGRATION = '20261225002000_project_owner_create_v1.sql';

test('owner-declared project creation by an authorized connection', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'whimwren-project-owner-create-'));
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
    const bindingProofs = [];
    async function migrate(names) {
      for (const name of names) {
        if (name === CV1_STOP) await testCredentialsToCv2(admin, bindingProofs);
        try { await admin.query(await fs.readFile(path.join(root, 'supabase/migrations', name), 'utf8')); }
        catch (error) { throw new Error(`Migration ${name}: ${error.message}`, { cause: error }); }
      }
    }
    await migrate(migrations.filter((name) => name < RULE_MIGRATION));
    await allowRawTestBindings(admin); await allowTestIssuerCredentials(admin);

    const owner = uuid();
    await admin.query("insert into auth.users(id,email,email_confirmed_at) values($1,'owner-create@example.invalid',now())", [owner]);
    const dbNow = (await admin.query("select extract(epoch from now())::bigint epoch, now()+interval '1 day' expires")).rows[0];
    const human = await connect('authenticated');
    await human.query("select set_config('request.jwt.claim.sub',$1,false),set_config('request.jwt.claims',$2,false)", [owner,
      JSON.stringify({ sub: owner, role: 'authenticated', session_id: 'owner-create-native', aal: 'aal1',
        amr: [{ method: 'password', timestamp: Number(dbNow.epoch) - 30 }] })]);
    const gateway = await connect(); await setWorkerGatewayCaller(gateway);
    // A connection holding every project permission, from before the v12 issuance flow.
    async function legacyConnection(contextKeys) {
      const token = proof();
      bindingProofs.push(token);
      const { rows } = await admin.query(`insert into public.whimwren_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys)
        values($1,'synthetic','Legacy creator',$2,array['context:read','context:write'],$3) returning id`, [owner, token, contextKeys]);
      return { id: rows[0].id, token };
    }
    const everything = await legacyConnection(['*']);
    const projectsOnly = await legacyConnection(['system:projects']);
    // Committed before the rule existed, on the Agent's own recognition.
    const earlier = { operation: 'create', canonical_project_id: uuid(), project_schema_version: 2, base_version: null,
      idempotency_key: uuid(), mutation: { name: 'Sample Before', progress_status: 'not_started', aliases: [] },
      recognition: { source: 'v2_agent_recognition', reason: 'Synthetic recognition from before the rule.' } };
    const earlierResult = await workerGatewayRpc(gateway, 'whimwren_project_mutate_v2', everything.token, earlier);
    assert.equal(earlierResult.status, 'committed', JSON.stringify(earlierResult));
    await migrate(migrations.filter((name) => name >= RULE_MIGRATION));
    await allowRawTestBindings(admin);
    const resource = 'https://owner-create.example.invalid/mcp'; const issuer = proof();
    await admin.query("insert into whimwren_private.authorization_issuers_v12(token_hash,resource,name) values($1,$2,'Owner create fixture')", [issuer, resource]);

    const createInput = (name, extra = {}) => ({ operation: 'create', canonical_project_id: uuid(), project_schema_version: 2,
      base_version: null, idempotency_key: uuid(), mutation: { name, progress_status: 'not_started', aliases: [] },
      recognition: { source: 'v2_explicit_create', reason: OWNER_WORDS }, user_confirmed: true, ...extra });
    const mutate = (connection, input) => workerGatewayRpc(gateway, 'whimwren_project_mutate_v2', connection.token, input);
    const committed = (result) => { assert.equal(result.status, 'committed', JSON.stringify(result)); return result; };
    const nativeProject = async (name) => {
      const input = createInput(name); delete input.user_confirmed;
      committed((await human.query('select public.whimwren_user_project_mutate_v2($1::jsonb,$2) v',
        [JSON.stringify(input), sha(JSON.stringify(input))])).rows[0].v);
      return input.canonical_project_id;
    };
    const A = await nativeProject('Sample Alpha');
    const C = await nativeProject('Sample Gamma');
    const contextResult = (await human.query('select public.whimwren_development_owner_v14($1::jsonb) v', [JSON.stringify({
      op: 'context_create', project_id: A, name: 'Sample context', environment: 'test', idempotency_key: uuid() })])).rows[0].v;
    const contextId = committed(contextResult).result.id;

    const scope = (resource_id, actions) => ({ resource_kind: 'scope', resource_id, environment: 'canonical', actions });
    async function authorize(selected, requested = ['context:read', 'context:write', 'audit:read']) {
      const request = (await human.query('select public.whimwren_authorization_prepare_v12($1,$2::jsonb) v', [issuer, JSON.stringify({
        request_digest: proof(), client_id: uuid(), client_name: 'Owner create fixture', redirect_uri: 'https://client.invalid/cb',
        resource, requested_scopes: requested })])).rows[0].v;
      const token = proof();
      const result = (await human.query('select public.whimwren_authorization_approve_v12($1,$2,$3,$4::jsonb,$5,$6) v',
        [issuer, request.request_id, request.version, JSON.stringify(selected), token, dbNow.expires.toISOString()])).rows[0].v;
      assert.ok(result.binding_id, JSON.stringify(result));
      return { id: result.binding_id, token };
    }
    const macro = await authorize([scope('contexts:*', ['read', 'write'])]);
    const onlyA = await authorize([scope(`project:${A}`, ['read', 'write', 'close', 'audit'])]);
    const profileOnly = await authorize([scope('profile', ['read', 'write'])]);

    const projectCount = async () => Number((await admin.query('select count(*) n from public.whimwren_projects where user_id=$1', [owner])).rows[0].n);
    const state = async (connection) => (await admin.query(`select
      (select version::int from whimwren_private.authorizations_v12 where binding_id=$1) version,
      (select count(*)::int from whimwren_private.authorization_audit_v12 where binding_id=$1 and operation='extend') extends,
      (select jsonb_agg(jsonb_build_object('id',resource_id,'actions',actions) order by resource_id)
        from whimwren_private.authorization_entries_v12 where binding_id=$1) entries,
      (select to_jsonb(context_keys) from public.whimwren_agent_bindings where id=$1) keys,
      (select to_jsonb(scopes) from public.whimwren_agent_bindings where id=$1) scopes`, [connection.id])).rows[0];
    const actionsOn = async (connection, project) => (await state(connection)).entries
      .find((entry) => entry.id === `project:${project}`)?.actions.slice().sort() ?? [];
    const writeNote = async (connection, project) => committed(await workerGatewayRpc(gateway, 'whimwren_record_mutate', connection.token, {
      operation: 'create', record_type: 'note', record_schema_version: 1, lifecycle_status: 'active', scope: `project:${project}`,
      idempotency_key: uuid(), authority: 'observed', confidence_reason: 'owner create fixture', source_refs: [],
      source_unavailable_reason: 'fixture', mutation: { title: 'First note', content: 'Synthetic.', type_fields: { note_kind: 'x' }, relations: {} } }));
    const refusedWrite = (connection, project) => assert.rejects(() => writeNote(connection, project), REFUSED);
    // A refusal leaves no Project and no permission change, whether the door or the core refuses.
    async function refused(connection, input, pattern = REFUSED) {
      const before = await projectCount();
      const granted = await state(connection);
      await assert.rejects(() => mutate(connection, input), pattern);
      assert.equal(await projectCount(), before);
      assert.deepEqual(await state(connection), granted);
    }

    // The rule's own refusal: an M1 rejection the Agent can read, with no row of any kind written.
    const rows = async () => (await admin.query(`select (select count(*)::int from public.whimwren_projects) projects,
      (select count(*)::int from public.whimwren_audit_receipts) receipts,
      (select count(*)::int from public.whimwren_context_events) events,
      (select count(*)::int from whimwren_private.project_lifecycle_v2_dispositions) dispositions,
      (select count(*)::int from whimwren_private.authorization_audit_v12) audits`)).rows[0];
    async function declined(connection, input) {
      const before = await rows();
      const result = await mutate(connection, input);
      assert.equal(result.status, 'rejected', JSON.stringify(result));
      assert.equal(result.error_code, OWNER_REQUEST_CODE);
      assert.match(result.message, /v2_explicit_create/);
      assert.deepEqual(await rows(), before);
    }

    let macroInput;
    await t.test('1. an all-contexts write connection creates and writes; the Owner words are kept', async () => {
      macroInput = createInput('Sample Harbor');
      const result = committed(await mutate(macro, macroInput));
      const id = macroInput.canonical_project_id;
      assert.equal(result.supplemental.project.id, id);
      const kept = (await admin.query(`select d.disposition_reason,d.recognition_source,r.binding_id,r.status,
          (select count(*)::int from public.whimwren_context_events e where e.receipt_id=r.id and e.canonical_event_type='project_created'
            and e.binding_id=$2) events
        from whimwren_private.project_lifecycle_v2_dispositions d
        join public.whimwren_audit_receipts r on r.id=(d.basis->>'receipt_id')::uuid where d.project_id=$1`, [id, macro.id])).rows[0];
      assert.deepEqual(kept, { disposition_reason: OWNER_WORDS, recognition_source: 'v2_explicit_create',
        binding_id: macro.id, status: 'committed', events: 1 });
      await writeNote(macro, id);
    });

    await t.test('2. a single-project connection gains the new Project only, without audit', async () => {
      const before = await state(onlyA);
      const input = createInput('Sample Lantern');
      const id = input.canonical_project_id;
      committed(await mutate(onlyA, input));
      await writeNote(onlyA, id);
      await refusedWrite(onlyA, C);
      assert.deepEqual(await actionsOn(onlyA, id), ['close', 'read', 'write']);
      const after = await state(onlyA);
      assert.equal(after.version, before.version + 1);
      assert.equal(after.extends, before.extends + 1);
      assert.deepEqual(after.scopes, before.scopes);
      assert.deepEqual(after.keys.slice().sort(), [...before.keys, `project:${id}`].sort());
      assert.deepEqual(after.entries.filter((entry) => entry.id !== `project:${id}`), before.entries);
      const audit = (await admin.query(`select operation from whimwren_private.authorization_audit_v12
        where binding_id=$1 and version=$2`, [onlyA.id, after.version])).rows;
      assert.deepEqual(audit, [{ operation: 'extend' }]);
    });

    await t.test('2b. a profile-only write connection gains read and write on the new Project', async () => {
      const input = createInput('Sample Meadow');
      committed(await mutate(profileOnly, input));
      await writeNote(profileOnly, input.canonical_project_id);
      await refusedWrite(profileOnly, A);
      assert.deepEqual(await actionsOn(profileOnly, input.canonical_project_id), ['read', 'write']);
    });

    await t.test('2c. a connection already holding twenty context keys still gains the new Project', async () => {
      const full = await authorize([scope(`project:${A}`, ['read', 'write'])]);
      for (let n = (await state(full)).keys.length; n < 20; n += 1) {
        committed(await mutate(full, createInput(`Sample Shelf ${n}`)));
      }
      const before = await state(full);
      assert.equal(before.keys.length, 20);
      assert.ok(!before.keys.includes('*'));
      const input = createInput('Sample Summit');
      const id = input.canonical_project_id;
      committed(await mutate(full, input));
      await writeNote(full, id);
      const after = await state(full);
      assert.equal(after.keys.length, 21);
      assert.deepEqual(after.keys.slice().sort(), [...before.keys, `project:${id}`].sort());
      assert.deepEqual(after.entries.filter((entry) => entry.id !== `project:${id}`), before.entries);
    });

    await t.test('3. replaying the same key returns the same Project and adds nothing', async () => {
      const input = createInput('Sample Orchard');
      const first = committed(await mutate(onlyA, input));
      const before = await state(onlyA);
      const count = await projectCount();
      const again = committed(await mutate(onlyA, input));
      assert.equal(again.replayed, true);
      assert.equal(again.receipt_id, first.receipt_id);
      assert.equal(again.target_refs[0].id, input.canonical_project_id);
      assert.equal(await projectCount(), count);
      assert.deepEqual(await state(onlyA), before);
    });

    await t.test('3b. a failed permission step leaves no Project behind', async () => {
      await admin.query(`create function public.test_refuse_extend() returns trigger language plpgsql as
        $$begin if new.operation='extend' then raise exception 'injected_extend_failure'; end if; return new; end$$;
        create trigger test_refuse_extend before insert on whimwren_private.authorization_audit_v12
        for each row execute function public.test_refuse_extend()`);
      try {
        const input = createInput('Sample Quarry');
        await refused(onlyA, input, /injected_extend_failure/);
        assert.equal((await admin.query('select count(*)::int n from public.whimwren_audit_receipts where idempotency_key=$1',
          [input.idempotency_key])).rows[0].n, 0);
      } finally {
        await admin.query(`drop trigger test_refuse_extend on whimwren_private.authorization_audit_v12;
          drop function public.test_refuse_extend()`);
      }
    });

    await t.test('4. any missing part of the declaration is refused', async () => {
      const reason = OWNER_WORDS;
      for (const extra of [
        { user_confirmed: undefined }, { user_confirmed: 'true' }, { user_confirmed: false }, { user_confirmed: 1 },
        { user_confirmed: null },
        { recognition: undefined }, { recognition: { reason } }, { recognition: { source: 'v2_explicit_create' } },
        { recognition: { source: 'v2_explicit_create', reason: '' } },
        { recognition: { source: 'v2_explicit_create', reason: ' \n\t ' } },
        { recognition: { source: 'v2_explicit_create', reason: true } },
      ]) {
        await declined(macro, createInput('Sample Pending', extra));
        await declined(onlyA, createInput('Sample Pending', extra));
      }
    });

    await t.test('5. the Agent\'s own recognition is refused even with user_confirmed', async () => {
      const extra = { recognition: { source: 'v2_agent_recognition', reason: OWNER_WORDS } };
      await declined(macro, createInput('Sample Guess', extra));
      await declined(onlyA, createInput('Sample Guess', extra));
    });

    await t.test('6. read-only, context-only, revoked and expired connections are refused', async () => {
      const readScopeOnly = await authorize([scope('contexts:*', ['read'])], ['context:read']);
      const readActions = await authorize([scope('contexts:*', ['read'])]);
      const contextOnly = await authorize([{ resource_kind: 'context', resource_id: contextId, environment: 'test', actions: ['read', 'write'] }]);
      const revoked = await authorize([scope(`project:${A}`, ['read', 'write'])]);
      const expired = await authorize([scope(`project:${A}`, ['read', 'write'])]);
      await admin.query('update public.whimwren_agent_bindings set revoked_at=now() where id=$1', [revoked.id]);
      await admin.query("update whimwren_private.authorizations_v12 set expires_at=now()-interval '1 minute' where binding_id=$1", [expired.id]);
      for (const connection of [readScopeOnly, readActions, contextOnly, revoked, expired]) {
        await refused(connection, createInput('Sample Closed'), /binding_not_authorized|resource_action_not_authorized|authorization_revoked_or_expired/);
      }
    });

    // 96b52978: these operations now run on the Owner's words in owner_instruction (project-owner-ops-db);
    // the create declaration (recognition + user_confirmed) is not that and opens none of them.
    await t.test('7. the other six operations stay closed with only a create declaration', async () => {
      for (const operation of ['update', 'complete', 'archive', 'restore', 'delete', 'merge']) {
        const input = createInput('Sample Alpha', { operation, canonical_project_id: A, base_version: 1,
          mutation: operation === 'update' ? { summary: 'changed' } : {},
          ...(operation === 'merge' ? { target_project_id: C, target_base_version: 1 } : {}) });
        const expected = operation === 'merge' ? 'project_merge_requires_owner_confirmation' : 'project_operation_requires_owner_request';
        for (const connection of [macro, onlyA]) {
          const before = await rows();
          const granted = await state(connection);
          const result = await mutate(connection, input);
          assert.equal(result.status, 'rejected', JSON.stringify(result));
          assert.equal(result.error_code, expected, JSON.stringify(result));
          assert.deepEqual(await rows(), before);
          assert.deepEqual(await state(connection), granted);
        }
      }
    });

    await t.test('8. a duplicate name is refused and grants nothing', async () => {
      const before = await state(onlyA);
      const count = await projectCount();
      const result = await mutate(onlyA, createInput('Sample Gamma'));
      assert.equal(result.status, 'rejected', JSON.stringify(result));
      assert.match(result.error_code, /^project_name_taken:[0-9a-f-]{36}$/);
      assert.equal(await projectCount(), count);
      assert.deepEqual(await state(onlyA), before);
    });

    const undeclared = {
      'its own recognition': { user_confirmed: undefined, recognition: { source: 'v2_agent_recognition', reason: OWNER_WORDS } },
      'no source': { user_confirmed: undefined, recognition: undefined },
      'no user_confirmed': { user_confirmed: undefined },
    };
    for (const [label, extra] of Object.entries(undeclared)) {
      await t.test(`9. a connection holding every permission cannot create with ${label}`, async () => {
        await declined(everything, createInput('Sample Unasked', extra));
        await declined(projectsOnly, createInput('Sample Unasked', extra));
      });
    }

    await t.test('10. a connection holding every permission creates when the Owner asked', async () => {
      committed(await mutate(everything, createInput('Sample Asked')));
      committed(await mutate(projectsOnly, createInput('Sample Asked Too')));
    });

    await t.test('11. replaying a create committed before the rule returns its receipt', async () => {
      const before = await rows();
      const again = committed(await mutate(everything, earlier));
      assert.equal(again.replayed, true);
      assert.equal(again.receipt_id, earlierResult.receipt_id);
      assert.deepEqual(await rows(), before);
      // The same key with other content is a new, undeclared create.
      await declined(everything, { ...earlier, mutation: { ...earlier.mutation, name: 'Sample Changed' } });
    });

    await t.test('12. no older entrance creates a Project for an API role', async () => {
      const entrances = (await admin.query(`select p.oid::regprocedure::text signature,
          array(select r from unnest(array['anon','authenticated','service_role','clued_worker_gateway','whimwren_worker_gateway']) r
            where has_function_privilege(r,p.oid,'execute')) roles
        from pg_proc p
        where p.pronamespace in ('public'::regnamespace,'whimwren_private'::regnamespace)
          and p.proname ~ '^(clued|whimwren)_project_mutate$|^project_mutation_core|project_observe'
        order by p.oid::regprocedure::text collate "C"`)).rows;
      // The v1 observe entrances create a Project too; naming them keeps an unmatched pattern from passing.
      assert.deepEqual(entrances.map((row) => row.signature).filter((signature) => signature.includes('project_observe')), [
        'whimwren_private.project_observe_core(uuid,uuid,jsonb)',
        'whimwren_project_observe(text,jsonb)',
        'whimwren_user_project_observe(jsonb)',
      ]);
      assert.ok(entrances.some((row) => row.signature.includes('project_mutat')));
      assert.deepEqual(entrances.filter((row) => row.roles.length > 0), []);
      // The retired OAuth dispatcher is the only API-reachable function that still names the v1 entrance.
      await assert.rejects(human.query('select public.whimwren_oauth_call($1,$2::jsonb)',
        ['whimwren_project_mutate', JSON.stringify(createInput('Sample Retired'))]),
      /legacy_oauth_requires_new_provider_reauthorization/);
    });

    await t.test('the new private functions are not callable by API roles', async () => {
      const rows = (await admin.query(`select p.proname,
          (has_function_privilege('anon',p.oid,'execute') or has_function_privilege('authenticated',p.oid,'execute')
           or has_function_privilege('service_role',p.oid,'execute') or has_function_privilege('clued_worker_gateway',p.oid,'execute')
           or has_function_privilege('whimwren_worker_gateway',p.oid,'execute')) exposed
        from pg_proc p where p.pronamespace='whimwren_private'::regnamespace and p.proname like 'project_owner_create%' order by 1`)).rows;
      assert.deepEqual(rows, [{ proname: 'project_owner_create_binding_v1', exposed: false },
        { proname: 'project_owner_create_grant_v1', exposed: false },
        { proname: 'project_owner_create_refusal_v1', exposed: false }]);
    });
  } finally {
    for (const client of clients) await client.end().catch(() => {});
    await stopCluster(server).catch(() => {});
    await removeTestDirectory(directory).catch(() => {});
  }
});
