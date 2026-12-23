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
import { setWorkerGatewayCaller, findGatewayCloseoutMigration, assertGatewayCloseoutBoundary } from './worker-gateway-caller-fixture.mjs';

// Search re-review (Owner Decisions 07f80a00 and 5d61f655, Task f46591b2):
// input checks after authorization, admitted-only resume hints, the session's
// context, merged projects, paging limit and byte budget.
//
// Lazy search (Task 804b6c51): the record fence stops at the page, the scope
// predicate is written into the query and only rows that hold the query or a
// term are scored.
//
// Text first (Task 804b6c51): the stored texts are scanned once and records,
// events and carriers are fetched by key for the hits only.
//
// Keep warm (Task 804b6c51): a job reads every stored text a search scans, so
// an idle database does not page them out. That they stay warm is measured in
// production only.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const uuid = () => crypto.randomUUID();
const hash = () => crypto.randomBytes(32).toString('hex');

test('search re-review: inputs, sessions, merged projects and paging limit', { timeout: 600000 }, async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'clued-search-rereview-'));
  const server = newCluster({
    databaseDir: directory, user: 'postgres', password: hash(), 
    // track_functions lets the test count the calls one search makes.
    persistent: false, initdbFlags: [...EPHEMERAL_INITDB_FLAGS], postgresFlags: [...EPHEMERAL_POSTGRES_FLAGS, '-c', 'track_functions=all'],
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
    // The complete migration chain must include the formal G6 closeout.
    await findGatewayCloseoutMigration(root);
    await assertGatewayCloseoutBoundary(admin);
    await allowRawTestBindings(admin);
    for (const fn of ['search_int_input_v1(jsonb,integer)', 'search_bool_input_v1(jsonb)',
      'search_scope_allowed_v2(text,text,text,text[])']) {
      for (const role of ['anon', 'authenticated', 'service_role']) {
        assert.equal((await admin.query('select has_function_privilege($1,$2,\'execute\') ok',
          [role, `whimwren_private.${fn}`])).rows[0].ok, false, `${role} ${fn}`);
      }
    }

    const userId = uuid();
    const allToken = hash();
    const projectAToken = hash();
    const writeOnlyToken = hash();
    const revokedToken = hash();
    const projectA = uuid();
    const projectB = uuid();
    const scopeA = `project:${projectA}`;
    const scopeB = `project:${projectB}`;
    await admin.query(`insert into auth.users(id,email,email_confirmed_at) values($1,'owner@example.invalid',now())`, [userId]);
    await admin.query(`insert into public.whimwren_projects(id,user_id,name,normalized_name,context_key,
      certainty_status,confirmed_at,lifecycle_status) values
      ($1,$3,'Alpha','alpha',$4,'confirmed',now(),'active'),($2,$3,'Beta','beta',$5,'confirmed',now(),'active')`,
      [projectA, projectB, userId, scopeA, scopeB]);
    await admin.query(`insert into public.whimwren_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys)
      values($1,'synthetic','All scopes',$2,array['context:read','context:write'],array['*']),
            ($1,'synthetic','Project A only',$3,array['context:read','context:write'],array[$6]),
            ($1,'synthetic','Write only',$4,array['context:write'],array['global']),
            ($1,'synthetic','Revoked',$5,array['context:read'],array['global'])`,
      [userId, allToken, projectAToken, writeOnlyToken, revokedToken, scopeA]);
    await admin.query('update public.whimwren_agent_bindings set revoked_at=now() where token_hash=whimwren_private.credential_verifier_v1($1)', [revokedToken]);
    const gateway = server.getPgClient();
    clients.push(gateway);
    await gateway.connect();
    await setWorkerGatewayCaller(gateway);
    const rpc = async (token, name, input) => (await gateway.query(`select public.${name}($1,$2) v`, [token, input])).rows[0].v;
    const create = async (scope, title, content) => {
      const r = await rpc(allToken, 'whimwren_record_mutate', { operation: 'create', record_type: 'note',
        record_schema_version: 1, lifecycle_status: 'active', scope, idempotency_key: uuid(),
        authority: 'observed', confidence_reason: 'fixture', source_refs: [], source_unavailable_reason: 'fixture',
        mutation: { title, content, type_fields: { note_kind: 'log' } } });
      assert.equal(r.status, 'committed', JSON.stringify(r));
      return r.target_refs[0].id;
    };
    const resume = (token, contextKey = 'global') => rpc(token, 'whimwren_mcp_restore', { context_key: contextKey });
    const allSession = (await resume(allToken)).session_token;
    const search = (input, token = allToken, sess = allSession) =>
      rpc(token, 'whimwren_mcp_search_context', { session_token: sess, ...input });
    const recordIds = (result) => result.results.filter((r) => r.kind === 'record').map((r) => r.id);
    const note = await create('global', 'Rereview marker note', 'rereviewmarker body');

    // Paging and history inputs: integers (or digit strings) and booleans only,
    // checked after authorization, never a raw cast error.
    let result = await search({ query: 'rereviewmarker', limit: '5' });
    assert.equal(result.page.limit, 5);
    assert.deepEqual(recordIds(result), [note]);
    for (const bad of [{ limit: 'abc' }, { limit: 1.5 }, { cursor: 99999999999 }, { max_bytes: [1] },
      { include_history: 'yes' }, { include_history: 1 }]) {
      await assert.rejects(() => search({ query: 'rereviewmarker', ...bad }), /invalid_page_input/, JSON.stringify(bad));
    }
    await assert.rejects(() => search({ query: 'x', limit: 'abc' }, hash(), allSession), /binding_not_authorized/);
    await assert.rejects(() => search({ query: 'x', cursor: 10001 }), /search_cursor_too_deep/);
    await assert.rejects(() => search({ query: '' }), /invalid_query_length/);

    // A context_key other than the session's own context is named as such.
    await assert.rejects(() => search({ query: 'x', context_key: scopeA }), /session_context_mismatch/);

    // Without a session, only an admitted Binding is told to resume.
    await assert.rejects(() => search({ query: 'x' }, allToken, null), /resume_required/);
    await assert.rejects(() => search({ query: 'x' }, revokedToken, null), /binding_not_authorized/);
    await assert.rejects(() => search({ query: 'x' }, writeOnlyToken, null),
      (error) => !/resume_required/.test(error.message));

    // Merged projects: a Binding granted only project A does not see project
    // B's events or records after A is merged into B.
    const sessionA = (await resume(projectAToken, scopeA)).session_token;
    const resumedB = await resume(allToken, scopeB);
    await rpc(allToken, 'whimwren_mcp_append_event', { context_key: scopeB, session_token: resumedB.session_token,
      base_version: resumedB.version, event_type: 'action', payload: { marker: 'mergedsecretmarker' }, idempotency_key: uuid() });
    const recordB = await create(scopeB, 'Beta record', 'mergedsecretmarker in beta');
    result = await search({ query: 'mergedsecretmarker', context_key: scopeB, include_history: true }, allToken, resumedB.session_token);
    assert.ok(result.results.some((r) => r.kind === 'event'), JSON.stringify(result));
    assert.ok(recordIds(result).includes(recordB));
    await admin.query('update public.whimwren_projects set merged_into_project_id=$1 where id=$2', [projectB, projectA]);
    for (const includeHistory of [false, true]) {
      result = await search({ query: 'mergedsecretmarker', context_key: scopeA, include_history: includeHistory },
        projectAToken, sessionA);
      assert.deepEqual(result.results, [], `include_history=${includeHistory}: ${JSON.stringify(result)}`);
    }
    // An all-scope Binding resumed in A searches A's effective project, B.
    const allInA = (await resume(allToken, scopeA)).session_token;
    result = await search({ query: 'mergedsecretmarker', context_key: scopeA, include_history: true }, allToken, allInA);
    assert.ok(recordIds(result).includes(recordB), JSON.stringify(result));
    assert.ok(result.results.some((r) => r.kind === 'event' && Array.isArray(r.target_refs)), JSON.stringify(result));

    // Byte budget: the first row is returned even when it alone is over the budget.
    // Equal scores rank the newest first, so the large row is created last.
    await create('global', 'Oversize second', `oversizemarker ${'y'.repeat(100)}`);
    const big = await create('global', 'Oversize note', `oversizemarker ${'x'.repeat(6000)}`);
    result = await search({ query: 'oversizemarker', context_key: 'global', max_bytes: 4096 });
    assert.equal(result.page.returned, 1);
    assert.equal(result.results[0].id, big);
    assert.equal(result.page.oversize_first_item, true);
    assert.equal(result.page.truncated, true);

    // The paging limit: a page that reaches 10000 results has no next_cursor.
    // A migration leaves statement_timeout = 30s on this connection; the bulk
    // insert below can take longer on a busy runner.
    await admin.query('set statement_timeout = 0');
    await admin.query(`insert into public.whimwren_memories
      select (jsonb_populate_record(null::public.whimwren_memories, to_jsonb(m) || jsonb_build_object(
        'id', gen_random_uuid(), 'title', 'Bulk cap note ' || g, 'content', 'bulkcapmarker',
        'idempotency_key', null, 'record_key', null))).*
      from public.whimwren_memories m, generate_series(1,10003) g where m.id=$1`, [note]);
    result = await search({ query: 'bulkcapmarker', context_key: 'global', include_history: true, limit: 2, cursor: 9990 });
    assert.equal(result.page.next_cursor, 9992, JSON.stringify(result.page));
    assert.equal(result.page.cursor_limit_reached, false);
    result = await search({ query: 'bulkcapmarker', context_key: 'global', include_history: true, limit: 1, cursor: 10000 });
    assert.equal(result.page.returned, 1, JSON.stringify(result.page));
    assert.equal(result.page.truncated, true);
    assert.equal(result.page.next_cursor, null);
    assert.equal(result.page.cursor_limit_reached, true);

    // Lazy search. 1500 current records match; a page of ten fences eleven of
    // them, never calls the scope function and scores only the matching rows.
    const copyNotes = (source, count, title, content, extra = {}, daysNewer = 0) => admin.query(`insert into public.whimwren_memories
      select (jsonb_populate_record(null::public.whimwren_memories, to_jsonb(m) || jsonb_build_object(
        'id', gen_random_uuid(), 'title', $3::text || ' ' || g, 'content', $4::text,
        'idempotency_key', null, 'record_key', null, 'updated_at', m.updated_at + make_interval(days => $6::int)) || $5::jsonb)).*
      from public.whimwren_memories m, generate_series(1,$2::int) g where m.id=$1 returning id`,
      [source, count, title, content, JSON.stringify(extra), daysNewer]);
    // The view also holds this connection's not yet flushed calls of earlier
    // transactions, so the search is measured as a difference within one.
    const callsSoFar = async () => Object.fromEntries((await gateway.query(`select funcname, sum(calls)::int calls
      from pg_stat_xact_user_functions where schemaname='whimwren_private' and funcname in
        ('record_currentness_fence','search_scope_allowed_v2','search_score_lc_v1') group by funcname`))
      .rows.map((r) => [r.funcname, r.calls]));
    const counted = async (input) => {
      await gateway.query('begin');
      try {
        const start = await callsSoFar();
        const value = await search(input);
        const end = await callsSoFar();
        const made = (name) => (end[name] ?? 0) - (start[name] ?? 0);
        return { result: value, fence: made('record_currentness_fence'),
          scope: made('search_scope_allowed_v2'), score: made('search_score_lc_v1') };
      } finally { await gateway.query('rollback'); }
    };
    await copyNotes(note, 1500, 'Lazy note', 'lazyfencemarker');
    await admin.query('analyze');
    for (const input of [{}, { context_key: 'global' }]) {
      const seen = await counted({ query: 'lazyfencemarker', limit: 10, ...input });
      assert.equal(seen.result.page.returned, 10, JSON.stringify(seen.result.page));
      assert.equal(seen.result.page.next_cursor, 10);
      assert.equal(seen.result.record_candidates_capped, false);
      assert.ok(seen.fence >= 10 && seen.fence <= 11, `calls: fence ${seen.fence}, scope ${seen.scope}, score ${seen.score}`);
      assert.equal(seen.scope, 0, 'scope function calls');
      assert.equal(seen.score, 1500, 'only the matching rows are scored');
    }

    // Stale records ranked ahead (newer than every current one): 30 done tasks
    // and 30 superseded notes. The fence keeps going until the page is full.
    const staleTask = (await rpc(allToken, 'whimwren_record_mutate', { operation: 'create', record_type: 'task',
      record_schema_version: 1, lifecycle_status: 'active', scope: 'global', idempotency_key: uuid(),
      authority: 'observed', confidence_reason: 'fixture', source_refs: [], source_unavailable_reason: 'fixture',
      mutation: { title: 'Stale source', content: 'unrelated', type_fields: { execution_bucket: 'later' } } })).target_refs[0].id;
    const done = (await copyNotes(staleTask, 30, 'Lazy done', 'lazyfencemarker', { status: 'done' }, 1)).rows.map((r) => r.id);
    const replaced = (await copyNotes(note, 30, 'Lazy replaced', 'lazyfencemarker', {}, 2)).rows.map((r) => r.id);
    for (const id of replaced) await copyNotes(note, 1, 'Successor', 'unrelated successor', { supersedes_id: id });
    await admin.query('analyze');
    for (const cursor of [0, 5]) {
      const seen = await counted({ query: 'lazyfencemarker', context_key: 'global', limit: 10, cursor });
      assert.equal(seen.result.page.returned, 10, JSON.stringify(seen.result.page));
      assert.equal(seen.result.page.next_cursor, cursor + 10);
      assert.ok(seen.result.results.every((r) => r.authoritative && !done.includes(r.id) && !replaced.includes(r.id)),
        'only current records are returned');
      assert.equal(seen.fence, 60 + cursor + 11, 'the stale rows and then one page');
    }

    // More candidates than the cap: the fence still counts to cap+1.
    const capped = await counted({ query: 'bulkcapmarker', context_key: 'global', limit: 10 });
    assert.equal(capped.result.record_candidates_capped, true);
    assert.equal(capped.fence, 2001);

    // Text first: what a search reads of the record, event and carrier tables
    // and how often it resolves a context do not grow with unrelated rows.
    const addEvents = async (count, contexts, contextPrefix, marker) => {
      await admin.query(`with added as (
          insert into public.whimwren_context_events(user_id,context_key,event_type,payload)
          select $1::uuid,case when $3::int=0 then 'global' else $4::text||(g % nullif($3::int,0)) end,'note',
            jsonb_build_object('marker',$5::text,'n',g)
          from generate_series(1,$2::int) g returning id,user_id)
        insert into whimwren_private.event_truth_carriers(event_id,user_id,canonical_scope,dimensions,visibility,source_kind,carrier_state)
        select id,user_id,'global',array['snapshot'],'work_log','legacy','ACTIVE_UNSTRUCTURED' from added`,
        [userId, count, contexts, contextPrefix, marker]);
    };
    for (const title of ['Narrow one', 'Narrow two', 'Narrow three']) await create('global', title, 'narrowmarker');
    await addEvents(2, 0, '', 'narrowmarker');
    const measured = async (input) => {
      const read = async () => Object.fromEntries((await gateway.query(`select relname,
          (coalesce(seq_tup_read,0)+coalesce(idx_tup_fetch,0))::int n from pg_stat_xact_user_tables
        where (schemaname,relname) in (('public','whimwren_memories'),('public','whimwren_context_events'),
          ('whimwren_private','event_truth_carriers'))`)).rows.map((r) => [r.relname, r.n]));
      const resolved = async () => (await gateway.query(`select coalesce(sum(calls),0)::int n from pg_stat_xact_user_functions
        where schemaname='whimwren_private' and funcname='event_canonical_scope'`)).rows[0].n;
      await gateway.query('begin');
      try {
        const readStart = await read();
        const resolvedStart = await resolved();
        const value = await search(input);
        const readEnd = await read();
        const resolvedEnd = await resolved();
        const reads = Object.fromEntries(Object.keys(readEnd).map((k) => [k, readEnd[k] - (readStart[k] ?? 0)]));
        return { result: value, reads, resolved: resolvedEnd - resolvedStart };
      } finally { await gateway.query('rollback'); }
    };
    const narrow = [{ query: 'narrowmarker', context_key: 'global' }, { query: 'narrowmarker' },
      { query: 'narrowmarker', include_history: true }];
    await admin.query('analyze');
    const resolvedBefore = [];
    for (const input of narrow) resolvedBefore.push((await measured(input)).resolved);
    await copyNotes(note, 3000, 'Unrelated', 'unrelated body');
    await addEvents(3000, 20, 'textfirst-context-', 'unrelated payload');
    await admin.query('analyze');
    const grown = [];
    for (const input of narrow) grown.push(await measured(input));
    const report = JSON.stringify(grown.map((seen, i) => ({ input: narrow[i], reads: seen.reads,
      resolved: [resolvedBefore[i], seen.resolved] })));
    for (const [i, seen] of grown.entries()) {
      assert.deepEqual(seen.result.results.map((r) => r.kind).sort(), ['event', 'event', 'record', 'record', 'record'],
        JSON.stringify(seen.result));
      assert.equal(Object.keys(seen.reads).length, 3, report);
      for (const n of Object.values(seen.reads)) assert.ok(n <= 200, `rows read grow with the tables: ${report}`);
      assert.equal(seen.resolved, resolvedBefore[i], `contexts resolved grow with the events: ${report}`);
    }

    // Keep warm. The whole chain above was applied without pg_cron.
    const keepWarm = 'whimwren_private.search_text_keep_warm_v1()';
    assert.equal((await admin.query('select to_regprocedure($1) is not null ok', [keepWarm])).rows[0].ok, true,
      `${keepWarm} is missing`);
    for (const role of ['anon', 'authenticated', 'service_role']) {
      assert.equal((await admin.query('select has_function_privilege($1,$2,\'execute\') ok',
        [role, keepWarm])).rows[0].ok, false, `${role} ${keepWarm}`);
    }

    // With pg_cron (stubbed as production-schema-drift.mjs does), replaying the
    // migration twice leaves one job.
    await admin.query(`create schema cron;
      create table cron.job(jobid bigserial primary key, jobname text unique, schedule text, command text);
      create function cron.schedule(text,text,text) returns bigint language sql as
        $$insert into cron.job(jobname,schedule,command) values($1,$2,$3)
          on conflict(jobname) do update set schedule=excluded.schedule, command=excluded.command returning jobid$$;`);
    const migration = await fs.readFile(
      path.join(root, 'supabase/migrations/20261224070000_search_text_keep_warm_v1.sql'), 'utf8');
    await admin.query(migration);
    await admin.query(migration);
    const jobs = (await admin.query('select jobname,schedule,command from cron.job')).rows;
    assert.deepEqual(jobs, [{ jobname: 'whimwren-search-text-keep-warm', schedule: '*/2 * * * *',
      command: `set local statement_timeout='3s'; select ${keepWarm}` }]);

    // Every stored text but the checkpoints is read, long ones included: random
    // event text stays above 8KB after compression and is stored out of line.
    // A record's content is at most 8000 characters.
    const longText = () => crypto.randomBytes(12000).toString('base64');
    for (let i = 0; i < 4; i += 1) {
      await create('global', `Long note ${i}`, crypto.randomBytes(5600).toString('base64'));
    }
    await admin.query(`insert into public.whimwren_context_events(user_id,context_key,event_type,payload)
      select $1::uuid,'global','note',jsonb_build_object('marker','keepwarmlong','body',body)
      from unnest($2::text[]) body`, [userId, Array.from({ length: 8 }, longText)]);
    await admin.query(`insert into whimwren_private.search_text_v1(user_id,source,source_id,text_lc)
      values($1,'checkpoint',$2,'keepwarm checkpoint text')`, [userId, uuid()]);
    const longRows = `source<>'checkpoint' and pg_column_size(text_lc)>8192`;
    assert.equal((await admin.query(`select count(*)::int n from whimwren_private.search_text_v1 where ${longRows}`)).rows[0].n, 8);
    const expected = (await admin.query(`select sum(octet_length(text_lc)) filter(where source<>'checkpoint') warm,
      sum(octet_length(text_lc)) total from whimwren_private.search_text_v1`)).rows[0];
    const warmed = async () => (await admin.query(`select ${keepWarm} v`)).rows[0].v;
    assert.equal(await warmed(), expected.warm);
    assert.ok(BigInt(expected.total) > BigInt(expected.warm), 'a checkpoint text is left out');
    const blocks = async () => {
      const plan = (await admin.query(`explain (analyze, buffers, format json) select ${keepWarm}`))
        .rows[0]['QUERY PLAN'][0].Plan;
      return plan['Shared Hit Blocks'] + plan['Shared Read Blocks'];
    };
    const withLong = await blocks();
    // The same heap without the long rows: the difference is their stored parts.
    await admin.query('begin');
    let withoutLong;
    try {
      await admin.query(`delete from whimwren_private.search_text_v1 where ${longRows}`);
      withoutLong = await blocks();
    } finally { await admin.query('rollback'); }
    assert.ok(withLong - withoutLong >= 16, `long texts are not read: ${withLong} blocks, ${withoutLong} without them`);

    // The job command changes no stored text and no search answer.
    const stored = async () => (await admin.query(`select count(*)::int n,
      md5(string_agg(md5(t::text),'' order by user_id,source,source_id)) h
      from whimwren_private.search_text_v1 t`)).rows[0];
    const storedBefore = await stored();
    const question = { query: 'rereviewmarker', context_key: 'global' };
    const answerBefore = await search(question);
    assert.deepEqual(recordIds(answerBefore), [note]);
    await admin.query(jobs[0].command);
    assert.deepEqual(await stored(), storedBefore);
    assert.deepEqual(await search(question), answerBefore);
  } finally {
    for (const client of clients.reverse()) await client.end().catch(() => {});
    await stopCluster(server);
    await removeTestDirectory(directory);
  }
});
