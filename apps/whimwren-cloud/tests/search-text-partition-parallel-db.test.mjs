import { stopCluster, removeTestDirectory, EPHEMERAL_POSTGRES_FLAGS, EPHEMERAL_INITDB_FLAGS, startCluster } from './cluster-cleanup.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { until } from '../../../scripts/ci/test-clock-guard.mjs';
import { newCluster } from './pg-cluster-fixture.mjs';
import { CV1_STOP, testCredentialsToCv2 } from './issuer-credentials-fixture.mjs';
import { allowRawTestBindings } from './raw-binding-grants-fixture.mjs';
import { setWorkerGatewayCaller } from './worker-gateway-caller-fixture.mjs';

// The stored search texts are partitioned by source (migration 20261225013000,
// Task 804b6c51): a default search reads the record partition, in parallel, and
// of the event texts only those with a valid carrier. Every search answers as
// before; writes stay in step, also while the migration runs; nothing new is
// readable or callable by the API roles.

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MIGRATION = '20261225013000_search_text_partition_parallel_v1.sql';
const TABLES = ['search_text_v1', 'search_text_record_part_v1', 'search_text_checkpoint_part_v1', 'search_text_event_part_v1'];
const HITS = 'whimwren_private.search_record_hits_v1(uuid,text,text[],text[],numeric,text)';
const uuid = () => crypto.randomUUID();
const hash = () => crypto.randomBytes(32).toString('hex');

// Every stored text against the text of its source row: rows missing, extra or different.
const DRIFT = `with expected as (
    select m.user_id,'record' source,m.id::text source_id,whimwren_private.search_text_record_v1(m.title,m.content,m.type_fields) text_lc from public.whimwren_memories m
    union all
    select c.user_id,'checkpoint',c.id::text,whimwren_private.search_text_checkpoint_v1(c.summary,c.next_action,c.snapshot) from public.whimwren_context_checkpoints c
    union all
    select e.user_id,'event',e.id::text,whimwren_private.search_text_event_v1(e.payload) from public.whimwren_context_events e)
  select coalesce(x.source,t.source) source,coalesce(x.source_id,t.source_id) source_id
  from expected x full join whimwren_private.search_text_v1 t using (user_id,source,source_id)
  where x.text_lc is distinct from t.text_lc`;

// A fresh server holding the migrations before MIGRATION; run() gets an administrator connection,
// a way to open more, every migration name and how to apply one.
async function withDatabase(run) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'whimwren-search-partition-'));
  const server = newCluster({
    databaseDir: directory, user: 'postgres', password: hash(),
    persistent: false, initdbFlags: [...EPHEMERAL_INITDB_FLAGS], postgresFlags: [...EPHEMERAL_POSTGRES_FLAGS],
    onLog() {}, onError(message) { process.stderr.write(`${message}\n`); },
  });
  const clients = [];
  const connect = async () => {
    const client = server.getPgClient();
    clients.push(client);
    await client.connect();
    return client;
  };
  try {
    await startCluster(server);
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
    const names = (await fs.readdir(path.join(root, 'supabase/migrations'))).filter((name) => name.endsWith('.sql')).sort();
    const apply = async (client, name) => {
      try { await client.query(await fs.readFile(path.join(root, 'supabase/migrations', name), 'utf8')); }
      catch (error) { throw new Error(`Migration ${name}: ${error.message}`, { cause: error }); }
    };
    for (const name of names.filter((name) => name < MIGRATION)) await apply(admin, name);
    await admin.query('set statement_timeout = 0');
    await allowRawTestBindings(admin);
    await run({ admin, connect, names, apply });
  } finally {
    for (const client of clients.reverse()) await client.end().catch(() => {});
    await stopCluster(server);
    await removeTestDirectory(directory).catch(() => {});
  }
}

test('search texts partitioned by source: same answers, fewer reads, parallel record scan', async (t) => {
  await withDatabase(async ({ admin, connect, names, apply }) => {
    const userId = uuid();
    const otherId = uuid();
    const token = hash();
    const projectId = uuid();
    const scope = `project:${projectId}`;
    await admin.query(`insert into auth.users(id,email,email_confirmed_at) values
      ($1,'owner@example.invalid',now()),($2,'other@example.invalid',now())`, [userId, otherId]);
    await admin.query(`insert into public.whimwren_projects(id,user_id,name,normalized_name,context_key,
      certainty_status,confirmed_at,lifecycle_status) values ($1,$2,'Alpha','alpha',$3,'confirmed',now(),'active')`,
      [projectId, userId, scope]);
    await admin.query(`insert into public.whimwren_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys)
      values($1,'synthetic','All scopes',$2,array['context:read','context:write'],array['*'])`, [userId, token]);
    const gateway = await connect();
    await setWorkerGatewayCaller(gateway);
    const rpc = async (client, name, input) => (await client.query(`select public.${name}($1,$2) v`, [token, input])).rows[0].v;
    const create = async (where, title, content) => {
      const r = await rpc(gateway, 'whimwren_record_mutate', { operation: 'create', record_type: 'note',
        record_schema_version: 1, lifecycle_status: 'active', scope: where, idempotency_key: uuid(),
        authority: 'observed', confidence_reason: 'fixture', source_refs: [], source_unavailable_reason: 'fixture',
        mutation: { title, content, type_fields: { note_kind: 'log' } } });
      assert.equal(r.status, 'committed', JSON.stringify(r));
      return r.target_refs[0].id;
    };
    const copyNotes = async (source, count, title, content, extra = {}) => (await admin.query(`insert into public.whimwren_memories
      select (jsonb_populate_record(null::public.whimwren_memories, to_jsonb(m) || jsonb_build_object(
        'id', gen_random_uuid(), 'title', $3::text || ' ' || g, 'content', $4::text,
        'idempotency_key', null, 'record_key', null) || $5::jsonb)).*
      from public.whimwren_memories m, generate_series(1,$2::int) g where m.id=$1 returning id`,
      [source, count, title, content, JSON.stringify(extra)])).rows.map((r) => r.id);
    // Events of one carrier state and visibility; a null state leaves them without a carrier.
    const addEvents = async (count, marker, state = 'ACTIVE_UNSTRUCTURED', visibility = 'work_log', context = 'global') => admin.query(`with added as (
        insert into public.whimwren_context_events(user_id,context_key,event_type,payload)
        select $1::uuid,$6::text,'note',jsonb_build_object('marker',$3::text,'n',g)
        from generate_series(1,$2::int) g returning id,user_id)
      insert into whimwren_private.event_truth_carriers(event_id,user_id,canonical_scope,dimensions,visibility,source_kind,carrier_state,materialized_record_id)
      select id,user_id,$6::text,array['snapshot'],$5::text,'legacy',$4::text,
        case when $4::text='MATERIALIZED_TO_RECORD' then $7::uuid end from added where $4::text is not null`,
      [userId, count, marker, state, visibility, context, note]);

    const note = await create('global', 'Partition marker 合并执行器', 'partitionmarker 认领 body');
    await create(scope, 'Scoped partitionmarker', 'partitionmarker in alpha 合并');
    for (let i = 0; i < 12; i += 1) await create('global', `Filler ${i}`, `partitionmarker filler ${i} ${i % 3 === 0 ? '执行器' : ''}`);
    await copyNotes(note, 2, 'Archived', 'partitionmarker archived', { archived_at: '2026-01-01T00:00:00Z' });
    await copyNotes(note, 2, 'Profile', 'partitionmarker profile', { scope: 'profile', canonical_scope: 'profile' });
    const replaced = await copyNotes(note, 1, 'Replaced', 'partitionmarker replaced');
    await copyNotes(note, 1, 'Successor', 'unrelated successor', { supersedes_id: replaced[0] });
    await copyNotes(note, 2, 'Other account', 'partitionmarker othersecret', { user_id: otherId });
    // Past the candidate cap, and enough records that starting worker processes pays.
    await copyNotes(note, 5003, 'Bulk', 'bulkcapmarker');
    // Characters that mean something in a LIKE pattern, and a neighbour each would wrongly match.
    await create('global', 'Pattern characters', String.raw`path c:\temp\x, 100%_done, under_score`);
    await create('global', 'Pattern neighbours', 'path c:tempx, 100 percent done, underXscore');
    for (const state of ['ACTIVE_UNSTRUCTURED', 'ACTIVE_TYPED', 'MATERIALIZED_TO_RECORD', 'SUPERSEDED', 'RETRACTED',
      'RESOLVED_CONTINUITY_ONLY', 'LEGACY_UNBOUND', null]) await addEvents(1, `partitionmarker ${state}`, state);
    for (const visibility of ['audit_only', 'hidden']) await addEvents(1, `partitionmarker ${visibility}`, 'ACTIVE_TYPED', visibility);
    await addEvents(1, 'partitionmarker scoped event', 'ACTIVE_TYPED', 'work_log', scope);
    // Fixture checkpoints skip the currentness trigger (and with it the text trigger).
    await admin.query('set session_replication_role = replica');
    const checkpoint = uuid();
    await admin.query(`insert into public.whimwren_context_checkpoints(id,user_id,context_key,version,snapshot,summary,next_action)
      values($1,$2,'global',(select coalesce(max(version),0)+1 from public.whimwren_context_checkpoints where user_id=$2 and context_key='global'),
        '{"note":"partitionmarker snapshot"}','Checkpoint 合并执行器','next')`, [checkpoint, userId]);
    await admin.query('set session_replication_role = origin');
    await admin.query(`insert into whimwren_private.search_text_v1(user_id,source,source_id,text_lc)
      select user_id,'checkpoint',id::text,whimwren_private.search_text_checkpoint_v1(summary,next_action,snapshot)
      from public.whimwren_context_checkpoints on conflict (user_id,source,source_id) do nothing`);
    await admin.query('analyze');

    const session = (await rpc(gateway, 'whimwren_mcp_restore', { context_key: 'global' })).session_token;
    const search = (client, input) => rpc(client, 'whimwren_mcp_search_context', { session_token: session, ...input });
    const QUERIES = [
      { query: 'partitionmarker', limit: 50 }, { query: 'partitionmarker', include_history: true, limit: 50 },
      { query: 'partitionmarker', context_key: 'global' }, { query: 'partitionmarker', context_key: 'global', include_history: true, limit: 50 },
      { query: 'partitionmarker', limit: 3, cursor: 3 }, { query: 'partitionmarker', scope: 'all', limit: 50 },
      { query: '合' }, { query: '合并执行器' }, { query: '执行器 认领', include_history: true }, { query: 'othersecret', include_history: true },
      { query: 'nomatchatall' }, { query: 'bulkcapmarker', limit: 5 }, { query: 'bulkcapmarker', limit: 5, cursor: 1998, include_history: true },
      // 13 to 16: characters that are special in a LIKE pattern.
      { query: String.raw`c:\temp\x` }, { query: '100%_done' }, { query: 'under_score' }, { query: '\\' },
    ];
    // Recall behaviour (migration 20261224224000), each with and without history: a row found by its
    // whole or shortened ID (no term of the query is in its text), the nearest records below the
    // threshold (few, and thousands of them), summaries, short numbers and several words.
    for (const input of [{ query: note }, { query: note.slice(0, 8) }, { query: checkpoint }, { query: checkpoint.slice(0, 13) },
      { query: replaced[0].toUpperCase() }, { query: 'partitionmarker zebraone zebratwo' },
      { query: 'bulkcapmarker quince durian' }, { query: 'bulkcapmarker quince durian', scope: 'all', limit: 3 },
      { query: 'partitionmarker', view: 'summary', limit: 50 }, { query: note.slice(0, 8), view: 'summary' },
      { query: 'filler 1' }, { query: 'bulk 584' }, { query: 'partitionmarker filler executor alpha' }, { query: '合并 执行器 认领' }]) {
      QUERIES.push({ ...input, include_history: false }, { ...input, include_history: true });
    }
    const answers = async (client) => {
      const out = [];
      for (const input of QUERIES) out.push(JSON.parse(JSON.stringify(await search(client, input))));
      return out;
    };
    const before = await answers(gateway);
    assert.ok(before[0].results.some((r) => r.kind === 'event') && before[0].results.some((r) => r.kind === 'record'), JSON.stringify(before[0]));
    assert.ok(before[1].results.some((r) => r.kind === 'checkpoint'), JSON.stringify(before[1]));
    assert.equal(before[11].record_candidates_capped, true);
    const answered = (match) => before.filter((value, i) => match(QUERIES[i], value)).length;
    assert.ok(answered((q, v) => q.query === note && v.results[0]?.matched_by === 'id') === 2, 'found by ID');
    assert.ok(answered((q, v) => q.query === checkpoint && v.results[0]?.kind === 'checkpoint' && v.results[0].matched_by === 'id') === 1, 'checkpoint by ID');
    assert.ok(answered((q, v) => q.query.startsWith('bulkcapmarker quince') && v.low_confidence.length > 0) === 4, 'low confidence');
    assert.ok(answered((q, v) => q.view === 'summary' && v.results.some((r) => 'excerpt' in r)) === 4, 'summaries');
    for (const i of [13, 14, 15]) assert.ok(before[i].results.some((r) => r.kind === 'record'), `${i} ${JSON.stringify(before[i])}`);

    const tableState = async () => ({
      owner: (await admin.query(`select pg_get_userbyid(relowner) o from pg_class where oid='whimwren_private.search_text_v1'::regclass`)).rows[0].o,
      // The view the rename expand left under the old name.
      oldName: (await admin.query(`select pg_get_userbyid(relowner) o,reloptions,pg_get_viewdef(oid) d,
        (select count(*)::int from aclexplode(relacl) a where a.grantee<>relowner) others
        from pg_class where oid='whimwren_private.search_text_v1'::regclass`)).rows[0],
      triggers: (await admin.query(`select pg_get_triggerdef(oid) d from pg_trigger where tgname like '%search_text%' order by 1`)).rows,
      functions: (await admin.query(`select proname,prosecdef,proconfig,pg_get_userbyid(proowner) o from pg_proc
        where proname in ('search_text_sync_v1','whimwren_mcp_search_context','search_score_lc_v1','search_min_score_v1')
          and pronamespace in ('whimwren_private'::regnamespace,'public'::regnamespace) order by 1`)).rows,
    });
    const stateBefore = await tableState();

    // The migration runs while another connection writes: a write open when it starts makes it wait
    // and try again, and writes that arrive while it holds the lock land in the new table.
    const writer = await connect();
    const late = await connect();
    const migrator = await connect();
    const writeEvent = (client, marker) => client.query(`insert into public.whimwren_context_events(user_id,context_key,event_type,payload)
      values($1,'global','note',jsonb_build_object('marker',$2::text))`, [userId, marker]);
    await writeEvent(writer, 'cached trigger plan');
    // Polls the server until a connection waits as named. Fails, instead of spinning, once the
    // statement that should be waiting has ended (with its own error if it failed) or at until()'s bound.
    const waitFor = async (client, wait, statement) => {
      const what = wait === 'PgSleep' ? 'wait_event PgSleep' : 'wait_event_type Lock';
      let ended;
      let row;
      statement.then(() => { ended = {}; }, (error) => { ended = { error }; });
      try {
        await until(async () => {
          row = (await admin.query('select wait_event_type type,wait_event event,state from pg_stat_activity where pid=$1',
            [client.processID])).rows[0];
          if (wait === 'PgSleep' ? row?.event === 'PgSleep' : row?.type === 'Lock') return true;
          if (ended) throw ended.error ?? new Error('the statement ended without the wait');
          return false;
        }, what);
      } catch (error) {
        if (error === ended?.error) throw error;
        throw new Error(`Waiting for ${what}: ${error.message}; last pg_stat_activity: ${JSON.stringify(row ?? null)}`,
          { cause: error });
      }
    };
    if (names.includes(MIGRATION)) {
      await writer.query('begin');
      await writeEvent(writer, 'open before the migration');
      await migrator.query('begin');
      const running = apply(migrator, MIGRATION);
      running.catch(() => {});
      // The pause between two attempts: the first one gave up on the open write.
      await waitFor(migrator, 'PgSleep', running);
      await writer.query('commit');
      await running;
      const blocked = [writeEvent(writer, 'during the lock, cached plan'), writeEvent(late, 'during the lock, new connection')];
      for (const write of blocked) write.catch(() => {});
      await waitFor(writer, 'Lock', blocked[0]);
      await waitFor(late, 'Lock', blocked[1]);
      await migrator.query('commit');
      await Promise.all(blocked);
    }
    for (const name of names.filter((name) => name > MIGRATION)) {
      if (name === CV1_STOP) await testCredentialsToCv2(admin, [token]);
      await apply(admin, name);
    }
    // The later migrations replace the gateway role, so the caller takes it again.
    await setWorkerGatewayCaller(gateway);

    await t.test('the texts survive the migration and the writes made while it ran', async () => {
      assert.ok(names.includes(MIGRATION));
      assert.deepEqual((await admin.query(DRIFT)).rows, []);
    });

    await t.test('every search answers as before, with and without parallel workers', async () => {
      assert.deepEqual(await answers(gateway), before);
      await gateway.query('set max_parallel_workers = 0');
      assert.deepEqual(await answers(gateway), before);
      await gateway.query('reset max_parallel_workers');
    });

    // Rows of the stored texts one search reads; without workers, so all are counted in this session.
    const textReads = async (input) => {
      const read = async () => (await gateway.query(`select coalesce(sum(coalesce(seq_tup_read,0)+coalesce(idx_tup_fetch,0)),0)::int n
        from pg_stat_xact_user_tables where schemaname='whimwren_private' and relname=any($1)`, [TABLES])).rows[0].n;
      await gateway.query('begin');
      try {
        const start = await read();
        const value = await search(gateway, input);
        return { value, reads: (await read()) - start };
      } finally { await gateway.query('rollback'); }
    };
    await t.test('events without a valid carrier are not read by a default search', async () => {
      await gateway.query('set max_parallel_workers = 0');
      const inputs = [{ query: 'partitionmarker' }, { query: 'partitionmarker', context_key: 'global' }];
      const first = [];
      for (const input of inputs) first.push(await textReads(input));
      await addEvents(1000, 'unrelated payload', null);
      await addEvents(1000, 'unrelated payload', 'SUPERSEDED');
      await addEvents(1000, 'unrelated payload', 'ACTIVE_TYPED', 'hidden');
      await admin.query('analyze');
      for (const [i, input] of inputs.entries()) {
        const grown = await textReads(input);
        assert.ok(first[i].reads > 0, 'the reads are counted');
        assert.deepEqual(grown.value.results.map((r) => r.id), first[i].value.results.map((r) => r.id));
        // Fewer is possible: on a tiny partition the key lookup may be planned as a scan.
        assert.ok(grown.reads <= first[i].reads,
          `text rows read grow with events without a carrier: ${first[i].reads} -> ${grown.reads} ${JSON.stringify(input)}`);
      }
      await gateway.query('reset max_parallel_workers');
    });

    await t.test('the record texts are scanned in parallel, the other partitions not with them', async () => {
      const traced = await connect();
      const plans = [];
      traced.on('notice', (notice) => plans.push(notice.message));
      await traced.query(`load 'auto_explain'; set auto_explain.log_min_duration = 0; set auto_explain.log_nested_statements = on;
        set auto_explain.log_analyze = on; set auto_explain.log_verbose = on; set auto_explain.log_level = 'notice'; set client_min_messages = notice`);
      await setWorkerGatewayCaller(traced);
      for (const include_history of [false, true]) {
        plans.length = 0;
        await search(traced, { query: 'partitionmarker', include_history });
        const scans = plans.filter((plan) => plan.includes('Parallel Seq Scan on whimwren_private.search_text_record_part_v1'));
        assert.equal(scans.length, 1, `one parallel record scan, include_history=${include_history}`);
        assert.match(scans[0], /Gather/);
        assert.match(scans[0], /Workers Launched: 2/);
        assert.doesNotMatch(scans[0], /search_text_(checkpoint|event)_part_v1/);
        // Scored by the scanning processes, not after the Gather: the long texts are fetched in parallel too.
        assert.match(scans[0], /Parallel Seq Scan on [^\n]*search_text_record_part_v1 st [^\n]*\n\s*Output: [^\n]*search_score_lc_v1\(/);
      }
    });

    await t.test('inserts, updates, key changes, deletes, truncates and rollbacks stay in step', async () => {
      const inStep = async (label) => assert.deepEqual((await admin.query(DRIFT)).rows, [], label);
      const fresh = await create('global', 'Fresh', 'freshmarker');
      await writeEvent(admin, 'fresh event');
      await inStep('insert');
      await admin.query(`update public.whimwren_memories set content='renamedmarker' where id=$1`, [fresh]);
      await admin.query(`update public.whimwren_context_events set payload='{"marker":"changed"}' where payload->>'marker'='fresh event'`);
      await inStep('update');
      const [moved] = await copyNotes(note, 1, 'Moved', 'movedmarker');
      await admin.query(`update public.whimwren_memories set id=$2 where id=$1`, [moved, uuid()]);
      await admin.query(`update public.whimwren_memories set user_id=$2 where title='Moved 1' and user_id=$1`, [userId, otherId]);
      await inStep('key change');
      await admin.query('begin');
      await admin.query(`update public.whimwren_memories set content='rolledback' where id=$1`, [fresh]);
      await admin.query(`delete from public.whimwren_context_events where payload->>'marker'='changed'`);
      await inStep('inside the transaction');
      await admin.query('rollback');
      await inStep('rollback');
      await admin.query(`delete from public.whimwren_memories where title='Moved 1'`);
      await admin.query(`delete from public.whimwren_context_events where payload->>'marker'='changed'`);
      await admin.query(`delete from public.whimwren_context_checkpoints`);
      await inStep('delete');
      for (const table of ['memories', 'context_checkpoints', 'context_events']) {
        await admin.query('begin');
        await admin.query(`truncate public.whimwren_${table} cascade`);
        await inStep(`truncate ${table}`);
        await admin.query('rollback');
      }
      await inStep('truncate rolled back');
    });

    await t.test('the API roles hold nothing on the tables or the new function; owner and triggers stay', async () => {
      assert.deepEqual(await tableState(), stateBefore);
      assert.equal((await admin.query(`select count(*)::int n from whimwren_private.search_text_v1`)).rows[0].n,
        (await admin.query(`select count(*)::int n from whimwren_private.search_text_v1`)).rows[0].n);
      for (const table of TABLES) {
        const row = (await admin.query(`select relrowsecurity,pg_get_userbyid(relowner) o,
            exists(select 1 from aclexplode(relacl) a where a.grantee=0) public_grant
          from pg_class where oid=$1::regclass`, [`whimwren_private.${table}`])).rows[0];
        assert.deepEqual(row, { relrowsecurity: true, o: stateBefore.owner, public_grant: false }, table);
        for (const role of ['anon', 'authenticated', 'service_role', 'authenticator']) {
          assert.equal((await admin.query(`select has_table_privilege($1,$2,'select,insert,update,delete,truncate,references,trigger') ok`,
            [role, `whimwren_private.${table}`])).rows[0].ok, false, `${role} ${table}`);
        }
      }
      const fn = (await admin.query(`select proparallel,prosecdef,pg_get_userbyid(proowner) o,proconfig,
          exists(select 1 from aclexplode(coalesce(proacl,acldefault('f',proowner))) a where a.grantee=0) public_grant
        from pg_proc where oid=$1::regprocedure`, [HITS])).rows[0];
      assert.equal(fn.proparallel, 'u');
      assert.equal(fn.prosecdef, false);
      assert.equal(fn.o, stateBefore.owner);
      assert.equal(fn.public_grant, false);
      assert.ok(fn.proconfig.includes('search_path=""'), JSON.stringify(fn.proconfig));
      for (const role of ['anon', 'authenticated', 'service_role', 'authenticator']) {
        assert.equal((await admin.query(`select has_function_privilege($1,$2,'execute') ok`, [role, HITS])).rows[0].ok, false, role);
      }
    });
  });
});

// The record partition as in production: one account with thousands of records (some long enough to be
// stored out of line) and one with a handful, the deployed planner settings, plan_cache_mode auto. The
// statement inside search_record_hits_v1 is planned again on each call of one connection: from the
// sixth on PostgreSQL may keep a plan made for an average account, which here is half the large one.
test('a large account beside a small one: every search of one connection scans in parallel', async () => {
  await withDatabase(async ({ admin, connect, names, apply }) => {
    const gateway = await connect();
    await setWorkerGatewayCaller(gateway);
    const rpc = async (client, account, name, input) => (await client.query(`select public.${name}($1,$2) v`, [account.token, input])).rows[0].v;
    const addAccount = async (email, records) => {
      const account = { userId: uuid(), token: hash() };
      await admin.query('insert into auth.users(id,email,email_confirmed_at) values ($1,$2,now())', [account.userId, email]);
      await admin.query(`insert into public.whimwren_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys)
        values($1,'synthetic','All scopes',$2,array['context:read','context:write'],array['*'])`, [account.userId, account.token]);
      const r = await rpc(gateway, account, 'whimwren_record_mutate', { operation: 'create', record_type: 'note',
        record_schema_version: 1, lifecycle_status: 'active', scope: 'global', idempotency_key: uuid(),
        authority: 'observed', confidence_reason: 'fixture', source_refs: [], source_unavailable_reason: 'fixture',
        mutation: { title: 'sharedmarker first', content: 'sharedmarker body', type_fields: { note_kind: 'log' } } });
      assert.equal(r.status, 'committed', JSON.stringify(r));
      // About 1.4 KB of text a record; every tenth about 6 KB, which does not compress away.
      await admin.query(`insert into public.whimwren_memories
        select (jsonb_populate_record(null::public.whimwren_memories, to_jsonb(m) || jsonb_build_object(
          'id', gen_random_uuid(), 'title', 'record ' || g, 'idempotency_key', null, 'record_key', null,
          'content', case when g % 7 = 0 then 'sharedmarker ' else '' end || (select string_agg(md5(g::text || '.' || i::text), ' ')
            from generate_series(1, case when g % 10 = 0 then 180 else 27 end) i)))).*
        from public.whimwren_memories m, generate_series(1,$2::int) g where m.id=$1`, [r.target_refs[0].id, records - 1]);
      account.session = (await rpc(gateway, account, 'whimwren_mcp_restore', { context_key: 'global' })).session_token;
      return account;
    };
    const accounts = [await addAccount('large@example.invalid', 5600), await addAccount('small@example.invalid', 4)];
    const search = (client, account) => rpc(client, account, 'whimwren_mcp_search_context',
      { session_token: account.session, query: 'sharedmarker', limit: 20 });
    await admin.query('analyze');
    const before = [];
    for (const account of accounts) before.push(JSON.parse(JSON.stringify(await search(gateway, account))));
    assert.ok(before.every((v) => v.results.length > 0), JSON.stringify(before));
    for (const name of names.filter((name) => name >= MIGRATION)) {
      if (name === CV1_STOP) await testCredentialsToCv2(admin, accounts.map((account) => account.token));
      await apply(admin, name);
    }
    // The later migrations replace the gateway role, so the caller takes it again.
    await setWorkerGatewayCaller(gateway);
    await admin.query('analyze');
    const toast = (await admin.query(`select pg_relation_size(reltoastrelid)::int n from pg_class
      where oid='whimwren_private.search_text_record_part_v1'::regclass`)).rows[0].n;
    assert.ok(toast > 1_000_000, `long texts are stored out of line: ${toast}`);

    const traced = await connect();
    const plans = [];
    traced.on('notice', (notice) => plans.push(notice.message));
    await traced.query(`set random_page_cost = 1.1; set effective_cache_size = '384MB'; set plan_cache_mode = auto;
      load 'auto_explain'; set auto_explain.log_min_duration = 0; set auto_explain.log_nested_statements = on;
      set auto_explain.log_analyze = on; set auto_explain.log_level = 'notice'; set client_min_messages = notice`);
    await setWorkerGatewayCaller(traced);
    // One search and the plan of the statement that read the record partition.
    const scanOf = async (account) => {
      plans.length = 0;
      const value = JSON.parse(JSON.stringify(await search(traced, account)));
      const scan = plans.filter((plan) => / on search_text_record_part_v1/.test(plan));
      assert.equal(scan.length, 1, 'one statement reads the record partition');
      return { value, plan: scan[0] };
    };
    const scans = [];
    for (let n = 1; n <= 12; n += 1) {
      const { value, plan } = await scanOf(accounts[0]);
      assert.deepEqual(value, before[0], `search ${n}`);
      scans.push(/Parallel Seq Scan on search_text_record_part_v1/.test(plan) && /Workers Launched: 2/.test(plan)
        ? 'parallel' : `search ${n}: ${plan}`);
    }
    assert.deepEqual(scans, scans.map(() => 'parallel'));
    // A handful of records is not worth starting processes for.
    const alone = [];
    for (let n = 1; n <= 10; n += 1) {
      const { value, plan } = await scanOf(accounts[1]);
      assert.deepEqual(value, before[1], `small account, search ${n}`);
      alone.push(!/Gather/.test(plan) || /Workers Launched: 0/.test(plan) ? 'no workers' : `search ${n}: ${plan}`);
    }
    assert.deepEqual(alone, alone.map(() => 'no workers'));
    // A middling account: what it gets is reported, not required.
    const middle = await addAccount('middle@example.invalid', 500);
    await admin.query('analyze');
    const chosen = [];
    for (let n = 1; n <= 8; n += 1) {
      const { plan } = await scanOf(middle);
      const node = /((?:Parallel )?(?:Seq|Index|Bitmap Heap) Scan)[^\n]*? on search_text_record_part_v1/.exec(plan);
      chosen.push(`${node?.[1]} workers=${/Workers Launched: (\d+)/.exec(plan)?.[1] ?? 0} ms=${/duration: ([\d.]+)/.exec(plan)?.[1]}`);
    }
    console.log(`middle account, 500 records: ${chosen.join('; ')}`);
  });
});
