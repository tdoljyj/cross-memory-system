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

// Search recall (Task f8e2fc28): summary rows, lookup by ID, short numbers as
// whole numbers, and low-confidence candidates when nothing matched. None of
// them shows a Binding more than a full match would.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const uuid = () => crypto.randomUUID();
const hash = () => crypto.randomBytes(32).toString('hex');

test('search recall: summaries, IDs, whole numbers and low-confidence candidates', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'whimwren-search-recall-'));
  const server = newCluster({
    databaseDir: directory, user: 'postgres', password: hash(),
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
    // The complete migration chain must include the formal G6 closeout.
    await findGatewayCloseoutMigration(root);
    await assertGatewayCloseoutBoundary(admin);
    await allowRawTestBindings(admin);
    for (const fn of ['search_number_pattern_v1(text)', 'search_term_hit_v1(text,text)',
      'search_phrase_hit_v1(text,text)', 'search_snippets_v1(text,text,text[],integer)', 'search_row_summary_v1(jsonb,text,text[])']) {
      for (const role of ['anon', 'authenticated', 'service_role']) {
        assert.equal((await admin.query('select has_function_privilege($1,$2,\'execute\') ok',
          [role, `whimwren_private.${fn}`])).rows[0].ok, false, `${role} ${fn}`);
      }
    }

    const userId = uuid();
    const allToken = hash();
    const projectToken = hash();
    const project = uuid();
    const scope = `project:${project}`;
    await admin.query(`insert into auth.users(id,email,email_confirmed_at) values($1,'owner@example.invalid',now())`, [userId]);
    await admin.query(`insert into public.whimwren_projects(id,user_id,name,normalized_name,context_key,
      certainty_status,confirmed_at,lifecycle_status) values($1,$2,'Alpha','alpha',$3,'confirmed',now(),'active')`,
      [project, userId, scope]);
    await admin.query(`insert into public.whimwren_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys)
      values($1,'synthetic','All scopes',$2,array['context:read','context:write'],array['*']),
            ($1,'synthetic','Project only',$3,array['context:read','context:write'],array[$4])`,
      [userId, allToken, projectToken, scope]);
    const gateway = server.getPgClient();
    clients.push(gateway);
    await gateway.connect();
    await setWorkerGatewayCaller(gateway);
    const rpc = async (token, name, input) => (await gateway.query(`select public.${name}($1,$2) v`, [token, input])).rows[0].v;
    const create = async (where, title, content, extra = {}) => {
      const r = await rpc(allToken, 'whimwren_record_mutate', { operation: 'create', record_type: 'note',
        record_schema_version: 1, lifecycle_status: 'active', scope: where, idempotency_key: uuid(),
        authority: 'observed', confidence_reason: 'fixture', source_refs: [], source_unavailable_reason: 'fixture',
        mutation: { title, content, type_fields: { note_kind: 'log', ...extra } } });
      assert.equal(r.status, 'committed', JSON.stringify(r));
      return r.target_refs[0].id;
    };
    const session = async (token, contextKey) => (await rpc(token, 'whimwren_mcp_restore', { context_key: contextKey })).session_token;
    const allSession = await session(allToken, 'global');
    const projectSession = await session(projectToken, scope);
    const search = (input, token = allToken, sess = allSession) =>
      rpc(token, 'whimwren_mcp_search_context', { session_token: sess, ...input });
    const asProject = (input) => search(input, projectToken, projectSession);
    // A random ID in a record's text can hold a short number of a later query (`b7ad` holds 7), so such a record goes when its test ends.
    const archive = (id) => admin.query(`update public.whimwren_memories set archived_at=now(),status='archived' where id=$1`, [id]);
    const recordIds = (result) => result.results.filter((r) => r.kind === 'record').map((r) => r.id);
    const lowIds = (result) => (result.low_confidence ?? []).map((r) => r.id);

    await t.test('a record is found by its ID, whole or shortened, and comes first', async () => {
      const id = await create('global', 'Target of the lookup', 'plain body');
      const mention = await create('global', 'Mentions it', `see ${id} for details`);
      for (const query of [id, id.slice(0, 8), id.slice(0, 13), id.toUpperCase()]) {
        const result = await search({ query });
        assert.deepEqual(recordIds(result), [id, mention], query);
        assert.equal(result.results[0].matched_by, 'id');
        assert.equal(result.results[0].match_score, 1);
        assert.equal(result.results[1].matched_by, undefined);
      }
      assert.deepEqual(recordIds(await search({ query: id.slice(0, 7) })), [mention], 'seven characters are not an ID');
      // An ID opens nothing the Binding cannot read, and no archived record.
      const hidden = await asProject({ query: id });
      assert.deepEqual([hidden.results, lowIds(hidden)], [[], []]);
      await admin.query(`update public.whimwren_memories set archived_at=now(),status='archived' where id=$1`, [id]);
      assert.deepEqual(recordIds(await search({ query: id })), [mention]);
      assert.deepEqual(recordIds(await search({ query: id, include_history: true })), [id, mention]);
      await archive(mention);
    });

    await t.test('a checkpoint is found by its ID and comes before the records that mention it', async () => {
      const id = uuid();
      await admin.query('alter table public.whimwren_context_checkpoints disable trigger enforce_checkpoint_currentness');
      await admin.query(`insert into public.whimwren_context_checkpoints(id,user_id,context_key,version,snapshot,summary,next_action)
        values($1,$2,'global',(select coalesce(max(version),0)+1 from public.whimwren_context_checkpoints where user_id=$2 and context_key='global'),'{}','Handover','next')`,
        [id, userId]);
      await admin.query('alter table public.whimwren_context_checkpoints enable trigger enforce_checkpoint_currentness');
      const mention = await create('global', 'Mentions a checkpoint', `resume from ${id}`);
      for (const query of [id, id.slice(0, 8)]) {
        const result = await search({ query, include_history: true });
        assert.deepEqual(result.results.map((r) => [r.kind, r.id]), [['checkpoint', id], ['record', mention]], query);
        assert.equal(result.results[0].matched_by, 'id');
        // The first page is the checkpoint, the next one goes on with the record.
        const first = await search({ query, include_history: true, limit: 1 });
        assert.deepEqual([first.results[0].id, first.page.next_cursor], [id, 1]);
        const second = await search({ query, include_history: true, limit: 1, cursor: 1 });
        assert.deepEqual(second.results.map((r) => r.id), [mention]);
      }
      assert.deepEqual((await search({ query: id })).results.map((r) => r.id), [mention], 'checkpoints are history');
      assert.deepEqual((await asProject({ query: id, include_history: true })).results, []);
      await archive(mention);
    });

    await t.test('a short number matches whole numbers only', async () => {
      const references = [
        await create('global', 'PR #584 merged', 'the pull request'),
        await create('global', 'Joined', 'pr584 is the pr'),
        await create('global', 'Link', 'pr https://example.test/pull/584'),
      ];
      // Whole numbers, but not references: found without the #, not with it.
      const others = [
        await create('global', 'Own line', 'pr list\n584\nend'),
        await create('global', 'In a field', 'pr', { ref: 'line\n584' }),
        await create('global', 'Another word', 'pr control outer584 exit'),
        await create('global', 'A count', 'pr 四文件584增0删'),
      ];
      const no = [
        await create('global', 'In a hash', 'pr a1b2584c9d0e'),
        await create('global', 'Longer number', 'PR #5841 and 15840'),
        await create('global', 'Decimals', 'pr 58.7143110, -795.584, 584.311'),
      ];
      const sorted = (ids) => [...ids].sort();
      for (const query of ['PR #584', '#584']) {
        assert.deepEqual(sorted(recordIds(await search({ query, limit: 50 }))), sorted(references), query);
      }
      for (const query of ['pr 584', '584']) {
        const found = recordIds(await search({ query, limit: 50 }));
        assert.deepEqual(sorted(found), sorted([...references, ...others]), query);
        for (const id of no) assert.ok(!found.includes(id), `${query} skips ${id}`);
      }
      const size = await create('global', 'Size', 'the page was 243KB');
      assert.deepEqual(recordIds(await search({ query: '243 KB' })), [size]);
      // Longer runs keep matching inside a run: a date in a timestamp, a short SHA in a full one.
      const stamp = await create('global', 'Stamp', '20261224130000_cron.sql 5293b378c0ffee0011');
      assert.deepEqual(recordIds(await search({ query: '20261224' })), [stamp]);
      assert.deepEqual(recordIds(await search({ query: '5293b378c' })), [stamp]);
      // Any word may touch the number, whatever its length.
      const phase = await create('global', 'Touching words', 'phase731 issue732 build733 734items');
      for (const query of ['phase 731', 'issue 732', 'build 733', '734 items', '731']) {
        assert.deepEqual(recordIds(await search({ query })), [phase], query);
      }
      // A joined number is not part of a longer one; a date is found inside a timestamp.
      const release = await create('global', 'Release', 'shipped v8.3 on 2031-05-06T10:00:00Z');
      const longer = await create('global', 'Longer', 'ratio 18.35 and v8.31');
      for (const query of ['8.3', 'v8.3']) assert.deepEqual(recordIds(await search({ query })), [release], query);
      for (const query of ['18.35', '18.35 ratio']) assert.deepEqual(recordIds(await search({ query })), [longer], query);
      assert.deepEqual(recordIds(await search({ query: 'ratio 35' })), []);
      assert.deepEqual(recordIds(await search({ query: '2031-05-06' })), [release]);
      // The day and the hour of a timestamp are whole numbers, though only a t is between them.
      const at = await create('global', 'Timestamp', 'nightly rollout finished 2032-07-19T05:00:00Z');
      const hex = await create('global', 'Hash with the same digits', 'rollout 19t05ab a19t052c');
      for (const query of ['2032-07-19', '07-19', '07-19t05:00', 'rollout 2032-07-19', '05:00', '05:00:00', '07-19 05:00', '2032-07-19 05:00']) {
        const { results } = await search({ query });
        // The other timestamp also holds 05 and 00, but not next to each other.
        assert.equal(results[0].id, at, query);
        if (!query.startsWith('05')) assert.equal(results.length, 1, query);
        assert.ok(!results.some((r) => r.id === hex), query);
        assert.ok(results[0].match_score >= 0.9999, `${query}: ${results[0].match_score}`);
      }
      for (const query of ['19', '05']) {
        const found = recordIds(await search({ query, limit: 50 }));
        assert.ok(found.includes(at) && !found.includes(hex), query);
      }
      // Regular-expression characters in the query are plain text.
      const odd = await create('global', 'Odd', 'cost (a+b)*[c]\\{d}|^$.? 77 end');
      assert.deepEqual(recordIds(await search({ query: '(a+b)*[c]\\{d}|^$.? 77' })), [odd]);
      assert.deepEqual(recordIds(await search({ query: '(a+b)*[c]\\{d}|^$.? 7' })), []);
    });

    await t.test('a summary carries no full text and says where the match is', async () => {
      const filler = 'lorem ipsum '.repeat(300);
      const id = await create('global', 'Long record', `Opening line. ${filler} SummaryNeedle sits here. ${filler}`, { tail: 'TAILFIELD' });
      const full = await search({ query: 'summaryneedle' });
      assert.equal(full.view, 'full');
      assert.ok(full.results[0].content.length > 7000, 'without view the full text stays');
      const result = await search({ query: 'summaryneedle', view: 'summary' });
      const [row] = result.results.filter((r) => r.kind === 'record');
      assert.equal(result.view, 'summary');
      assert.equal(row.id, id);
      assert.equal('content' in row || 'type_fields' in row, false);
      assert.match(row.excerpt, /^Opening line\./);
      assert.match(row.snippets[0], /SummaryNeedle sits here/);
      assert.ok(row.text_chars > 7000);
      assert.equal(row.authoritative, true);
      assert.equal(row.record_currentness, 'CURRENT');
      assert.ok(JSON.stringify(result).length < 4000, `${JSON.stringify(result).length} characters`);
      const field = (await search({ query: 'tailfield', view: 'summary' })).results.find((r) => r.id === id);
      assert.match(field.snippets[0], /TAILFIELD/);
      // The same rows in the same order in both views, for every kind.
      await admin.query(`insert into public.whimwren_context_events(user_id,context_key,event_type,payload)
        values($1,'global','note',$2)`, [userId, { marker: `summaryneedle ${filler}` }]);
      const both = await Promise.all(['summary', 'full'].map((view) => search({ query: 'summaryneedle', include_history: true, max_bytes: 262144, view })));
      assert.deepEqual(both[0].results.map((r) => [r.kind, r.id]), both[1].results.map((r) => [r.kind, r.id]));
      const event = both[0].results.find((r) => r.kind === 'event');
      assert.equal('payload' in event, false);
      assert.ok(Array.isArray(event.target_refs));
      await assert.rejects(() => search({ query: 'x', view: 'short' }), /invalid_search_view/);
      await assert.rejects(() => search({ query: 'x', view: 'short' }, hash()), /binding_not_authorized/);
    });

    await t.test('without a match the nearest records come back as low confidence', async () => {
      const query = '机器坏掉以后谁来接手排队的活';
      const near = await create('global', '节点故障接管', '机器坏掉时由备用节点接手');
      const project1 = await create(scope, '项目内的接手', '坏掉的任务的接手规则');
      const old = await create('global', '旧的接手规则', '机器坏掉以后接手');
      await admin.query(`update public.whimwren_memories set archived_at=now(),status='archived' where id=$1`, [old]);
      const result = await search({ query });
      assert.deepEqual(result.results, []);
      assert.equal(result.page.returned, 0);
      assert.equal(result.absence_claim, false);
      assert.equal(lowIds(result)[0], near);
      assert.ok(lowIds(result).includes(project1));
      assert.ok(!lowIds(result).includes(old), 'an archived record is not a candidate');
      assert.match(result.empty_result_hint, /low_confidence/);
      for (const row of result.low_confidence) {
        assert.equal(row.confidence, 'low');
        assert.ok(row.terms_matched < row.terms_total);
        assert.equal('content' in row || 'authoritative' in row, false);
      }
      // The scope rules of a match hold.
      assert.deepEqual(lowIds(await asProject({ query })), [project1]);
      const context = lowIds(await search({ query, scope: 'context' }));
      assert.ok(context.includes(near) && !context.includes(project1));
      assert.equal(lowIds(await search({ query, limit: 1 })).length, 1);
      // Only on a first page without a match.
      assert.deepEqual(lowIds(await search({ query, cursor: 1 })), []);
      const matched = await search({ query: '接手' });
      assert.ok(matched.results.length > 0);
      assert.deepEqual(lowIds(matched), []);
      for (const none of ['zzqqxx yyvvww', 'zzqqxx']) {
        const empty = await search({ query: none });
        assert.deepEqual([empty.results, lowIds(empty)], [[], []], none);
        assert.match(empty.empty_result_hint, /^No match/);
      }
    });

    await t.test('low confidence leaves out replaced records and keeps to the byte budget', async () => {
      const query = 'tamarind lychee rambutan';
      const replaced = await create('global', 'Replaced', 'tamarind old');
      const successor = await create('global', 'Successor', 'rambutan new');
      await admin.query('update public.whimwren_memories set supersedes_id=$1 where id=$2', [replaced, successor]);
      assert.deepEqual(lowIds(await search({ query })), [successor]);
      for (let i = 0; i < 6; i += 1) await create('global', `Wide ${i}`, `${'宽'.repeat(300)} rambutan ${'宽'.repeat(300)}`);
      const wide = await search({ query });
      const tight = await search({ query, max_bytes: 4096 });
      assert.equal(lowIds(wide).length, 7);
      assert.ok(lowIds(tight).length > 0 && lowIds(tight).length < 7, `${lowIds(tight).length} rows`);
      assert.deepEqual(lowIds(tight), lowIds(wide).slice(0, lowIds(tight).length));
      assert.ok(tight.low_confidence.reduce((n, row) => n + Buffer.byteLength(JSON.stringify(row)), 0) <= 4096);
    });

    await t.test('digits inside a hash count as missing terms in a mixed query', async () => {
      const query = '611 mangosteen 622 633 644';
      const real = await create('global', 'Whole numbers', 'mangosteen 611 622, a1b633c2');
      const hashed = await create('global', 'Mostly hashes', 'mangosteen 611 a1b622c2 a1b633c2 a1b644c2');
      const result = await search({ query });
      assert.deepEqual(recordIds(result), [real]);
      assert.equal(result.results[0].match_score, 0.6);
      // The number rule also counts the terms of a low-confidence row.
      const low = await search({ query: '622 mangosteen 655 666 677' });
      assert.deepEqual(low.results, []);
      assert.deepEqual(low.low_confidence.map((r) => [r.id, r.terms_matched]), [[real, 2]]);
      assert.ok(!lowIds(low).includes(hashed));
    });

    await t.test('a rare term outranks a common one among more candidates than are read again', async () => {
      const rare = await create('global', 'Rare', 'pomegranate');
      const short = await create('global', 'Shortest term only', 'fig');
      for (let i = 0; i < 305; i += 1) await create('global', `Common ${i}`, 'jackfruit');
      await admin.query(`update public.whimwren_memories set updated_at=now()-interval '9 days' where id=$1`, [rare]);
      const result = await search({ query: 'jackfruit pomegranate fig' });
      assert.deepEqual(result.results, []);
      assert.equal(lowIds(result)[0], rare);
      assert.equal(lowIds(result).length, 10);
      // Only the longest terms are looked for, so that a search without a match stays fast.
      assert.deepEqual(lowIds(await search({ query: 'fig cherimoya tangerine' })), []);
      assert.deepEqual(recordIds(await search({ query: 'fig' })), [short]);
    });

    // What one search takes from the records table: rows fetched through an index, and sequential scans.
    const readsOf = async (run) => {
      const counts = async () => (await gateway.query(`select coalesce(idx_tup_fetch,0)::int fetched, coalesce(seq_scan,0)::int scans
        from pg_stat_xact_all_tables where relid='public.whimwren_memories'::regclass`)).rows[0];
      // Without statistics the planner scans every record of the user to print the few it returns.
      await admin.query('analyze public.whimwren_memories');
      await gateway.query('begin');
      try {
        await gateway.query('discard plans');
        await gateway.query('set local enable_seqscan=off');
        const a = await counts();
        const result = await run();
        const b = await counts();
        return { result, fetched: b.fetched - a.fetched, scans: b.scans - a.scans };
      } finally {
        await gateway.query('rollback');
      }
    };
    const boundedReads = ({ fetched, scans }) => {
      t.diagnostic(`records table: fetched=${fetched} scans=${scans}`);
      assert.ok(fetched < 300, `${fetched} rows fetched by index for 901 near texts`);
      assert.ok(scans >= 1 && scans <= 3, `${scans} sequential scans`);
    };

    await t.test('a search without a match reads a bounded number of records (Task 2b8ee046)', async () => {
      const best = await create('global', 'Two terms', 'breadfruit sapodilla');
      for (let i = 0; i < 900; i += 1) await create('global', `Near ${i}`, 'breadfruit');
      const reads = await readsOf(() => search({ query: 'breadfruit sapodilla feijoa cupuacu ackee' }));
      assert.deepEqual(reads.result.results, []);
      assert.deepEqual(lowIds(reads.result).slice(0, 1), [best]);
      boundedReads(reads);
    });

    await t.test('near texts outside the scope of a Binding are not read one by one', async () => {
      // The 900 global near texts of the case above are all outside what this Binding may read.
      // A query of five terms needs two of them in a candidate.
      const own = await create(scope, 'Near in the Project', 'breadfruit sapodilla');
      const reads = await readsOf(() => asProject({ query: 'breadfruit sapodilla feijoa cupuacu ackee' }));
      assert.deepEqual(reads.result.results, []);
      assert.deepEqual(lowIds(reads.result), [own]);
      boundedReads(reads);
    });

    await t.test('records a Binding cannot read do not change its low-confidence order', async () => {
      const query = 'kumquat persimmon durian';
      const older = await create(scope, 'Older', 'kumquat');
      const newer = await create(scope, 'Newer', 'persimmon');
      const before = await asProject({ query });
      assert.deepEqual(lowIds(before), [newer, older]);
      for (let i = 0; i < 4; i += 1) await create('global', `Hidden ${i}`, 'persimmon');
      assert.deepEqual((await asProject({ query })).low_confidence, before.low_confidence);
      // A Binding that reads them all sees the rarer term first.
      assert.equal(lowIds(await search({ query }))[0], older);
    });

    await t.test('low confidence covers a merged Project, for a Binding that may read it', async () => {
      const query = 'guanabana jabuticaba salak';
      const mergedId = uuid();
      const mergedScope = `project:${mergedId}`;
      await admin.query(`insert into public.whimwren_projects(id,user_id,name,normalized_name,context_key,
        certainty_status,confirmed_at,lifecycle_status) values($1,$2,'Beta','beta',$3,'confirmed',now(),'active')`,
        [mergedId, userId, mergedScope]);
      const source = await create(mergedScope, 'In the source', 'jabuticaba');
      const own = await create(scope, 'In the target', 'guanabana');
      const outside = await create('global', 'Outside', 'guanabana');
      const allInProject = await session(allToken, scope);
      const inContext = async () => {
        const result = await search({ query, context_key: scope }, allToken, allInProject);
        assert.deepEqual(result.results, []);
        return lowIds(result).sort();
      };
      assert.deepEqual(await inContext(), [own]);
      await admin.query('update public.whimwren_projects set merged_into_project_id=$1 where id=$2', [project, mergedId]);
      assert.deepEqual(await inContext(), [own, source].sort());
      const narrow = await asProject({ query, context_key: scope });
      assert.deepEqual(lowIds(narrow), [own]);
      assert.ok(!JSON.stringify(narrow).includes(mergedId));
      assert.ok(lowIds(await search({ query })).includes(outside));
    });
  } finally {
    for (const client of clients.reverse()) await client.end().catch(() => {});
    await stopCluster(server);
    await removeTestDirectory(directory);
  }
});
