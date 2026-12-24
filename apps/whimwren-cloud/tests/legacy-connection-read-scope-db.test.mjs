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
import { setWorkerGatewayCaller } from './worker-gateway-caller-fixture.mjs';

// Task edef9c71: a connection without a v12 authorization that holds context_keys '*', and a v12 connection
// granted only some scopes, must not read or export the records of a project nobody granted to it.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const uuid = () => crypto.randomUUID();
const hash = () => crypto.randomBytes(32).toString('hex');
const text = (value) => JSON.stringify(value);
const MIGRATION_SUFFIX = '_legacy_connection_read_scope_v1.sql';
const CHANGED = [
  'whimwren_private.binding_read_scopes_v2(uuid,uuid)',
  'whimwren_private.canonical_export_core_v2(uuid,uuid,jsonb,text)',
  'public.whimwren_project_list_v2(text,jsonb)',
  'public.whimwren_mcp_restore_before_project_access_v13(text,jsonb)',
  'whimwren_private.k_cont_visible_target_refs_v1(uuid,uuid,text,jsonb)',
];

test('legacy and partially granted connections read only what was granted', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'whimwren-legacy-scope-'));
  const server = newCluster({
    databaseDir: directory, user: 'postgres', password: hash(),
    initdbFlags: [...EPHEMERAL_INITDB_FLAGS, '--locale=C', '--encoding=UTF8'],
    persistent: false, postgresFlags: [...EPHEMERAL_POSTGRES_FLAGS],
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

    // The migration under test is applied only after the data and connections exist, as in production.
    const migrations = (await fs.readdir(path.join(root, 'supabase/migrations'))).filter((name) => name.endsWith('.sql')).sort();
    const apply = async (name) => {
      try { await admin.query(await fs.readFile(path.join(root, 'supabase/migrations', name), 'utf8')); }
      catch (error) { throw new Error(`Migration ${name}: ${error.message}`, { cause: error }); }
    };
    const held = migrations.filter((name) => name.endsWith(MIGRATION_SUFFIX));
    for (const name of migrations) if (!held.includes(name)) await apply(name);
    await allowRawTestBindings(admin);
    await allowTestIssuerCredentials(admin);

    const userId = uuid();
    await admin.query(`insert into auth.users(id,email,email_confirmed_at) values($1,'owner@example.invalid',now())`, [userId]);

    const makeProject = async (name) => {
      const id = uuid();
      await admin.query('begin');
      await admin.query(`insert into public.whimwren_projects(id,user_id,name,normalized_name,context_key,
        certainty_status,confirmed_at,lifecycle_status,project_schema_version,project_recognized_v2)
        values($1,$2,$3,lower($3),$4,'confirmed',now(),'active',2,true)`, [id, userId, name, `project:${id}`]);
      await admin.query(`insert into whimwren_private.project_lifecycle_v2_dispositions(project_id,user_id,disposition,
        disposition_reason,recognition_confidence,recognition_source,basis,disposition_hash)
        values($1,$2,'recognized_project','fixture',1,'v2_explicit_create','{}',$3)`, [id, userId, hash()]);
      await admin.query('commit');
      return { id, name, scope: `project:${id}` };
    };
    const p1 = await makeProject('Amberharbor');
    const p2 = await makeProject('Cobaltglacier');

    const issuer = hash();
    const resource = 'https://mcp.example.invalid/mcp';
    await admin.query('insert into whimwren_private.authorization_issuers_v12(token_hash,resource,name) values($1,$2,$3)',
      [issuer, resource, 'Fixture issuer']);
    const binding = async (name, scopes = ['context:read', 'context:write', 'audit:read']) => {
      const token = hash();
      const id = (await admin.query(`insert into public.whimwren_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys)
        values($1,'fixture',$2,$3,$4,array['*']) returning id`, [userId, name, token, scopes])).rows[0].id;
      return { id, token };
    };
    const connection = async (name, scopeList) => {
      const who = await binding(name);
      await admin.query('begin');
      try {
        await admin.query('select whimwren_private.authorization_writer_guard_v2($1)', [userId]);
        const request = (await admin.query(`insert into whimwren_private.authorization_requests_v12
          (owner_id,issuer_hash,request_digest,client_id,client_name,redirect_uri,resource,requested_scopes,eligible,status)
          values($1,$2,$3,'fixture','Fixture','https://client.example.invalid/callback',$4,
            array['context:read','context:write','audit:read'],'[]'::jsonb,'approved') returning id`,
          [userId, issuer, hash(), resource])).rows[0].id;
        await admin.query(`insert into whimwren_private.authorizations_v12
          (binding_id,request_id,owner_id,client_id,client_name,resource,expires_at)
          values($1,$2,$3,'fixture','Fixture',$4,now()+interval '1 day')`, [who.id, request, userId, resource]);
        for (const scope of scopeList) {
          await admin.query(`insert into whimwren_private.authorization_entries_v12
            (binding_id,resource_kind,resource_id,environment,actions) values($1,'scope',$2,'canonical',$3)`,
            [who.id, scope, ['read', 'write', 'audit']]);
        }
        await admin.query('commit');
      } catch (error) { await admin.query('rollback'); throw error; }
      return who;
    };
    const all = await connection('All projects', ['global', p1.scope, p2.scope]);
    const one = await connection('One project', ['global', p1.scope]);
    const dailyOnly = await connection('Daily only', ['global']);
    const expired = await connection('Expired', ['global', p1.scope, p2.scope]);
    const legacy = await binding('Legacy', ['context:read', 'audit:read']);
    const legacyNone = await binding('Legacy without any grant', ['context:read', 'audit:read']);
    const revoked = await binding('Revoked legacy', ['context:read', 'audit:read']);
    // The fixture grants a raw binding everything, which would hide the defect: narrow it to what production has.
    await admin.query(`update whimwren_private.raw_binding_grants_v1 set context_key='global', actions=array['read']
      where binding_id = any($1::uuid[])`, [[legacy.id, revoked.id]]);
    await admin.query('delete from whimwren_private.raw_binding_grants_v1 where binding_id=$1', [legacyNone.id]);

    const gateway = server.getPgClient();
    clients.push(gateway);
    await gateway.connect();
    await setWorkerGatewayCaller(gateway);
    const rpc = async (who, name, input = {}) =>
      (await gateway.query(`select public.whimwren_${name}($1,$2) v`, [who.token, input])).rows[0].v;
    const refused = (promise, pattern, label) => assert.rejects(promise, pattern, label);

    const SHARED = 'quartzline';
    const scopes = { global: { scope: 'global', word: 'dailyword' }, p1: { scope: p1.scope, word: 'amberword' }, p2: { scope: p2.scope, word: 'cobaltword' } };
    for (const entry of Object.values(scopes)) {
      entry.evidence = uuid();
      entry.evidenceReceipt = uuid();
      await admin.query(`insert into public.whimwren_evidence(id,user_id,evidence_schema_version,evidence_type,storage_ref,content_hash,receipt_id)
        values($1,$2,1,'user_quote',$3,$4,$5)`, [entry.evidence, userId, `fixture:${entry.word}`, hash(), entry.evidenceReceipt]);
      const result = await rpc(all, 'record_mutate', { operation: 'create', record_type: 'note', record_schema_version: 1,
        lifecycle_status: 'active', scope: entry.scope, idempotency_key: uuid(), authority: 'user_explicit',
        user_confirmed: true, confidence_reason: 'fixture', source_refs: [entry.evidence], source_unavailable_reason: null,
        mutation: { title: `${SHARED} ${entry.word}`, content: `${SHARED} ${entry.word} body.`, type_fields: { note_kind: 'fact' } } });
      assert.equal(result.status, 'committed', text(result));
      entry.record = result.target_refs[0].id;
      entry.receipt = (await admin.query('select receipt_id from public.whimwren_memories where id=$1', [entry.record])).rows[0].receipt_id;
    }
    const legacyRecord = async (scope, projectId, word) => (await admin.query(`insert into public.whimwren_memories
      (user_id,title,content,record_type,scope,project_id) values($1,$2,$2,'note',$3,$4) returning id`,
      [userId, `${SHARED} ${word}`, scope, projectId])).rows[0].id;
    const oldP1 = await legacyRecord(p1.scope, p1.id, 'amberold');
    const oldP2 = await legacyRecord(p2.scope, p2.id, 'cobaltold');
    const legacyEvent = async (key, payload, extra = {}) => (await admin.query(`insert into public.whimwren_context_events
      (user_id,binding_id,context_key,event_type,payload,idempotency_key,target_refs) values($1,$2,$3,'note',$4,$5,$6) returning id`,
      [userId, all.id, key, payload, uuid(), extra.refs ? JSON.stringify(extra.refs) : null])).rows[0].id;
    // Old events kept the project under its name.
    const oldP1Event = String(await legacyEvent(`project:${p1.name}`, { note: 'amberevent' }));
    const oldP2Event = String(await legacyEvent(`project:${p2.name}`, { note: 'cobaltevent' }));
    const crossRefs = [{ kind: 'record', id: scopes.p2.record }, { kind: 'record', id: scopes.p1.record },
      { kind: 'record', id: scopes.global.record }, { kind: 'project', id: p2.id }];
    await legacyEvent('global', { note: 'dailyevent' }, { refs: crossRefs });
    // A committed daily event that also points at records and a project of other scopes.
    await admin.query('begin');
    await admin.query('set local session_replication_role=replica');
    const altered = await admin.query(`update public.whimwren_context_events set target_refs=target_refs||$2::jsonb
      where user_id=$1 and event_scope='global' and event_schema_version is not null returning id`,
      [userId, JSON.stringify(crossRefs.filter((ref) => ref.id !== scopes.global.record))]);
    await admin.query(`update public.whimwren_projects set receipt_id=$2 where id=$1`, [p2.id, scopes.p2.receipt]);
    await admin.query('commit');
    assert.ok(altered.rowCount > 0);

    // What may never reach a connection without the grant for the project.
    const hidden = async (entry, project, extra) => [entry.word, entry.record, entry.receipt, entry.evidence,
      entry.evidenceReceipt, project.id, project.name, ...extra];
    const secretsP1 = await hidden(scopes.p1, p1, [oldP1, 'amberold', 'amberevent']);
    const secretsP2 = await hidden(scopes.p2, p2, [oldP2, 'cobaltold', 'cobaltevent']);
    const absent = (value, secrets, label) => {
      const seen = text(value).toLowerCase();
      for (const secret of secrets) assert.ok(!seen.includes(secret.toLowerCase()), `${label} leaks ${secret}`);
    };

    const exportOf = async (who) => (await rpc(who, 'canonical_export_v2', { idempotency_key: uuid() })).snapshot;
    const ownerExport = async () => {
      await admin.query(`select set_config('request.jwt.claim.sub',$1,false)`, [userId]);
      return (await admin.query('select public.whimwren_user_canonical_export_v2($1,$2) v',
        [{ idempotency_key: uuid() }, hash()])).rows[0].v.snapshot;
    };
    const session = async (who, extra = {}) => rpc(who, 'mcp_restore', { context_key: 'global', response_view: 'structured', ...extra });
    const search = async (who) => {
      const opened = await session(who);
      const { query: _echo, ...result } = await rpc(who, 'mcp_search_context',
        { context_key: 'global', session_token: opened.session_token, query: SHARED, scope: 'all' });
      return result;
    };
    const ids = (rows, key = 'id') => new Set(rows.map((row) => row[key]));
    const listedProjects = async (who) => (await rpc(who, 'project_list_v2', {})).projects.map((project) => project.name).sort();
    const visibleRefs = async (who) => (await admin.query(
      `select whimwren_private.k_cont_visible_target_refs_v1($1,$2,'global',$3) v`, [userId, who.id, JSON.stringify(crossRefs)])).rows[0].v
      .map((ref) => ref.id);

    const grantRows = async () => ({
      raw: (await admin.query('select * from whimwren_private.raw_binding_grants_v1 order by binding_id')).rows,
      keys: (await admin.query('select id,context_keys,scopes from public.whimwren_agent_bindings order by id')).rows,
    });
    const catalog = async () => (await admin.query(`select p.oid::regprocedure::text signature,pg_get_userbyid(p.proowner) owner,
      p.prosecdef,p.proconfig,p.proacl::text acl from pg_proc p where p.oid=any($1::regprocedure[]) order by 1`, [CHANGED])).rows;
    const grantsBefore = await grantRows();
    const catalogBefore = await catalog();

    // Production keeps some function bodies with CRLF line breaks; the migration must still match them.
    for (const signature of CHANGED) {
      const body = (await admin.query('select pg_get_functiondef($1::regprocedure) v', [signature])).rows[0].v;
      await admin.query(body.replace(/\r?\n/g, '\r\n'));
      assert.ok((await admin.query('select pg_get_functiondef($1::regprocedure) v', [signature])).rows[0].v.includes('\r\n'), signature);
    }
    for (const name of held) await apply(name);
    await admin.query(`update public.whimwren_agent_bindings set revoked_at=now() where id=$1`, [revoked.id]);
    await admin.query(`update whimwren_private.authorizations_v12 set expires_at=now()-interval '1 minute' where binding_id=$1`, [expired.id]);

    await t.test('search all: a legacy connection finds daily records only', async () => {
      const found = await search(legacy);
      assert.deepEqual(found.scopes_searched, ['global']);
      assert.ok(text(found).includes(scopes.global.record), text(found));
      absent(found, [...secretsP1, ...secretsP2], 'legacy search');
    });

    await t.test('export: a legacy connection gets no project', async () => {
      const snapshot = await exportOf(legacy);
      assert.ok(text(snapshot).includes(scopes.global.record));
      absent(snapshot, [...secretsP1, ...secretsP2], 'legacy export');
    });

    await t.test('export: a daily-only connection gets no project', async () => {
      const snapshot = await exportOf(dailyOnly);
      assert.ok(text(snapshot).includes(scopes.global.record));
      absent(snapshot, [...secretsP1, ...secretsP2], 'daily export');
    });

    await t.test('export: a one-project connection gets daily and that project', async () => {
      const snapshot = await exportOf(one);
      assert.deepEqual(ids(snapshot.records), new Set([scopes.global.record, scopes.p1.record]));
      assert.deepEqual(ids(snapshot.projects, 'canonical_project_id'), new Set([p1.id]));
      assert.deepEqual(ids(snapshot.evidence, 'evidence_id'), new Set([scopes.global.evidence, scopes.p1.evidence]));
      assert.deepEqual(ids(snapshot.legacy_records, 'legacy_id'), new Set([oldP1]));
      assert.ok(snapshot.legacy_events.map((row) => String(row.legacy_id)).includes(oldP1Event));
      for (const secret of [scopes.p1.receipt, scopes.p1.evidenceReceipt]) assert.ok(snapshot.referenced_receipts.includes(secret));
      assert.ok(snapshot.events.some((event) => text(event.target_refs).includes(scopes.p1.record)));
      absent(snapshot, secretsP2, 'one-project export');
    });

    await t.test('project list: no raw grant for projects, no project', async () => {
      assert.deepEqual(await listedProjects(legacy), []);
      assert.deepEqual(await listedProjects(legacyNone), []);
    });

    await t.test('session start: record targets and refs stay inside the grant', async () => {
      for (const view of ['structured', 'work_log']) {
        const restored = await session(legacy, { response_view: view });
        assert.ok(text(restored).includes(scopes.global.record), text(restored));
        absent(restored, [...secretsP1, ...secretsP2], `legacy ${view}`);
      }
    });

    await t.test('reference ids are visible only inside the grant', async () => {
      assert.deepEqual(await visibleRefs(legacy), [scopes.global.record]);
    });

    await t.test('granted connections keep what they were granted', async () => {
      for (const [who, expected, secrets] of [[all, [scopes.global, scopes.p1, scopes.p2], []],
        [one, [scopes.global, scopes.p1], secretsP2], [dailyOnly, [scopes.global], [...secretsP1, ...secretsP2]]]) {
        const found = await search(who);
        for (const entry of expected) assert.ok(text(found).includes(entry.record), text(found));
        absent(found, secrets, 'granted search');
      }
      assert.deepEqual(await listedProjects(all), [p1.name, p2.name]);
      assert.deepEqual(await listedProjects(one), [p1.name]);
      assert.deepEqual(new Set(await visibleRefs(all)), new Set(crossRefs.map((ref) => ref.id)));
      assert.deepEqual(new Set(await visibleRefs(one)), new Set([scopes.global.record, scopes.p1.record]));
      const [mine, owner] = [await exportOf(all), await ownerExport()];
      for (const [section, key] of [['projects', 'canonical_project_id'], ['records', 'id'], ['legacy_projects', 'legacy_id'],
        ['legacy_records', 'legacy_id'], ['legacy_events', 'legacy_id'], ['evidence', 'evidence_id'], ['events', 'event_id']]) {
        assert.deepEqual(ids(mine[section], key), ids(owner[section], key), section);
      }
      assert.equal(mine.views_complete, owner.views_complete);
      assert.ok(text(await session(all)).includes(scopes.p2.record));
    });

    await t.test('the owner export stays complete', async () => {
      const snapshot = await ownerExport();
      const whole = text(snapshot);
      for (const value of [scopes.global.record, scopes.p1.record, scopes.p2.record, oldP1, oldP2, p1.id, p2.id,
        'amberevent', 'cobaltevent', scopes.p2.receipt, scopes.p2.evidence]) assert.ok(whole.includes(value), value);
      assert.ok(snapshot.legacy_events.map((row) => String(row.legacy_id)).includes(oldP2Event));
    });

    await t.test('a legacy connection without any raw grant is refused', async () => {
      for (const promise of [exportOf(legacyNone), session(legacyNone)]) await refused(promise, /resource_action_not_authorized/u);
      assert.deepEqual((await admin.query('select whimwren_private.binding_read_scopes_v2($1,$2) v', [userId, legacyNone.id])).rows[0].v, []);
    });

    await t.test('revoked and expired connections stay refused', async () => {
      for (const who of [revoked, expired]) {
        for (const promise of [exportOf(who), session(who), rpc(who, 'project_list_v2', {})]) {
          await refused(promise, /authorization_revoked_or_expired|binding_not_authorized|invalid_binding_or_context/u);
        }
      }
    });

    await t.test('the migration changes no grant, key list, owner, privilege or setting', async () => {
      const after = await grantRows();
      assert.deepEqual(after.raw, grantsBefore.raw);
      assert.deepEqual(after.keys, grantsBefore.keys);
      assert.deepEqual(await catalog(), catalogBefore);
    });

    await t.test('the projection builder shape still passes its refresh check', async () => {
      // Same shape as production: no v12 row, '*', one raw grant on global read.
      await admin.query(`insert into whimwren_private.projection_builder_grants(binding_id,user_id,target_scope,projection_key,granted_by)
        values($1,$2,'global','global.__aggregate__','fixture')`, [legacy.id, userId]);
      const row = (await admin.query(`select (whimwren_private.projection_refresh_builder_binding($1,'global.__aggregate__')).id v`,
        [legacy.token])).rows[0];
      assert.equal(row.v, legacy.id);
    });

    await t.test('patched functions no longer carry CRLF line breaks', async () => {
      assert.equal(held.length, 1, 'the migration under test is present');
      const left = (await admin.query(`select s from unnest($1::text[]) s
        where strpos(pg_get_functiondef(s::regprocedure),chr(13))>0`, [CHANGED])).rows;
      assert.deepEqual(left, []);
    });
  } finally {
    await Promise.allSettled(clients.map((client) => client.end()));
    await stopCluster(server);
    await removeTestDirectory(directory);
  }
});
