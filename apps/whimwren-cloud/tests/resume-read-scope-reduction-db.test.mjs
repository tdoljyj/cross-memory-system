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

// Task 06f340c3: the migration only makes session resume cheaper. Every connection must read exactly the scopes it
// read before, and the new one-action check must answer as the read branch of authorization_effective_actions_v13.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const uuid = () => crypto.randomUUID();
const hash = () => crypto.randomBytes(32).toString('hex');
const MIGRATION_SUFFIX = '_resume_read_scope_reduction_v1.sql';
const PATCHED = [
  'whimwren_private.binding_read_scopes_v2(uuid,uuid)',
  'whimwren_private.decision_notice_live_v1(uuid,uuid,text,uuid,integer)',
];
const claims = (sub, signedInAt) => ({ sub, role: 'authenticated', session_id: 'resume-read-db', aal: 'aal1',
  amr: [{ method: 'password', timestamp: signedInAt }] });

test('resume read reduction: every connection reads the same scopes as before', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'whimwren-resume-read-'));
  const server = newCluster({
    databaseDir: directory, user: 'postgres', password: hash(),
    initdbFlags: [...EPHEMERAL_INITDB_FLAGS, '--locale=C', '--encoding=UTF8'],
    persistent: false, postgresFlags: [...EPHEMERAL_POSTGRES_FLAGS],
    onLog() {}, onError(message) { process.stderr.write(`${message}\n`); },
  });
  const clients = [];
  try {
    await startCluster(server);
    const connect = async () => {
      const db = server.getPgClient();
      clients.push(db);
      await db.connect();
      return db;
    };
    const admin = await connect();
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
    assert.equal(held.length, 1, 'the migration under test is present');
    for (const name of migrations) if (name < held[0]) await apply(name);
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
      return `project:${id}`;
    };
    const p1 = await makeProject('Amberharbor');
    const p2 = await makeProject('Cobaltglacier');

    const issuer = hash();
    const resource = 'https://mcp.example.invalid/mcp';
    await admin.query('insert into whimwren_private.authorization_issuers_v12(token_hash,resource,name) values($1,$2,$3)',
      [issuer, resource, 'Fixture issuer']);
    const ALL_SCOPES = ['context:read', 'context:write', 'audit:read'];
    const bindings = new Map();
    const binding = async (name, { scopes = ALL_SCOPES, keys = ['*'] } = {}) => {
      const id = (await admin.query(`insert into public.whimwren_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys)
        values($1,'fixture',$2,$3,$4,$5) returning id`, [userId, name, hash(), scopes, keys])).rows[0].id;
      bindings.set(name, id);
      return id;
    };
    // A v12 connection without the source protocol: the entries alone decide.
    const connection = async (name, entries, options) => {
      const id = await binding(name, options);
      await admin.query('begin');
      try {
        await admin.query('select whimwren_private.authorization_writer_guard_v2($1)', [userId]);
        const request = (await admin.query(`insert into whimwren_private.authorization_requests_v12
          (owner_id,issuer_hash,request_digest,client_id,client_name,redirect_uri,resource,requested_scopes,eligible,status)
          values($1,$2,$3,'fixture','Fixture','https://client.example.invalid/callback',$4,$5,'[]'::jsonb,'approved') returning id`,
          [userId, issuer, hash(), resource, ALL_SCOPES])).rows[0].id;
        await admin.query(`insert into whimwren_private.authorizations_v12
          (binding_id,request_id,owner_id,client_id,client_name,resource,expires_at)
          values($1,$2,$3,'fixture','Fixture',$4,now()+interval '1 day')`, [id, request, userId, resource]);
        for (const [scope, actions] of entries) {
          await admin.query(`insert into whimwren_private.authorization_entries_v12
            (binding_id,resource_kind,resource_id,environment,actions) values($1,'scope',$2,'canonical',$3)`, [id, scope, actions]);
        }
        await admin.query('commit');
      } catch (error) { await admin.query('rollback'); throw error; }
      return id;
    };
    const every = [['global', ['read', 'write', 'audit']], [p1, ['read', 'write', 'audit']], [p2, ['read', 'write', 'audit']]];
    await connection('All projects', every);
    await connection('One project', every.slice(0, 2));
    await connection('Daily only', every.slice(0, 1));
    await connection('Read is not granted everywhere', [['global', ['read']], [p1, ['write']], [p2, ['audit']]]);
    await connection('Without context:read', every, { scopes: ['context:write', 'audit:read'] });
    await connection('Narrow context keys', every, { keys: ['global', p1] });
    await connection('Macro and special entries', [['contexts:*', ['read']], ['owned-project-contexts:future', ['read']], ['global', ['read']]]);
    const expired = await connection('Expired', every);
    const revoked = await connection('Revoked', every);
    const lapsedBinding = await connection('Binding expired', every);
    await binding('Legacy', { scopes: ['context:read', 'audit:read'] });
    await binding('Legacy narrow keys', { scopes: ['context:read'], keys: ['global'] });

    // Connections made through the real consent flow use the source protocol, where an entry can stop being effective.
    // Times come from the database clock: test code does not read the host clock.
    const clock = (await admin.query(`select floor(extract(epoch from now()))::int - 30 signed_in,
      to_jsonb(now()+interval '1 hour')#>>'{}' later`)).rows[0];
    const human = await connect();
    await human.query('set role authenticated');
    await human.query("select set_config('request.jwt.claim.sub',$1,false),set_config('request.jwt.claims',$2,false)",
      [userId, JSON.stringify(claims(userId, clock.signed_in))]);
    const consent = async (name, selected) => {
      const request = (await human.query('select public.whimwren_authorization_prepare_v12($1,$2::jsonb) value', [issuer, JSON.stringify({
        request_digest: hash(), client_id: `resume-read-${bindings.size}`, client_name: 'Fixture',
        redirect_uri: 'https://client.example.invalid/cb', resource, requested_scopes: ALL_SCOPES })])).rows[0].value;
      const result = (await human.query('select public.whimwren_authorization_approve_v12($1,$2,$3,$4::jsonb,$5,$6) value',
        [issuer, request.request_id, request.version, JSON.stringify(selected), hash(), clock.later])).rows[0].value;
      assert.ok(result.binding_id, JSON.stringify(result));
      bindings.set(name, result.binding_id);
      return result.binding_id;
    };
    const scope = (resource_id, actions) => ({ resource_kind: 'scope', resource_id, environment: 'canonical', actions });
    await consent('Consent exact', [scope('global', ['read']), scope(p1, ['read', 'write'])]);
    await consent('Consent all contexts', [scope('contexts:*', ['read', 'write', 'audit'])]);
    await consent('Consent write only', [scope('global', ['write'])]);
    const lapsed = await consent('Consent lapsed sources', [scope('global', ['read']), scope(p2, ['read'])]);
    assert.ok((await admin.query('select 1 from whimwren_private.authorization_source_bindings_v2 where binding_id=$1 and source_protocol',
      [lapsed])).rowCount, 'the consent fixture really uses the source protocol');
    await admin.query("update whimwren_private.authorization_sources_v2 set expires_at=clock_timestamp()-interval '1 second' where binding_id=$1", [lapsed]);

    await admin.query('update public.whimwren_agent_bindings set revoked_at=now() where id=$1', [revoked]);
    await admin.query("update whimwren_private.authorizations_v12 set expires_at=now()-interval '1 minute' where binding_id=$1", [expired]);

    await admin.query("update public.whimwren_agent_bindings set expires_at=now()-interval '1 minute' where id=$1", [lapsedBinding]);

    const outcome = async (sql, values) => {
      try { return { value: (await admin.query(sql, values)).rows[0].v }; }
      catch (error) { return { error: `${error.code} ${error.message}` }; }
    };
    const readScopes = async () => {
      const seen = {};
      for (const [name, id] of bindings) {
        const result = await outcome('select whimwren_private.binding_read_scopes_v2($1,$2) v', [userId, id]);
        seen[name] = result.value ? { value: [...result.value].sort() } : result;
      }
      return seen;
    };
    const catalog = async () => (await admin.query(`select p.oid::regprocedure::text signature,pg_get_userbyid(p.proowner) owner,
      p.prosecdef,p.provolatile,p.proconfig,p.proacl::text acl from pg_proc p where p.oid=any($1::regprocedure[]) order by 1`, [PATCHED])).rows;

    const before = await readScopes();
    const catalogBefore = await catalog();
    // Production keeps some function bodies with CRLF line breaks; the migration must still match them.
    for (const signature of PATCHED) {
      const body = (await admin.query('select pg_get_functiondef($1::regprocedure) v', [signature])).rows[0].v;
      await admin.query(body.replace(/\r?\n/g, '\r\n'));
    }
    await apply(held[0]);

    await t.test('the fixture distinguishes the connections', () => {
      assert.deepEqual(before['All projects'].value, ['global', p1, p2].sort(), JSON.stringify(before));
      assert.deepEqual(before['One project'].value, ['global', p1].sort());
      assert.equal(before['Binding expired'].value?.length ?? 0, 0, JSON.stringify(before['Binding expired']));
      assert.deepEqual(before['Read is not granted everywhere'].value, ['global']);
      assert.ok(before['Consent exact'].value.includes(p1) && !before['Consent exact'].value.includes(p2), JSON.stringify(before));
      assert.ok(!before['Consent lapsed sources'].value?.includes(p2), JSON.stringify(before['Consent lapsed sources']));
    });

    await t.test('binding_read_scopes_v2 answers as before for every connection', async () => {
      assert.deepEqual(await readScopes(), before);
    });

    const compareOneAction = async () => {
      const entries = (await admin.query("select distinct resource_id from whimwren_private.authorization_entries_v12 where resource_kind='scope'")).rows;
      const candidates = new Set(['global', p1, p2, 'profile', 'contexts:*', 'project:*', 'owned-project-records:future',
        'owned-project-contexts:future', `project:${uuid()}`, ...entries.map((row) => row.resource_id)]);
      let readable = 0;
      for (const [name, id] of [...bindings, ['Unknown', uuid()]]) {
        for (const candidate of candidates) {
          const old = await outcome(`select coalesce('read'=any(whimwren_private.authorization_effective_actions_v13(
            $1,'scope',$2,'canonical')),false) v`, [id, candidate]);
          const now = await outcome('select whimwren_private.binding_scope_readable_v1($1,$2) v', [id, candidate]);
          assert.deepEqual(now, old, `${name} ${candidate}`);
          if (now.value === true) readable += 1;
        }
      }
      return readable;
    };

    await t.test('the one-action check equals the read branch for every connection and scope', async () => {
      const readable = await compareOneAction();
      assert.ok(readable >= 8, `only ${readable} readable pairs`);
    });

    await t.test('it still equals the read branch once the account is banned', async () => {
      await admin.query("update auth.users set banned_until=now()+interval '1 day' where id=$1", [userId]);
      try { assert.equal(await compareOneAction(), 0); }
      finally { await admin.query('update auth.users set banned_until=null where id=$1', [userId]); }
    });

    // A later migration that changes the read branch or the patched functions must keep these answers.
    await t.test('later migrations keep the same answers', async () => {
      for (const name of migrations) if (name > held[0]) await apply(name);
      assert.deepEqual(await readScopes(), before);
      await compareOneAction();
    });

    await t.test('owner, privileges and settings of the patched functions are unchanged; the helper is not callable', async () => {
      assert.deepEqual(await catalog(), catalogBefore);
      const notice = (await admin.query('select pg_get_functiondef($1::regprocedure) v', [PATCHED[1]])).rows[0].v;
      assert.ok(notice.includes('(select whimwren_private.binding_read_scopes_v2(p_user,p_binding))'));
      for (const role of ['anon', 'authenticated', 'service_role', 'authenticator']) {
        assert.equal((await admin.query(
          "select has_function_privilege($1,'whimwren_private.binding_scope_readable_v1(uuid,text)','execute') v", [role])).rows[0].v, false, role);
      }
    });
  } finally {
    await Promise.allSettled(clients.map((client) => client.end()));
    await stopCluster(server);
    await removeTestDirectory(directory);
  }
});
