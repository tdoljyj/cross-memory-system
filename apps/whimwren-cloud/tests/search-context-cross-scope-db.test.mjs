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
import { setWorkerGatewayCaller, findGatewayCloseoutMigration, assertGatewayCloseoutBoundary, SCOPE_READ_MIGRATION } from './worker-gateway-caller-fixture.mjs';

// S2a-2 (Cross-Host v0.2.6 §21.1 CC-1, CC-3): a default search covers every
// readable scope and matches reworded (including Chinese) queries.
//
// Task 804b6c51: migrations 20261223170000 and 20261223200000 only skip work.
// The function as it was just before one of them is kept under another name
// and both answer the same requests with the same JSON.
//
// Task 7d3fccaf: the scope read migration changes what a search covers, so
// 20261223170000 is compared on the chain that stops before it, and
// 20261223200000 on the complete chain. Every other assertion runs on both.
//
// Task f8e2fc28: the recall migration adds view and low_confidence to the
// answer, and a hint of its own when low_confidence has rows. The comparison
// leaves out exactly those; results, order and paging must stay the same.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LAZY_MIGRATION = '20261223170000_search_context_lazy_fence_v1.sql';
const TEXT_FIRST_MIGRATION = '20261223200000_search_context_text_first_v1.sql';
const uuid = () => crypto.randomUUID();
const hash = () => crypto.randomBytes(32).toString('hex');

for (const [chain, comparesOld] of [['complete chain', false], ['before the scope read migration', true]])
test(`context search covers readable scopes and non-literal queries (${chain})`, { timeout: 600000 }, async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'whimwren-search-scope-'));
  const server = newCluster({
    databaseDir: directory, user: 'postgres', password: hash(), 
    // The token-order assertions use Unicode byte ordering, not host locale collation.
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
    let before;
    const definition = async () => (await admin.query(
      `select pg_get_functiondef('public.whimwren_mcp_search_context(text,jsonb)'::regprocedure) d`)).rows[0].d;
    for (const name of (await fs.readdir(path.join(root, 'supabase/migrations')))
      .filter((name) => name.endsWith('.sql')).sort()) {
      if (comparesOld && name === SCOPE_READ_MIGRATION) break;
      if (name === (comparesOld ? LAZY_MIGRATION : TEXT_FIRST_MIGRATION)) before = await definition();
      try { await admin.query(await fs.readFile(path.join(root, 'supabase/migrations', name), 'utf8')); }
      catch (error) { throw new Error(`Migration ${name}: ${error.message}`, { cause: error }); }
    }
    // The complete migration chain must include the formal G6 closeout.
    await findGatewayCloseoutMigration(root);
    await assertGatewayCloseoutBoundary(admin);
    await allowRawTestBindings(admin);
    // The previous function, from the database itself, with the same grants.
    assert.ok(before, 'the migration under comparison was applied');
    assert.notEqual(await definition(), before, 'old and new are different functions');
    const header = 'FUNCTION public.whimwren_mcp_search_context(';
    assert.equal(before.split(header).length, 2);
    // On the complete chain new Bindings are stored as cv2 (20261226015000); the old copy compares them as the live
    // function does since 20261226003000.
    const oldCopy = before.replace(header, 'FUNCTION public.whimwren_search_context_before_lazy(');
    await admin.query(comparesOld ? oldCopy : oldCopy.replaceAll('=whimwren_private.credential_verifier_v1(p_token_hash)',
      '=any(whimwren_private.credential_verifiers_v2(p_token_hash))'));
    await admin.query(`do $$
      declare r record; old regprocedure:='public.whimwren_search_context_before_lazy(text,jsonb)'::regprocedure;
      begin
        execute format('revoke all on function %s from public,anon,authenticated,service_role',old);
        for r in select a.grantee from pg_proc p, aclexplode(p.proacl) a
          where p.oid='public.whimwren_mcp_search_context(text,jsonb)'::regprocedure and a.grantee<>p.proowner loop
          execute format('grant execute on function %s to %s',old,
            case when r.grantee=0 then 'public' else quote_ident(pg_get_userbyid(r.grantee)) end);
        end loop;
      end $$`);
    for (const fn of ['search_terms_v1(text)', 'search_min_score_v1(text[])',
      'search_score_v1(text,text,text[])', 'search_scope_allowed_v1(text,text,text,text[])']) {
      for (const role of ['anon', 'authenticated', 'service_role']) {
        assert.equal((await admin.query('select has_function_privilege($1,$2,\'execute\') ok',
          [role, `whimwren_private.${fn}`])).rows[0].ok, false, `${role} ${fn}`);
      }
    }

    // Term splitting: punctuation and whitespace split; CJK runs become bigrams.
    assert.deepEqual((await admin.query(`select whimwren_private.search_terms_v1('字段合并，BUG-002') t`)).rows[0].t,
      ['002', 'bug', 'bug-002', '合并', '字段', '段合']);
    const terms = async (q) => (await admin.query('select whimwren_private.search_terms_v1($1) t', [q])).rows[0].t;
    assert.deepEqual(await terms('v1.6 event 3'), ['3', 'event', 'v1', 'v1.6']);
    assert.deepEqual(await terms('記録を更新する'), ['する', '新す', '更新', '記録']);
    assert.deepEqual(await terms('我'), ['我']);
    assert.deepEqual(await terms('我 部署'), ['部署']);
    // One-letter Latin runs are dropped; the first 24 distinct terms in query order are kept.
    assert.deepEqual(await terms('z_bra a cd'), ['bra', 'cd', 'z_bra']);
    const many = Array.from({ length: 30 }, (_, i) => `t${String(i).padStart(2, '0')}`);
    const kept = await terms(many.reverse().join(' '));
    assert.equal(kept.length, 24);
    assert.ok(!kept.includes('t00') && kept.includes('t29'), 'terms beyond the first 24 are the ones dropped');

    const userId = uuid();
    const allToken = hash();
    const globalToken = hash();
    const projectToken = hash();
    const profileToken = hash();
    await admin.query(`insert into auth.users(id,email,email_confirmed_at) values($1,'owner@example.invalid',now())`, [userId]);
    await admin.query(`insert into public.whimwren_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys)
      values($1,'synthetic','All scopes',$2,array['context:read','context:write'],array['*']),
            ($1,'synthetic','Global only',$3,array['context:read','context:write'],array['global'])`,
      [userId, allToken, globalToken]);
    const projectId = uuid();
    const projectScope = `project:${projectId}`;
    await admin.query(`insert into public.whimwren_projects(id,user_id,name,normalized_name,context_key,
      certainty_status,confirmed_at,lifecycle_status) values($1,$2,'Plugin','plugin',$3,'confirmed',now(),'active')`,
      [projectId, userId, projectScope]);
    await admin.query(`insert into public.whimwren_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys)
      values($1,'synthetic','Project only',$2,array['context:read','context:write'],array[$4]),
            ($1,'synthetic','Global and profile',$3,array['context:read','context:write'],array['global','profile'])`,
      [userId, projectToken, profileToken, projectScope]);
    const gateway = server.getPgClient();
    clients.push(gateway);
    await gateway.connect();
    await setWorkerGatewayCaller(gateway);
    const rpc = async (token, name, input) => (await gateway.query(`select public.${name}($1,$2) v`, [token, input])).rows[0].v;
    const create = async (scope, type, title, content, typeFields) => {
      const r = await rpc(allToken, 'whimwren_record_mutate', { operation: 'create', record_type: type,
        record_schema_version: 1, lifecycle_status: 'active', scope, idempotency_key: uuid(),
        authority: 'observed', confidence_reason: 'fixture', source_refs: [], source_unavailable_reason: 'fixture',
        mutation: { title, content, type_fields: typeFields } });
      assert.equal(r.status, 'committed', JSON.stringify(r));
      return r.target_refs[0].id;
    };
    const bugTask = await create(projectScope, 'task', 'BUG-20260924-002 记录更新丢字段',
      '字段级合并缺陷：update 时整体替换 type_fields。', { execution_bucket: 'now' });
    const literalNote = await create(projectScope, 'note', '字段合并缺陷复盘', '字段合并缺陷的完整复盘。', { note_kind: 'log' });
    await create('global', 'note', '天气', '与检索无关的全局记录', { note_kind: 'log' });
    const profileFact = await create('profile', 'profile_fact', '字段合并偏好', '个人偏好：字段合并缺陷。', { fact_kind: 'preference' });

    const session = async (token, contextKey = 'global') =>
      (await rpc(token, 'whimwren_mcp_restore', { context_key: contextKey })).session_token;
    const allSession = await session(allToken);
    const search = (input, token = allToken, sess = allSession) =>
      rpc(token, 'whimwren_mcp_search_context', { session_token: sess, ...input });
    const recordIds = (result) => result.results.filter((r) => r.kind === 'record').map((r) => r.id);

    // CC-1: a default search (no context_key) finds a project record.
    let result = await search({ query: 'BUG-20260924-002' });
    assert.equal(result.scope, 'all');
    assert.ok(recordIds(result).includes(bugTask), JSON.stringify(result));
    assert.equal(result.absence_claim, false);
    assert.equal(result.record_candidates_capped, false);

    // An explicit context_key keeps the single-scope search, and an empty result says it is not absence.
    result = await search({ context_key: 'global', query: 'BUG-20260924-002' });
    assert.equal(result.scope, 'context');
    assert.deepEqual(recordIds(result), []);
    assert.equal(result.absence_claim, false);
    assert.match(result.empty_result_hint, /not evidence/);
    result = await search({ context_key: 'global', scope: 'all', query: 'BUG-20260924-002' });
    assert.ok(recordIds(result).includes(bugTask));

    // CC-3: a reworded Chinese question still finds the record; whole-query hits rank first.
    result = await search({ query: '字段合并的缺陷' });
    const ids = recordIds(result);
    assert.ok(ids.includes(bugTask), JSON.stringify(result));
    assert.ok(ids.includes(literalNote));
    const scores = Object.fromEntries(result.results.filter((r) => r.kind === 'record').map((r) => [r.id, r.match_score]));
    assert.ok(scores[bugTask] < 1 && scores[bugTask] >= 0.6, JSON.stringify(scores));
    result = await search({ query: '字段合并缺陷' });
    assert.equal(recordIds(result)[0], literalNote, 'the literal match ranks first');

    // Profile facts are never part of an all-scope search.
    assert.ok(!result.results.some((r) => r.scope === 'profile'), JSON.stringify(result));

    // Unrelated queries still miss.
    result = await search({ query: '部署流水线失败原因' });
    assert.deepEqual(recordIds(result), []);

    // A Binding limited to global does not see project records, even in all-scope mode.
    const globalSession = await session(globalToken);
    result = await search({ query: 'BUG-20260924-002' }, globalToken, globalSession);
    assert.deepEqual(recordIds(result), []);
    assert.deepEqual(result.scopes_searched, ['global']);

    // A default search uses the session's own context for authorization: a session
    // resumed in a project, and a project-only Binding, both search without context_key.
    const projectSession = await session(allToken, projectScope);
    result = await search({ query: 'BUG-20260924-002' }, allToken, projectSession);
    assert.equal(result.context_key, projectScope);
    assert.ok(recordIds(result).includes(bugTask), JSON.stringify(result));
    const projectOnlySession = await session(projectToken, projectScope);
    result = await search({ query: 'BUG-20260924-002' }, projectToken, projectOnlySession);
    assert.ok(recordIds(result).includes(bugTask), JSON.stringify(result));
    assert.deepEqual(result.scopes_searched, [projectScope]);
    // A session token of another Binding is not found, and a missing one asks to resume.
    await assert.rejects(() => search({ query: 'x' }, globalToken, projectSession), /resume_required/);
    await assert.rejects(() => search({ query: 'x' }, projectToken, undefined), /resume_required/);
    await assert.rejects(() => search({ query: 'x' }, projectToken, 'clued_ses_' + '0'.repeat(64)), /resume_required/);

    // scopes_searched never lists profile, which is not searched.
    const profileSession = await session(profileToken);
    result = await search({ query: '字段合并' }, profileToken, profileSession);
    assert.deepEqual(result.scopes_searched, ['global']);
    assert.ok(!result.results.some((r) => r.scope === 'profile'));
    result = await search({ query: '字段合并' });
    assert.equal(result.scopes_searched, 'all_owned_except_profile');

    // A one-term query with punctuation still matches the term.
    result = await search({ query: '缺陷！' });
    assert.ok(recordIds(result).includes(bugTask), JSON.stringify(result));
    assert.ok(recordIds(result).includes(literalNote));

    // Paging walks the ordered result without repeats.
    const first = await search({ query: '字段合并缺陷', limit: 1 });
    assert.equal(first.page.returned, 1);
    assert.equal(first.page.next_cursor, 1);
    const second = await search({ query: '字段合并缺陷', limit: 1, cursor: 1 });
    assert.notEqual(second.results[0].id, first.results[0].id);

    // An unusable bearer keeps its authorization error without a context_key.
    await assert.rejects(() => search({ query: 'x' }, hash(), allSession), /binding_not_authorized/);
    await assert.rejects(() => search({ query: 'x', cursor: 10001 }), /search_cursor_too_deep/);

    // Paging past the 2000 cap stays exact when the fence drops rows: the 20
    // best-ranked of 2010 tasks are done (HISTORY), 1990 remain current.
    for (let i = 0; i < 2010; i += 1) {
      await create('global', 'task', `Bulk paging task ${i}`, 'pagingbulk marker', { execution_bucket: 'later' });
    }
    await admin.query(`update public.whimwren_memories set status='done' where id in (
      select id from public.whimwren_memories where user_id=$1 and title like 'Bulk paging task %'
      order by updated_at desc,id limit 20)`, [userId]);
    result = await search({ query: 'pagingbulk', context_key: 'global', limit: 10, cursor: 1975 });
    assert.equal(result.page.returned, 10, JSON.stringify(result.page));
    assert.equal(result.page.next_cursor, 1985);
    result = await search({ query: 'pagingbulk', context_key: 'global', limit: 10, cursor: 1985 });
    assert.equal(result.page.returned, 5, JSON.stringify(result.page));
    assert.equal(result.page.next_cursor, null);
    assert.equal(result.record_candidates_capped, false);
    assert.ok(result.results.every((r) => r.authoritative), 'only current records are returned');

    // An unknown scope mode is rejected.
    await assert.rejects(() => search({ query: 'x', scope: 'everything' }), /invalid_search_scope/);

    // ---- Old and new answer alike.
    await admin.query('set statement_timeout = 0');
    await gateway.query('set statement_timeout = 0');
    // Events with a carrier (global and project), legacy events without one,
    // checkpoints without stored text, superseded, archived and oversize rows,
    // and a second account.
    for (const contextKey of ['global', projectScope]) {
      const resumed = await rpc(allToken, 'whimwren_mcp_restore', { context_key: contextKey });
      await rpc(allToken, 'whimwren_mcp_append_event', { context_key: contextKey, session_token: resumed.session_token,
        base_version: resumed.version, event_type: 'action', idempotency_key: uuid(),
        payload: { marker: 'eqmarker carried 字段合并', where: contextKey } });
      await admin.query(`insert into public.whimwren_context_events(user_id,context_key,event_type,payload)
        values($1,$2,'note',$3)`, [userId, contextKey, { marker: 'eqmarker legacy 缺陷', where: contextKey }]);
    }
    // A daily event that quotes a profile record; only a profile reader sees it.
    if (!comparesOld) await admin.query(`insert into public.whimwren_context_events(user_id,context_key,event_type,payload,record_id)
      values($1,'global','note',$2,$3)`, [userId, { marker: 'eqmarker quoted profile' }, profileFact]);
    await admin.query('set session_replication_role = replica');
    for (const contextKey of ['global', projectScope]) {
      await admin.query(`insert into public.whimwren_context_checkpoints(id,user_id,context_key,version,snapshot,summary,next_action)
        values($1,$2,$3,(select coalesce(max(version),0)+1 from public.whimwren_context_checkpoints where user_id=$2 and context_key=$3),$4,$5,'next')`,
        [uuid(), userId, contextKey, { note: 'eqmarker snapshot 字段合并', quoted: { id: profileFact } }, `eqmarker checkpoint ${contextKey}`]);
    }
    await admin.query('set session_replication_role = origin');
    // Text first reads stored texts only; the migration's own backfill adds the
    // ones the replica-role checkpoints above do not have.
    const textFirst = await fs.readFile(path.join(root, 'supabase/migrations', TEXT_FIRST_MIGRATION), 'utf8');
    const backfill = textFirst.match(/^insert into whimwren_private\.search_text_v1[\s\S]*?do nothing;/m);
    assert.ok(backfill, 'the migration backfills the stored texts');
    const missingTexts = async () => (await admin.query(`select count(*)::int n from public.whimwren_context_checkpoints c
      where not exists(select 1 from whimwren_private.search_text_v1 s
        where s.user_id=c.user_id and s.source='checkpoint' and s.source_id=c.id::text)`)).rows[0].n;
    assert.ok(await missingTexts() > 0, 'the fixture has rows without a stored text');
    await admin.query(backfill[0]);
    assert.equal(await missingTexts(), 0);
    await create(projectScope, 'note', 'EqMarker MiXeD Case', 'ZebraCrossing only 一二三', { note_kind: 'log' });
    await create('global', 'note', 'eqmarker punctuation', 'loud ！！！ and lone q and のは', { note_kind: 'log' });
    const predecessor = await create('global', 'note', 'eqmarker superseded', 'eqmarker old text', { note_kind: 'log' });
    const archived = await create('global', 'note', 'eqmarker archived', 'eqmarker archived text', { note_kind: 'log' });
    const big = await create('global', 'note', 'eqmarker oversize', `eqoversize ${'x'.repeat(6000)}`, { note_kind: 'log' });
    await admin.query('update public.whimwren_memories set archived_at=now() where id=$1', [archived]);
    const copyNotes = (source, count, title, content, extra = {}) => admin.query(`insert into public.whimwren_memories
      select (jsonb_populate_record(null::public.whimwren_memories, to_jsonb(m) || jsonb_build_object(
        'id', gen_random_uuid(), 'title', $3::text || ' ' || g, 'content', $4::text,
        'idempotency_key', null, 'record_key', null) || $5::jsonb)).*
      from public.whimwren_memories m, generate_series(1,$2::int) g where m.id=$1`,
      [source, count, title, content, JSON.stringify(extra)]);
    await copyNotes(predecessor, 1, 'eqmarker successor', 'eqmarker new text', { supersedes_id: predecessor });

    const otherUser = uuid();
    const otherToken = hash();
    await admin.query(`insert into auth.users(id,email,email_confirmed_at) values($1,'other@example.invalid',now())`, [otherUser]);
    await admin.query(`insert into public.whimwren_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys)
      values($1,'synthetic','Other account',$2,array['context:read','context:write'],array['*'])`, [otherUser, otherToken]);
    await allowRawTestBindings(admin);
    const otherRecord = await rpc(otherToken, 'whimwren_record_mutate', { operation: 'create', record_type: 'note',
      record_schema_version: 1, lifecycle_status: 'active', scope: 'global', idempotency_key: uuid(),
      authority: 'observed', confidence_reason: 'fixture', source_refs: [], source_unavailable_reason: 'fixture',
      mutation: { title: 'eqmarker of another account', content: '字段合并缺陷', type_fields: { note_kind: 'log' } } });
    assert.equal(otherRecord.status, 'committed', JSON.stringify(otherRecord));

    // On the complete chain, also a Binding with an authorization that reads profile.
    const readerToken = hash();
    if (!comparesOld) {
      await allowTestIssuerCredentials(admin);
      const issuer = hash();
      const resource = 'https://mcp.example.invalid/mcp';
      await admin.query('insert into whimwren_private.authorization_issuers_v12(token_hash,resource,name) values($1,$2,$3)',
        [issuer, resource, 'Fixture issuer']);
      const binding = (await admin.query(`insert into public.whimwren_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys)
        values($1,'synthetic','Profile reader',$2,array['context:read','context:write','audit:read'],array['*']) returning id`,
        [userId, readerToken])).rows[0].id;
      await admin.query('begin');
      await admin.query('select whimwren_private.authorization_writer_guard_v2($1)', [userId]);
      const request = (await admin.query(`insert into whimwren_private.authorization_requests_v12
        (owner_id,issuer_hash,request_digest,client_id,client_name,redirect_uri,resource,requested_scopes,eligible,status)
        values($1,$2,$3,'fixture','Fixture','https://client.example.invalid/callback',$4,
          array['context:read','context:write','audit:read'],'[]'::jsonb,'approved') returning id`,
        [userId, issuer, hash(), resource])).rows[0].id;
      await admin.query(`insert into whimwren_private.authorizations_v12
        (binding_id,request_id,owner_id,client_id,client_name,resource,expires_at)
        values($1,$2,$3,'fixture','Fixture',$4,now()+interval '1 day')`, [binding, request, userId, resource]);
      for (const scope of ['global', 'profile', projectScope]) {
        await admin.query(`insert into whimwren_private.authorization_entries_v12
          (binding_id,resource_kind,resource_id,environment,actions) values($1,'scope',$2,'canonical',$3)`,
          [binding, scope, ['read', 'write', 'audit']]);
      }
      await admin.query('commit');
    }

    const seen = { rows: new Set(), errors: 0, nonEmpty: 0, compared: 0 };
    // Scopes merged into projectScope that the current function also searches (complete chain only). The old
    // one does not know merges. Only a connection whose context_keys cover them ('*') may get them.
    const mergedSources = [];
    let widened = 0;
    const same = async (token, sess, input) => {
      const ask = async (name) => {
        try { return { value: await rpc(token, name, { session_token: sess, ...input }) }; }
        catch (error) { return { error: error.message, code: error.code }; }
      };
      const now = await ask('whimwren_mcp_search_context');
      const old = await ask('whimwren_search_context_before_lazy');
      const comparable = structuredClone(now);
      if (!comparesOld && now.value) {
        assert.equal(now.value.view, 'full');
        assert.ok(Array.isArray(now.value.low_confidence));
        if (now.value.low_confidence.length) {
          assert.equal(now.value.results.length, 0, 'low_confidence only without a match');
          comparable.value.empty_result_hint = old.value?.empty_result_hint;
        }
        delete comparable.value.view;
        delete comparable.value.low_confidence;
      }
      if (mergedSources.length && now.value?.scope === 'context' && now.value.context_key === projectScope) {
        const added = token === allToken ? mergedSources : [];
        assert.deepEqual(now.value.scopes_searched, [...old.value.scopes_searched, ...added], JSON.stringify(input));
        // The sources here hold no record of their own, so every other field, results included, is unchanged.
        assert.deepEqual({ ...comparable, value: { ...comparable.value, scopes_searched: old.value.scopes_searched } }, old,
          JSON.stringify(input));
        if (added.length) widened += 1;
      } else assert.deepEqual(comparable, old, JSON.stringify(input));
      seen.compared += 1;
      if (now.error) seen.errors += 1;
      else {
        if (now.value.results.length) seen.nonEmpty += 1;
        for (const r of now.value.results) seen.rows.add(r.kind);
      }
      return now;
    };

    const callers = [
      [allToken, await session(allToken), 'global'],
      [allToken, await session(allToken, projectScope), projectScope],
      [globalToken, await session(globalToken), 'global'],
      [projectToken, await session(projectToken, projectScope), projectScope],
      [profileToken, await session(profileToken), 'global'],
      ...(comparesOld ? [[profileToken, await session(profileToken, 'profile'), 'profile']] : []),
      [otherToken, await session(otherToken), 'global'],
      ...(comparesOld ? [] : await Promise.all(['global', projectScope, 'profile'].map(async (contextKey) =>
        [readerToken, await session(readerToken, contextKey), contextKey]))),
    ];
    // A Binding without an authorization never reads profile, whatever its context keys say.
    if (!comparesOld) await assert.rejects(() => session(profileToken, 'profile'), /resource_action_not_authorized/);
    // The coarse filter's edges: whole query only (no term survives splitting),
    // one term of two, no term, letter case and CJK.
    const queries = ['eqmarker', 'EQMARKER mixed', 'zebracrossing', 'ZebraCrossing nothingelse', 'zebracrossing 不存在',
      'q', '！！！', '！', 'のは', 'a b', '字段合并缺陷', '字段合并的缺陷', '一二三', '缺陷！', 'eqoversize',
      'pagingbulk', 'nomatchatall'];
    for (const [token, sess, contextKey] of callers) {
      for (const query of queries) {
        for (const includeHistory of [false, true]) {
          await same(token, sess, { query, include_history: includeHistory });
          await same(token, sess, { query, include_history: includeHistory, context_key: contextKey });
        }
      }
      // Paging across the record / checkpoint / event boundary, and the byte budget.
      for (const cursor of [0, 1, 2, 3, 5, 8]) await same(token, sess, { query: 'eqmarker', include_history: true, limit: 2, cursor });
      await same(token, sess, { query: 'eqmarker', scope: 'all', context_key: contextKey });
      await same(token, sess, { query: 'eqoversize', max_bytes: 4096 });
      // Scopes the Binding may not read, and another context's session.
      await same(token, sess, { query: 'eqmarker', context_key: contextKey === 'global' ? projectScope : 'global' });
      await same(token, sess, { query: 'eqmarker', context_key: 'profile' });
    }
    assert.deepEqual([...seen.rows].sort(), ['checkpoint', 'event', 'record']);
    assert.ok(seen.errors > 0 && seen.nonEmpty > 100, JSON.stringify({ errors: seen.errors, nonEmpty: seen.nonEmpty }));
    const [allCaller] = callers;
    if (!comparesOld) {
      // The comparison above covered both sides of the profile read.
      const open = async (token, sess) => (await same(token, sess,
        { query: 'eqmarker', scope: 'all', include_history: true, limit: 50 })).value;
      const reader = callers.find(([token]) => token === readerToken);
      const granted = await open(reader[0], reader[1]);
      const denied = await open(allCaller[0], allCaller[1]);
      assert.deepEqual(granted.unread_scopes, []);
      assert.deepEqual(denied.unread_scopes, ['profile']);
      assert.ok(JSON.stringify(granted.results).includes('eqmarker quoted profile'), JSON.stringify(granted));
      assert.ok(!JSON.stringify(denied.results).includes('eqmarker quoted profile'), JSON.stringify(denied));
      assert.ok(JSON.stringify(granted.results).includes(profileFact), JSON.stringify(granted));
      assert.ok(!JSON.stringify(denied.results).includes(profileFact), JSON.stringify(denied));
    }
    assert.equal((await same(allCaller[0], allCaller[1], { query: 'eqoversize', max_bytes: 4096 })).value.results[0].id, big);
    // Stale rows ahead of the page (the 20 done bulk tasks) and paging past the cap.
    for (const cursor of [0, 1975, 1985, 1995]) await same(allCaller[0], allCaller[1], { query: 'pagingbulk', context_key: 'global', cursor });

    // The coarse filter probes n-k+1 terms. A row with exactly k of n terms is
    // kept even when those are the shortest ones; one with k-1 is not.
    for (const n of [3, 5, 24, 30]) {
      // Distinct words; a later one in the query is longer.
      const words = Array.from({ length: n }, (_, i) => `w${n}q${String(i).padStart(2, '0')}${'z'.repeat(Math.floor(i / 3))}`);
      const counted = words.slice(0, 24);
      const k = Math.ceil(counted.length * 0.6);
      const edge = (label, part) => create('global', 'note', `edge ${n} ${label}`, part.join(' | '), { note_kind: 'log' });
      const exact = await edge('shortest k', counted.slice(0, k));
      const spread = await edge('longest k', counted.slice(-k));
      const short = await edge('shortest below k', counted.slice(0, k - 1));
      const shortLong = await edge('longest below k', counted.slice(-(k - 1)));
      const answer = await same(allCaller[0], allCaller[1], { query: words.join(' '), limit: 50 });
      const ids = answer.value.results.filter((r) => r.kind === 'record').map((r) => r.id);
      assert.ok(ids.includes(exact) && ids.includes(spread), `${n} terms: rows with k=${k} hits`);
      assert.ok(!ids.includes(short) && !ids.includes(shortLong), `${n} terms: rows with k-1 hits`);
    }
    // LIKE characters and a backslash are plain text; a long low-compression
    // text (near the 8000 limit, stored out of line) is matched at its end.
    await create('global', 'note', 'eqspecial percent', 'eqspecial 100%_x\\y end', { note_kind: 'log' });
    const longNote = await create('global', 'note', 'eqlong', 'short', { note_kind: 'log' });
    await admin.query(`update public.whimwren_memories set content=(select string_agg(md5(i::text),' ') from generate_series(1,230) i)||' eqlongtailmarker 尾部字段' where id=$1`, [longNote]);
    // Hits only in events, only in checkpoints, and ties in score and time.
    const addEvent = (contextKey, marker, at) => admin.query(`insert into public.whimwren_context_events(user_id,context_key,event_type,payload,occurred_at)
      values($1,$2,'note',$3,coalesce($4::timestamptz,now()))`, [userId, contextKey, { marker }, at ?? null]);
    const addCheckpoint = (contextKey, summary, at) => admin.query(`insert into public.whimwren_context_checkpoints(id,user_id,context_key,version,snapshot,summary,next_action,created_at)
      values($1,$2,$3,(select coalesce(max(version),0)+1 from public.whimwren_context_checkpoints where user_id=$2 and context_key=$3),'{}',$4,'next',coalesce($5::timestamptz,now()))`,
      [uuid(), userId, contextKey, summary, at ?? null]);
    // A merged project's context and one whose project does not exist.
    const mergedId = uuid();
    const mergedScope = `project:${mergedId}`;
    const goneScope = `project:${uuid()}`;
    await admin.query(`insert into public.whimwren_projects(id,user_id,name,normalized_name,context_key,
      certainty_status,confirmed_at,lifecycle_status) values($1,$2,'Merged','merged',$3,'confirmed',now(),'active')`,
      [mergedId, userId, mergedScope]);
    await addEvent('global', 'eqonlyevent here');
    for (let i = 0; i < 4; i += 1) await addEvent('global', `eqtie event ${i}`, '2026-01-02T03:04:05Z');
    for (const contextKey of [mergedScope, goneScope]) await addEvent(contextKey, `eqmergedgone ${contextKey}`);
    await admin.query('set session_replication_role = replica');
    await addCheckpoint('global', 'eqonlycheckpoint here');
    for (let i = 0; i < 4; i += 1) await addCheckpoint('global', `eqtie checkpoint ${i}`, '2026-01-02T03:04:05Z');
    for (const contextKey of [mergedScope, goneScope]) await addCheckpoint(contextKey, `eqmergedgone ${contextKey}`);
    await admin.query('set session_replication_role = origin');
    await admin.query(backfill[0]);
    await admin.query('update public.whimwren_projects set merged_into_project_id=$1 where id=$2', [projectId, mergedId]);
    if (!comparesOld) mergedSources.push(mergedScope);
    const found = {};
    for (const [token, sess, contextKey] of callers) {
      for (const query of ['100%_x\\y', '%', '_', '\\', 'x\\y end', 'eqlongtailmarker', '尾部字段', 'eqonlyevent', 'eqonlycheckpoint',
        'eqtie', 'eqmergedgone']) {
        for (const includeHistory of [false, true]) {
          for (const extra of [{}, { context_key: contextKey }, { limit: 3, cursor: 2 }]) {
            const answer = await same(token, sess, { query, include_history: includeHistory, ...extra });
            for (const r of answer.value?.results ?? []) (found[query] ??= new Set()).add(r.kind);
          }
        }
      }
    }
    assert.deepEqual([...found.eqonlyevent], ['event']);
    assert.deepEqual([...found.eqonlycheckpoint], ['checkpoint']);
    assert.deepEqual([...found.eqtie].sort(), ['checkpoint', 'event']);
    assert.ok(found.eqmergedgone?.size && found['100%_x\\y']?.has('record') && found.eqlongtailmarker?.has('record'),
      JSON.stringify(Object.keys(found)));

    // Random texts and queries: no row the scorer keeps is missed by the
    // coarse filter, which is taken from the migration itself.
    const probes = textFirst.match(/v_probes:=(case[\s\S]*?end);/);
    assert.ok(probes, 'the migration computes the probe terms');
    let seed = 804651;
    const random = (n) => { seed = (seed * 48271) % 2147483647; return seed % n; };
    const vocabulary = ['ab', 'cd', 'abcd', 'merge', 'merger', 'v1.6', 'a-b', '字段', '合并', '缺陷', '执行器', '的', '%', '_', '\\', 'Q', 'ß', '7'];
    const phrase = (max) => Array.from({ length: 1 + random(max) }, () => vocabulary[random(vocabulary.length)])
      .join(random(3) ? ' ' : '');
    const samples = Array.from({ length: 4000 }, (_, i) => {
      const query = phrase(i % 2 ? 6 : 30).slice(0, 500).trim() || 'ab';
      // Half of the texts are built from the query's own pieces.
      const hay = i % 4 < 2 ? phrase(20) : query.split(' ').filter(() => random(3)).join(' ') || query;
      return { query, hay: hay.toLowerCase() };
    });
    const filtered = (await admin.query(`with s as (
        select x.hay,lower(btrim(x.query)) v_query_lc,whimwren_private.search_terms_v1(x.query) v_terms
        from jsonb_to_recordset($1::jsonb) x(query text,hay text)),
      p as (select s.*,whimwren_private.search_min_score_v1(s.v_terms) v_min_score from s),
      q as (select p.hay,p.v_query_lc,p.v_terms,p.v_min_score,c.v_probes from p
        cross join lateral (select ${probes[1]} v_probes) c)
      select count(*) filter (where whimwren_private.search_score_lc_v1(hay,v_query_lc,v_terms)>=v_min_score)::int kept,
        count(*) filter (where whimwren_private.search_score_lc_v1(hay,v_query_lc,v_terms)>=v_min_score
          and not exists(select 1 from unnest(v_probes) t(term) where strpos(hay,t.term)>0))::int missed
      from q`, [JSON.stringify(samples)])).rows[0];
    assert.ok(filtered.kept > 500, JSON.stringify(filtered));
    assert.equal(filtered.missed, 0, JSON.stringify(filtered));

    // Exactly 2000 and then 2001 candidates.
    const cap = await create('global', 'note', 'eqcapmarker 1', 'eqcapmarker', { note_kind: 'log' });
    await copyNotes(cap, 1999, 'eqcapmarker', 'eqcapmarker');
    for (const [total, capped] of [[2000, false], [2001, true]]) {
      if (total === 2001) await copyNotes(cap, 1, 'eqcapmarker extra', 'eqcapmarker');
      for (const input of [{}, { cursor: 1985 }, { cursor: 1995 }, { include_history: true }, { context_key: 'global', limit: 50 }]) {
        const answer = await same(allCaller[0], allCaller[1], { query: 'eqcapmarker', ...input });
        // A deep cursor raises the cap (cursor+limit+1) above both totals.
        assert.equal(answer.value.record_candidates_capped, capped && input.cursor !== 1995, `${total} ${JSON.stringify(input)}`);
      }
    }
    // Over the cap but with rows the fence drops, so that 2000 or fewer pass.
    await admin.query(`update public.whimwren_memories set supersedes_id=$1 where id=(
      select id from public.whimwren_memories where user_id=$2 and title='eqmarker punctuation')`, [cap, userId]);
    const dropped = await same(allCaller[0], allCaller[1], { query: 'eqcapmarker' });
    assert.equal(dropped.value.record_candidates_capped, false);
    // Only work-log events are searchable. Legacy events without a carrier are
    // history, so the work_log one shows with include_history only.
    await admin.query(`insert into public.whimwren_context_events(user_id,context_key,event_type,payload,audit_visibility)
      select $1,'global','note',jsonb_build_object('marker','eqaudit '||v),v
      from unnest(array['audit_only','hidden','work_log']) v`, [userId]);
    for (const includeHistory of [false, true]) {
      const answer = await same(allCaller[0], allCaller[1], { query: 'eqaudit', include_history: includeHistory });
      const text = JSON.stringify(answer.value.results);
      assert.ok(!text.includes('eqaudit audit_only') && !text.includes('eqaudit hidden'), text);
      assert.equal(text.includes('eqaudit work_log'), includeHistory, text);
    }

    // More events and checkpoints than the cap: 100 full-query hits, then partial
    // ones of which 1950 are tied in score and time, so the cap cuts inside a tie.
    const capTime = `case when g<=200 and g%2=0 then timestamptz '2026-01-03' else timestamptz '2026-01-02' end`;
    await admin.query(`insert into public.whimwren_context_events(user_id,context_key,event_type,payload,occurred_at)
      select $1,'global','note',jsonb_build_object('marker',
        case when g<=100 then 'eqcapev omega sigma ' else 'eqcapev omega ' end||g),${capTime}
      from generate_series(1,2100) g`, [userId]);
    await admin.query('set session_replication_role = replica');
    await admin.query(`insert into public.whimwren_context_checkpoints(id,user_id,context_key,version,snapshot,summary,next_action,created_at)
      select gen_random_uuid(),$1,'global',v.n+g,'{}',
        case when g<=100 then 'eqcapcp kappa lambda ' else 'eqcapcp kappa ' end||g,'next',${capTime}
      from generate_series(1,2100) g,(select coalesce(max(version),0) n from public.whimwren_context_checkpoints
        where user_id=$1 and context_key='global') v`, [userId]);
    await admin.query('set session_replication_role = origin');
    await admin.query(backfill[0]);
    for (const [kind, query] of [['event', 'eqcapev omega sigma'], ['checkpoint', 'eqcapcp kappa lambda']]) {
      // From cursor 1990 the cap is cursor+limit+1; up to 1989 it is 2000.
      for (const cursor of [0, 1989, 1990, 1995, 2095]) {
        const answer = await same(allCaller[0], allCaller[1], { query, include_history: true, limit: 10, cursor });
        const { results } = answer.value;
        assert.ok(results.length && results.every((r) => r.kind === kind), `${kind} ${cursor} ${JSON.stringify(answer)}`);
      }
    }

    assert.ok(seen.compared > 500, String(seen.compared));
    assert.equal(widened > 0, !comparesOld, `answers that also searched a merged source: ${widened}`);
    t.diagnostic(`old and new compared: ${seen.compared}`);
  } finally {
    for (const client of clients.reverse()) await client.end().catch(() => {});
    await stopCluster(server);
    await removeTestDirectory(directory);
  }
});
