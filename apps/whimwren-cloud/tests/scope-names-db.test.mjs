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
import { SCOPE_NAMES_MODULE as names } from './scope-names-fixture.mjs';

// ScopeModel v0.1 §8 step 2, §9 rows 6, 9 and 13: the database and the pages show the same scope names,
// the profile scope can be queried on the saved-notes page, and renaming changes no stored grant.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MIGRATION = '20261223210000_scope_names_v1.sql';
const uuid = () => crypto.randomUUID();
const hash = () => crypto.randomBytes(32).toString('hex');

test('scope names in the database', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'whimwren-scope-names-'));
  const server = newCluster({
    databaseDir: directory, user: 'postgres', password: hash(),
    initdbFlags: [...EPHEMERAL_INITDB_FLAGS, '--locale=C', '--encoding=UTF8'],
    persistent: false, postgresFlags: [...EPHEMERAL_POSTGRES_FLAGS],
    onLog() {}, onError(message) { process.stderr.write(`${message}\n`); },
  });
  let admin;
  try {
    await startCluster(server);
    admin = server.getPgClient();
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
    const migrations = (await fs.readdir(path.join(root, 'supabase/migrations'))).filter((name) => name.endsWith('.sql')).sort();
    const apply = async (list) => {
      for (const name of list) {
        if (name === CV1_STOP) await testCredentialsToCv2(admin);
        try { await admin.query(await fs.readFile(path.join(root, 'supabase/migrations', name), 'utf8')); }
        catch (error) { throw new Error(`Migration ${name}: ${error.message}`, { cause: error }); }
      }
    };
    await apply(migrations.filter((name) => name < MIGRATION));
    await allowRawTestBindings(admin);
    await allowTestIssuerCredentials(admin);

    // An existing connection that holds only the everyday scope.
    const owner = uuid(), issuer = hash(), resource = 'https://mcp.example.invalid/mcp';
    await admin.query(`insert into auth.users(id,email,email_confirmed_at) values($1,'owner@example.invalid',now())`, [owner]);
    await admin.query('insert into whimwren_private.authorization_issuers_v12(token_hash,resource,name) values($1,$2,$3)', [issuer, resource, 'Fixture issuer']);
    const binding = (await admin.query(`insert into public.whimwren_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys)
      values($1,'fixture','Everyday only',$2,array['context:read'],array['global']) returning id`, [owner, hash()])).rows[0].id;
    await admin.query('begin');
    await admin.query('select whimwren_private.authorization_writer_guard_v2($1)', [owner]);
    const request = (await admin.query(`insert into whimwren_private.authorization_requests_v12
      (owner_id,issuer_hash,request_digest,client_id,client_name,redirect_uri,resource,requested_scopes,eligible,status)
      values($1,$2,$3,'fixture','Fixture','https://client.example.invalid/callback',$4,array['context:read'],'[]'::jsonb,'approved') returning id`,
      [owner, issuer, hash(), resource])).rows[0].id;
    await admin.query(`insert into whimwren_private.authorizations_v12(binding_id,request_id,owner_id,client_id,client_name,resource,expires_at)
      values($1,$2,$3,'fixture','Fixture',$4,now()+interval '1 day')`, [binding, request, owner, resource]);
    await admin.query(`insert into whimwren_private.authorization_entries_v12(binding_id,resource_kind,resource_id,environment,actions)
      values($1,'scope','global','canonical',array['read'])`, [binding]);
    await admin.query('commit');
    const grants = async () => (await admin.query('select to_jsonb(e) v from whimwren_private.authorization_entries_v12 e order by 1')).rows;
    const before = await grants();
    assert.equal(before.length, 1);
    await apply(migrations.filter((name) => name >= MIGRATION));

    await t.test('stored grants are unchanged by the rename', async () => assert.deepEqual(await grants(), before));

    await t.test('the authorization list shows the names the pages show', async () => {
      const text = JSON.stringify((await admin.query(
        `select to_jsonb(r) v from whimwren_private.authorization_resources_v2($1,array['context:read']) r`, [owner])).rows);
      for (const id of names.PERSONAL_SCOPE_IDS) assert.ok(text.includes(`"${names.scopeName(id)}"`), `${id}: ${text.slice(0, 600)}`);
    });

    await t.test('one function names both scopes and callers cannot execute it directly', async () => {
      const name = async (id) => (await admin.query('select whimwren_private.scope_display_name_v1($1) v', [id])).rows[0].v;
      for (const id of names.PERSONAL_SCOPE_IDS) assert.equal(await name(id), names.scopeName(id));
      assert.equal(await name('project:*'), null);
      for (const role of ['anon', 'authenticated', 'service_role'])
        assert.equal((await admin.query(`select has_function_privilege($1,'whimwren_private.scope_display_name_v1(text)','execute') v`, [role])).rows[0].v, false, role);
    });

    await t.test('no installed function still spells an old name or re-types a current one', async () => {
      const using = async (pattern) => (await admin.query('select p.proname f from pg_proc p where p.prosrc ~ $1 order by 1', [pattern])).rows.map((row) => row.f);
      assert.deepEqual(await using('个人记录|个人记忆|通用内容|全局视图'), []);
      assert.deepEqual(await using(`'(个人资料|日常)'`), ['scope_display_name_v1']);
    });

    await t.test('the saved-notes query accepts the profile scope and returns only that scope', async () => {
      const insert = (scope, type, title, fields) => admin.query(`insert into public.whimwren_memories(user_id,scope,canonical_scope,record_type,
        record_schema_version,lifecycle_status,title,content,type_fields,relations,source_refs,authority,confidence,confidence_reason,content_hash)
        values($1,'global',$2,$3,1,'active',$4,$4,$5,'{}','{}','user_explicit',1,'Synthetic isolated fixture',encode(sha256(convert_to($4,'UTF8')),'hex'))`,
      [owner, scope, type, title, fields]);
      await insert('profile', 'profile_fact', 'Profile only text', { fact_kind: 'preference', constraint: false });
      await insert('global', 'note', 'Everyday only text', { note_kind: 'fact' });
      const read = async (scope) => {
        await admin.query('begin');
        try {
          await admin.query(`select set_config('request.jwt.claim.sub',$1,true),set_config('request.jwt.claims',$2,true)`,
            [owner, JSON.stringify({ sub: owner, role: 'authenticated', aal: 'aal1' })]);
          await admin.query('set local role authenticated');
          return JSON.stringify((await admin.query('select public.whimwren_imprint_read_v1($1) v', [{ view: 'all', scope }])).rows[0].v);
        } finally { await admin.query('rollback'); }
      };
      const profile = await read('profile'), everyday = await read('global');
      assert.ok(profile.includes('Profile only text') && !profile.includes('Everyday only text'), profile.slice(0, 600));
      assert.ok(everyday.includes('Everyday only text') && !everyday.includes('Profile only text'), everyday.slice(0, 600));
      await assert.rejects(read('nowhere'), (error) => error.code === '22023');
    });
  } finally {
    await admin?.end().catch(() => {});
    await stopCluster(server);
    await removeTestDirectory(directory);
  }
});
