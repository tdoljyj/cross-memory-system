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
import { loadContinuityWorker } from './worker-continuity-loader.mjs';

// Task 00bc04ad: whimwren_rules_brief against every migration. The Worker runs
// as in production; only PostgREST is replaced by the gateway role's own SQL.

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const uuid = () => crypto.randomUUID();
const hash = () => crypto.randomBytes(32).toString('hex');
const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');
const env = { WHIMWREN_DB_GATEWAY_TOKEN: 'test-worker-gateway', ASSETS: { fetch: async () => new Response('Not found', { status: 404 }) } };
const ctx = { waitUntil() {}, passThroughOnException() {} };

test('the rules brief is resume read without writing', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'whimwren-rules-brief-'));
  const server = newCluster({
    databaseDir: directory, user: 'postgres', password: hash(),
    initdbFlags: [...EPHEMERAL_INITDB_FLAGS, '--locale=C', '--encoding=UTF8'],
    persistent: false, postgresFlags: [...EPHEMERAL_POSTGRES_FLAGS],
    onLog() {}, onError(message) { process.stderr.write(`${message}\n`); },
  });
  const clients = [];
  const previousFetch = globalThis.fetch;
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
    for (const name of (await fs.readdir(path.join(root, 'supabase/migrations'))).filter((entry) => entry.endsWith('.sql')).sort()) {
      try { await admin.query(await fs.readFile(path.join(root, 'supabase/migrations', name), 'utf8')); }
      catch (error) { throw new Error(`Migration ${name}: ${error.message}`, { cause: error }); }
    }
    await allowRawTestBindings(admin);
    await allowTestIssuerCredentials(admin);

    const issuer = hash();
    const resource = 'https://mcp.example.invalid/mcp';
    await admin.query('insert into whimwren_private.authorization_issuers_v12(token_hash,resource,name) values($1,$2,$3)',
      [issuer, resource, 'Fixture issuer']);
    const account = async (email) => {
      const id = uuid();
      await admin.query('insert into auth.users(id,email,email_confirmed_at) values($1,$2,now())', [id, email]);
      return id;
    };
    const owner = await account('owner@example.invalid');
    const stranger = await account('stranger@example.invalid');
    // context_keys always holds '*': the itemized grant, not the key list, must decide.
    const connection = async (userId, name, entries) => {
      const token = `whimwren_bnd_${crypto.randomBytes(32).toString('base64url')}`;
      const id = (await admin.query(`insert into public.whimwren_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys)
        values($1,'fixture',$2,$3,array['context:read','context:write','audit:read'],array['*']) returning id`,
      [userId, name, sha256(token)])).rows[0].id;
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
          values($1,$2,$3,'fixture','Fixture',$4,now()+interval '1 day')`, [id, request, userId, resource]);
        for (const [scope, actions] of Object.entries(entries)) {
          await admin.query(`insert into whimwren_private.authorization_entries_v12
            (binding_id,resource_kind,resource_id,environment,actions) values($1,'scope',$2,'canonical',$3)`, [id, scope, actions]);
        }
        await admin.query('commit');
      } catch (error) { await admin.query('rollback'); throw error; }
      return { id, token, tokenHash: sha256(token) };
    };
    const rw = ['read', 'write', 'audit'];
    const both = await connection(owner, 'Both', { global: rw, profile: rw });
    const daily = await connection(owner, 'Daily only', { global: rw });
    const profileOnly = await connection(owner, 'Profile only', { profile: ['read'] });
    const otherAccount = await connection(stranger, 'Stranger', { global: rw, profile: rw });

    const gateway = server.getPgClient();
    clients.push(gateway);
    await gateway.connect();
    await setWorkerGatewayCaller(gateway);
    const rpc = async (who, name, input) => (await gateway.query(input === undefined
      ? `select public.whimwren_${name}($1) v` : `select public.whimwren_${name}($1,$2) v`,
    input === undefined ? [who.tokenHash] : [who.tokenHash, input])).rows[0].v;
    const create = async (who, scope, type, title, content, typeFields) => {
      const result = await rpc(who, 'record_mutate', { operation: 'create', record_type: type,
        record_schema_version: 1, lifecycle_status: 'active', scope, idempotency_key: uuid(),
        authority: 'user_explicit', user_confirmed: true, confidence_reason: 'fixture', source_refs: [],
        source_unavailable_reason: 'fixture', mutation: { title, content, type_fields: typeFields } });
      assert.equal(result.status, 'committed', JSON.stringify(result));
      return result.target_refs[0].id;
    };
    const fact = (who, title, content) => create(who, 'profile', 'profile_fact', title, content, { fact_kind: 'preference', constraint: true });
    const decision = (who, title, content) => create(who, 'global', 'decision', title, content, { rationale: `${title} reason`, constraint: true });

    const personal = await fact(both, 'Answer briefly', 'PERSONAL-BODY answer briefly.\nSecond line.');
    const shortRule = await decision(both, 'Short global rule', 'Short global body.');
    const longRule = await decision(both, 'Long global rule', `LONG-HEAD ${'detail '.repeat(100)}LONG-END`);
    await create(both, 'global', 'note', 'Not a rule', 'ORDINARY-NOTE', { note_kind: 'fact' });
    const foreign = await decision(otherAccount, 'Stranger rule', 'STRANGER-BODY');

    // Every row of every application table, so that "writes nothing" is literal.
    const tables = (await admin.query(`select format('%I.%I',n.nspname,c.relname) name from pg_class c
      join pg_namespace n on n.oid=c.relnamespace where c.relkind in ('r','p')
      and n.nspname in ('public','whimwren_private','auth') order by 1`)).rows.map((row) => row.name);
    const state = async () => Object.fromEntries(await Promise.all(tables.map(async (name) => [name,
      (await admin.query(`select count(*)::int n, md5(coalesce(string_agg(x::text,'|' order by x::text),'')) d from ${name} x`)).rows[0]])));

    const resumed = (who, view) => rpc(who, 'mcp_restore', { context_key: 'global', constraint_view: view });

    await t.test('the same rules as session resume, personal in full and the rest as its index entries', async () => {
      for (const [who, label] of [[both, 'both'], [daily, 'daily'], [otherAccount, 'stranger']]) {
        const before = await state();
        const brief = await rpc(who, 'rules_brief_v1');
        assert.deepEqual(await state(), before, `${label}: the brief writes nothing`);
        const full = await resumed(who, 'full');
        const index = await resumed(who, 'index');
        assert.equal(brief.status, 'ok');
        assert.deepEqual(brief.unread_scopes, full.unread_scopes ?? [], label);
        assert.deepEqual(brief.active_constraints.map((rule) => rule.id), full.active_constraints.map((rule) => rule.id), label);
        for (const [position, rule] of brief.active_constraints.entries()) {
          assert.deepEqual(rule, rule.scope === 'profile' ? full.active_constraints[position] : index.active_constraints[position], label);
        }
      }
      // The comparison above would pass on empty lists.
      const ids = async (who) => new Set((await rpc(who, 'rules_brief_v1')).active_constraints.map((rule) => rule.id));
      assert.deepEqual(await ids(both), new Set([personal, shortRule, longRule]));
      assert.deepEqual(await ids(daily), new Set([shortRule, longRule]));
      assert.deepEqual(await ids(otherAccount), new Set([foreign]));
      assert.ok(tables.some((name) => name.endsWith('audit_receipts')) && tables.some((name) => name.endsWith('sessions')));
    });

    await t.test('only the Worker gateway role runs it', async () => {
      const door = 'public.whimwren_rules_brief_v1(text)';
      const granted = (await admin.query(`select r.rolname from unnest(array['anon','authenticated','service_role','authenticator','clued_worker_gateway','whimwren_worker_gateway']) r(rolname)
        where has_function_privilege(r.rolname,$1,'execute')`, [door])).rows.map((row) => row.rolname);
      assert.deepEqual(granted, ['clued_worker_gateway', 'whimwren_worker_gateway'], door);
      // B8 dropped the old-name shell of this door.
      assert.equal((await admin.query(`select to_regprocedure('public.clued_rules_brief_v1(text)') is null as gone`)).rows[0].gone, true);
    });

    // PostgREST stand-in: the Worker's own RPC body, run by the gateway role.
    globalThis.fetch = async (input, init = {}) => {
      const name = /\/rpc\/([a-z0-9_]+)$/u.exec(String(input))?.[1];
      assert.ok(['whimwren_rules_brief_v1', 'whimwren_authorization_status_v12'].includes(name), String(input));
      const body = JSON.parse(init.body);
      try {
        return Response.json((await gateway.query(`select public.${name}($1) v`, [body.p_token_hash])).rows[0].v);
      } catch (error) {
        return Response.json({ code: error.code, message: error.message }, { status: error.code === '42501' ? 401 : 400 });
      }
    };
    const worker = await loadContinuityWorker();
    const call = async (who, args) => {
      const response = await worker.fetch(new Request('https://whimwren.test/mcp', {
        method: 'POST', headers: { authorization: `Bearer ${who.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'whimwren_rules_brief', arguments: args } }),
      }), env, ctx);
      return { status: response.status, body: await response.json() };
    };
    const text = async (who) => {
      const { status, body } = await call(who, { event: 'SessionStart', client_session_id: 'host-session', force: true });
      assert.equal(status, 200, JSON.stringify(body));
      return JSON.parse(body.result.content[0].text).hookSpecificOutput.additionalContext;
    };
    const fingerprint = (value) => /whimwren-rules:([0-9a-f]{16})$/u.exec(value)?.[1];

    await t.test('through the Worker: what each connection is told', async () => {
      const all = await text(both);
      assert.ok(all.includes('│ PERSONAL-BODY answer briefly.\n│ Second line.'), all);
      assert.ok(all.includes(personal) && all.includes(shortRule) && all.includes(longRule));
      assert.ok(all.includes('LONG-HEAD') && !all.includes('LONG-END'), 'a long global rule is only its summary');
      assert.ok(!all.includes('ORDINARY-NOTE') && !all.includes('STRANGER-BODY') && !all.includes('缺 profile'));

      const noProfile = await text(daily);
      assert.ok(noProfile.includes('个人规矩没读到，缺 profile 读权限。'), noProfile);
      assert.ok(!noProfile.includes('PERSONAL-BODY') && !noProfile.includes('Answer briefly') && !noProfile.includes(personal));
      assert.ok(noProfile.includes(shortRule));

      const theirs = await text(otherAccount);
      assert.ok(theirs.includes(foreign));
      for (const id of [personal, shortRule, longRule]) assert.ok(!theirs.includes(id));

      const noGlobal = await text(profileOnly);
      assert.ok(noGlobal.includes('全局规矩没读到，缺 global 读权限。') && noGlobal.includes('PERSONAL-BODY'), noGlobal);
    });

    await t.test('an unchanged rule set keeps its fingerprint; a new rule changes it', async () => {
      const first = fingerprint(await text(both));
      assert.ok(first);
      assert.equal(fingerprint(await text(both)), first);
      await decision(both, 'Added later', 'Added body.');
      assert.notEqual(fingerprint(await text(both)), first);
    });

    await t.test('without global read nothing claims there are no rules, and profile rules still arrive', async () => {
      // The real consent path: prepare and approve by the signed-in account.
      const projectId = uuid();
      await admin.query('insert into public.whimwren_projects(id,user_id,name,normalized_name,context_key) values($1,$2,$3,$3,$4)',
        [projectId, owner, 'brief project', `project:${projectId}`]);
      const page = server.getPgClient();
      clients.push(page);
      await page.connect();
      await page.query('set role authenticated');
      await page.query(`select set_config('request.jwt.claim.sub',$1,false),set_config('request.jwt.claims',$2,false)`,
        [owner, JSON.stringify({ sub: owner })]);
      const space = (await page.query('select public.whimwren_development_owner_v14($1) v',
        [{ op: 'context_create', name: 'Brief context', project_id: projectId, environment: 'test', idempotency_key: uuid() }])).rows[0].v.result.id;
      const approve = async (selected) => {
        const prepared = (await page.query('select public.whimwren_authorization_prepare_v12($1,$2) v', [issuer, {
          request_digest: hash(), client_id: 'brief-client', client_name: 'Brief client',
          redirect_uri: 'https://client.example.invalid/callback', resource, requested_scopes: ['context:read'] }])).rows[0].v;
        const token = `whimwren_bnd_${crypto.randomBytes(32).toString('base64url')}`;
        const expires = (await admin.query(`select (now()+interval '1 day')::text v`)).rows[0].v;
        await page.query('select public.whimwren_authorization_approve_v12($1,$2,$3,$4,$5,$6) v',
          [issuer, prepared.request_id, prepared.version, JSON.stringify(selected), sha256(token), expires]);
        return { token, tokenHash: sha256(token) };
      };
      const context = { resource_kind: 'context', resource_id: space, environment: 'test', actions: ['read'] };
      const profile = { resource_kind: 'scope', resource_id: 'profile', environment: 'canonical', actions: ['read'] };
      const contextOnly = await approve([context]);
      const contextAndProfile = await approve([context, profile]);
      const profileAlone = await approve([profile]);

      for (const [who, label, unread] of [[contextOnly, 'context only', ['global', 'profile']],
        [contextAndProfile, 'context and profile', ['global']], [profileAlone, 'profile only', ['global']]]) {
        const before = await state();
        const brief = await rpc(who, 'rules_brief_v1');
        assert.deepEqual(await state(), before, `${label}: the brief writes nothing`);
        assert.equal(brief.status, 'global_unread', label);
        assert.deepEqual(brief.unread_scopes, unread, label);
        assert.deepEqual(brief.active_constraints.map((rule) => rule.id), unread.includes('profile') ? [] : [personal], label);
        const value = await text(who);
        assert.ok(value.includes('全局规矩没读到，缺 global 读权限。'), value);
        assert.ok(!value.includes('没有长期规矩') && !value.includes('whimwren-rules:'), value);
        assert.equal(value.includes('个人规矩没读到，缺 profile 读权限。'), unread.includes('profile'), value);
        assert.equal(value.includes('PERSONAL-BODY'), !unread.includes('profile'), value);
        assert.ok(!value.includes(shortRule) && !value.includes(longRule), value);
      }
      // The profile rules are the ones resume itself returns for that context.
      const full = await rpc(contextAndProfile, 'mcp_restore', { context_key: 'profile', constraint_view: 'full' });
      assert.deepEqual((await rpc(contextAndProfile, 'rules_brief_v1')).active_constraints, full.active_constraints);
    });

    // Seeds an Event as written before the guard, through the context's own session.
    const holdBack = async (who, contextKey) => {
      const session = await rpc(who, 'mcp_restore', { context_key: contextKey });
      const seeded = (await admin.query('select whimwren_private.whimwren_mcp_append_event_unguarded($1,$2) v', [who.tokenHash, {
        context_key: contextKey, session_token: session.session_token, base_version: session.version,
        event_type: 'decision', payload: { title: 'unhandled' }, idempotency_key: uuid() }])).rows[0].v;
      assert.equal(seeded.status, 'appended', JSON.stringify(seeded));
    };
    const ruleIds = (value) => value.active_constraints.map((rule) => rule.id);

    await t.test('personal rules held back by an unhandled event are announced', async () => {
      // Only creation is limited to profile facts: a Decision moved into profile stays a resident rule there.
      const moved = await decision(both, 'Moved to profile', 'MOVED-BODY');
      const reclassified = await rpc(both, 'record_mutate', { operation: 'reclassify_scope', record_type: 'decision',
        record_schema_version: 1, id: moved, base_version: 1, lifecycle_status: 'active', scope: 'profile',
        idempotency_key: uuid(), authority: 'user_explicit', user_confirmed: true, confidence_reason: 'fixture',
        reclassification_reason: 'fixture' });
      assert.equal(reclassified.status, 'committed', JSON.stringify(reclassified));
      const unblocked = await rpc(both, 'rules_brief_v1');
      assert.ok(ruleIds(unblocked).includes(moved));

      await holdBack(both, 'profile');
      const full = await resumed(both, 'full');
      assert.ok(!ruleIds(full).includes(moved), 'resume withholds the personal rule');
      const before = await state();
      const brief = await rpc(both, 'rules_brief_v1');
      assert.deepEqual(await state(), before, 'the second restore writes nothing either');
      assert.ok(!ruleIds(brief).includes(moved));
      assert.deepEqual(brief.blocked, ['profile'], 'a list with a personal rule missing must not pass for complete');
      assert.deepEqual(unblocked.blocked, []);
      const value = await text(both);
      assert.ok(value.includes('有个人规矩被未处理事件挡住，清单不完整') && value.includes('context_key=profile'), value);
      assert.ok(!value.includes('有全局'), value);

      // Without profile read nothing about profile is reported.
      assert.deepEqual((await rpc(daily, 'rules_brief_v1')).blocked, []);
      assert.ok(!(await text(daily)).includes('清单不完整'));

      // Without global read the profile resume reports it, as before.
      assert.deepEqual((await rpc(profileOnly, 'rules_brief_v1')).blocked, ['profile']);

      // Neither on the other account, then Global only.
      assert.deepEqual((await rpc(otherAccount, 'rules_brief_v1')).blocked, []);
      await holdBack(otherAccount, 'global');
      assert.deepEqual((await rpc(otherAccount, 'rules_brief_v1')).blocked, ['global']);
      assert.ok((await text(otherAccount)).includes('有全局规矩被未处理事件挡住，清单不完整'));
    });

    // Last to change resume itself: it puts the function back.
    await t.test('a failed profile check fails the read instead of reporting nothing held back', async () => {
      await admin.query('alter function public.whimwren_mcp_restore(text,jsonb) rename to whimwren_mcp_restore_kept');
      try {
        for (const refusal of [`raise exception using errcode='42501',message='requested_context_not_authorized'`,
          `return '{"status":"scoped_context_ready"}'::jsonb`]) {
          await admin.query(`create or replace function public.whimwren_mcp_restore(p_token_hash text,p_input jsonb)
            returns jsonb language plpgsql security definer set search_path='' as $f$ begin
              if p_input->>'context_key'='profile' then ${refusal}; end if;
              return public.whimwren_mcp_restore_kept(p_token_hash,p_input); end $f$`);
          await assert.rejects(rpc(both, 'rules_brief_v1'), (error) => error.code !== '42501'
            && /rules_brief_profile_check_failed/u.test(error.message), refusal);
          assert.ok((await text(both)).includes('长期规矩没读到：读取失败'));
        }
      } finally {
        await admin.query('drop function if exists public.whimwren_mcp_restore(text,jsonb)');
        await admin.query('alter function public.whimwren_mcp_restore_kept(text,jsonb) rename to whimwren_mcp_restore');
      }
    });

    await t.test('global rules held back by an unhandled event are announced', async () => {
      const session = await resumed(both, 'full');
      // Seeds an Event as written before the guard.
      const seeded = (await admin.query('select whimwren_private.whimwren_mcp_append_event_unguarded($1,$2) v', [both.tokenHash, {
        context_key: 'global', session_token: session.session_token, base_version: session.version,
        event_type: 'decision', payload: { title: 'unhandled' }, idempotency_key: uuid() }])).rows[0].v;
      assert.equal(seeded.status, 'appended', JSON.stringify(seeded));
      const full = await resumed(both, 'full');
      assert.ok(full.blocking_event_carriers?.length, 'resume names the carrier');
      assert.ok(!full.active_constraints.some((rule) => rule.id === shortRule), 'resume withholds the global rule');
      const brief = await rpc(both, 'rules_brief_v1');
      assert.deepEqual(brief.blocked, ['global', 'profile']);
      const value = await text(both);
      assert.ok(value.includes('有全局和个人规矩被未处理事件挡住，清单不完整'), value);
      assert.ok(value.includes('context_key=global 和 context_key=profile'), value);
      assert.ok(!value.includes('没有长期规矩') && !value.includes(shortRule), value);
      assert.ok(value.includes('PERSONAL-BODY'), value);
      const noProfile = await text(daily);
      assert.ok(noProfile.includes('清单不完整') && !noProfile.includes('没有长期规矩'), noProfile);
    });

    await t.test('unknown and revoked connections get an authorization error and no rules', async () => {
      await admin.query('update public.whimwren_agent_bindings set revoked_at=now() where id=$1', [daily.id]);
      for (const who of [{ token: `whimwren_bnd_${'z'.repeat(43)}` }, daily]) {
        const { status, body } = await call(who, { event: 'UserPromptSubmit', client_session_id: 'host-session' });
        assert.equal(status, 403, JSON.stringify(body));
        assert.ok(!JSON.stringify(body).includes('Short global'));
      }
    });
  } finally {
    globalThis.fetch = previousFetch;
    await Promise.allSettled(clients.map((client) => client.end()));
    await stopCluster(server);
    await removeTestDirectory(directory);
  }
});
