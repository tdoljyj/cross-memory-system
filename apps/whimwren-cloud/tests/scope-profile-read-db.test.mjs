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

// ScopeModel v0.1 §3, §4.2, §8 step 1 and the read rows of §9: the profile scope is readable through
// list, search, session start and renewal, only with its own read grant, and no other entry leaks it.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const uuid = () => crypto.randomUUID();
const hash = () => crypto.randomBytes(32).toString('hex');
const SECRET = 'zebrafish';

test('profile scope reads', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'whimwren-profile-read-'));
  const server = newCluster({
    databaseDir: directory, user: 'postgres', password: hash(),
    initdbFlags: [...EPHEMERAL_INITDB_FLAGS, '--locale=C', '--encoding=UTF8'],
    persistent: false, postgresFlags: [...EPHEMERAL_POSTGRES_FLAGS],
    onLog() {}, onError(message) { process.stderr.write(`${message}\n`); },
  });
  const clients = [];
  let patched = [];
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
      const sql = await fs.readFile(path.join(root, 'supabase/migrations', name), 'utf8');
      if (name.endsWith('_scope_read_profile_v1.sql')) {
        // Production keeps some function bodies with CRLF line breaks; the migration must still match them.
        patched = [...new Set([...sql.matchAll(/scope_read_patch\('([^']+)'/g)].map((match) => match[1]))];
        assert.ok(patched.includes('public.whimwren_record_list(text,jsonb)'));
        for (const signature of patched) {
          const body = (await admin.query('select pg_get_functiondef($1::regprocedure) v', [signature])).rows[0].v;
          await admin.query(body.replace(/\r?\n/g, '\r\n'));
        }
      }
      try { await admin.query(sql); }
      catch (error) { throw new Error(`Migration ${name}: ${error.message}`, { cause: error }); }
    }
    await allowRawTestBindings(admin);
    await allowTestIssuerCredentials(admin);

    const userId = uuid();
    const projectId = uuid();
    const project = `project:${projectId}`;
    await admin.query(`insert into auth.users(id,email,email_confirmed_at) values($1,'owner@example.invalid',now())`, [userId]);
    await admin.query(`insert into public.whimwren_projects(id,user_id,name,normalized_name,context_key,
      certainty_status,confirmed_at,lifecycle_status) values($1,$2,'Plugin','plugin',$3,'confirmed',now(),'active')`,
      [projectId, userId, project]);

    const issuer = hash();
    const resource = 'https://mcp.example.invalid/mcp';
    await admin.query('insert into whimwren_private.authorization_issuers_v12(token_hash,resource,name) values($1,$2,$3)',
      [issuer, resource, 'Fixture issuer']);
    // context_keys always holds '*': the itemized grant, not the key list, must decide.
    const connection = async (name, entries) => {
      const token = hash();
      const id = (await admin.query(`insert into public.whimwren_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys)
        values($1,'fixture',$2,$3,array['context:read','context:write','audit:read'],array['*']) returning id`, [userId, name, token])).rows[0].id;
      if (!entries) return { id, token };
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
      return { id, token };
    };
    const rw = ['read', 'write', 'audit'];
    const both = await connection('Both', { global: rw, profile: rw, [project]: rw });
    const daily = await connection('Daily only', { global: rw, [project]: rw });
    const profileOnly = await connection('Profile only', { profile: ['read'] });
    const legacy = await connection('Legacy without itemized grant', null);
    const outsiders = { daily, legacy };

    const gateway = server.getPgClient();
    clients.push(gateway);
    await gateway.connect();
    await setWorkerGatewayCaller(gateway);
    const rpc = async (who, name, input = {}) =>
      (await gateway.query(`select public.whimwren_${name}($1,$2) v`, [who.token, input])).rows[0].v;
    const refused = (promise, label) => assert.rejects(promise, (error) => error.code === '42501'
      || /not_authorized|not_granted|denied/u.test(error.message), label);
    const create = async (scope, type, title, content, typeFields, lifecycle = 'active') => {
      const result = await rpc(both, 'record_mutate', { operation: 'create', record_type: type,
        record_schema_version: 1, lifecycle_status: lifecycle, scope, idempotency_key: uuid(),
        authority: 'user_explicit', user_confirmed: true, confidence_reason: 'fixture', source_refs: [],
        source_unavailable_reason: 'fixture', mutation: { title, content, type_fields: typeFields } });
      assert.equal(result.status, 'committed', JSON.stringify(result));
      return result.target_refs[0].id;
    };
    // Step 3 adds the owner-facing move; the stored result of a move is what these reads depend on.
    const moveToProfile = (id) => admin.query(`update public.whimwren_memories
      set scope='profile',canonical_scope='profile',project_id=null,version=version+1,updated_at=clock_timestamp() where id=$1`, [id]);
    const start = (who, context = 'global', extra = {}) => rpc(who, 'mcp_restore', { context_key: context, response_view: 'structured', ...extra });
    const ids = (rows) => rows.map((row) => row.id);
    const text = (value) => JSON.stringify(value);
    const grants = async () => (await admin.query(`select binding_id,resource_kind,resource_id,environment,actions
      from whimwren_private.authorization_entries_v12 order by 1,2,3`)).rows;
    const grantsBefore = await grants();

    // Sessions with a checkpoint that predates every record below.
    const fact = await create('profile', 'profile_fact', `Prefers ${SECRET} tea`, `The owner drinks ${SECRET} tea.`, { fact_kind: 'preference', constraint: false });
    const residentFact = await create('profile', 'profile_fact', `Always answer about ${SECRET} politely`, `${SECRET} standing rule.`, { fact_kind: 'preference', constraint: true });
    const dailyRule = await create('global', 'decision', 'Daily standing rule', 'Daily rule.', { rationale: 'r', constraint: true });
    const dailyNote = await create('global', 'note', 'Daily note', 'Ordinary daily note.', { note_kind: 'fact' });
    const projectNote = await create(project, 'note', 'Project note', 'Ordinary project note.', { note_kind: 'fact' });
    const movedNote = await create('global', 'note', `Moved ${SECRET} note`, `Moved ${SECRET} body.`, { note_kind: 'fact' });
    const movedRule = await create('global', 'decision', `Moved ${SECRET} rule`, `Moved ${SECRET} rule body.`, { rationale: `${SECRET} reason`, constraint: true });
    const retired = await create('profile', 'profile_fact', `Retired ${SECRET} fact`, `Old ${SECRET} fact.`, { fact_kind: 'preference', constraint: true });
    await admin.query(`update public.whimwren_memories set lifecycle_status='archived',archived_at=now() where id=$1`, [retired]);
    await moveToProfile(movedNote);
    await moveToProfile(movedRule);

    await t.test('list: profile needs its own grant and shows every type', async () => {
      for (const who of [both, profileOnly]) {
        const rows = [];
        for (const type of ['note', 'state', 'task', 'decision', 'profile_fact']) {
          const listed = await rpc(who, 'record_list', { level: 'profile', record_type: type, limit: 50 });
          assert.equal(listed.level, 'profile');
          rows.push(...listed.records);
        }
        assert.deepEqual(new Set(ids(rows)), new Set([fact, residentFact, movedNote, movedRule]));
      }
      const facts = (await rpc(both, 'record_list', { level: 'profile', record_type: 'profile_fact' })).records;
      assert.deepEqual(new Set(ids(facts)), new Set([fact, residentFact]), 'only current facts without a lifecycle filter');
      for (const [name, who] of Object.entries(outsiders)) await refused(rpc(who, 'record_list', { level: 'profile' }), name);
    });

    await t.test('list: global excludes profile for everyone', async () => {
      for (const who of [both, daily, legacy]) {
        const listed = await rpc(who, 'record_list', { level: 'global', record_type: 'note', limit: 50 });
        assert.ok(ids(listed.records).includes(dailyNote));
        for (const type of ['decision', 'profile_fact']) {
          assert.ok(!text(await rpc(who, 'record_list', { level: 'global', record_type: type, limit: 50 })).includes(SECRET), type);
        }
        assert.ok(!text(listed).includes(SECRET), text(listed));
        const byId = await rpc(who, 'record_list', { level: 'global', record_type: 'note', include_history: true }).catch(() => ({}));
        assert.ok(!text(byId).includes(SECRET));
      }
      await refused(rpc(profileOnly, 'record_list', { level: 'global' }), 'daily list');
      await refused(rpc(profileOnly, 'record_list', { level: 'project', project_id: projectId }), 'project list');
    });

    await t.test('session start and renewal carry profile standing rules', async () => {
      for (const context of ['global', project]) {
        const session = await start(both, context);
        for (const id of [dailyRule, residentFact, movedRule]) assert.ok(ids(session.active_constraints).includes(id), `${context} ${id}`);
        assert.ok(!ids(session.active_constraints).includes(retired));
        assert.ok(!(session.unread_scopes ?? []).includes('profile'));
      }
      for (const [name, who] of Object.entries(outsiders)) for (const context of ['global', project]) {
        for (const view of ['structured', 'work_log']) {
          const session = await start(who, context, { response_view: view });
          assert.deepEqual(session.unread_scopes, ['profile'], `${name} ${context} ${view}`);
          assert.ok(ids(session.active_constraints).includes(dailyRule));
          assert.ok(!text(session).includes(SECRET), `${name} ${context} ${view}: ${text(session)}`);
        }
      }
    });

    await t.test('a profile session works with the profile grant alone', async () => {
      const session = await start(profileOnly, 'profile');
      assert.equal(session.context_key, 'profile');
      assert.deepEqual(new Set(ids(session.active_constraints)), new Set([residentFact, movedRule]));
      assert.ok(!text(session).includes('Daily'));
      assert.notEqual(session.currentness?.authority_unknown, true, text(session.currentness));
      const found = await rpc(profileOnly, 'mcp_search_context', { context_key: 'profile', session_token: session.session_token, query: SECRET, scope: 'all' });
      for (const id of [fact, movedNote]) assert.ok(text(found).includes(id), text(found));
      const all = await rpc(profileOnly, 'mcp_search_context', { context_key: 'profile', session_token: session.session_token, query: 'ordinary', scope: 'all' });
      assert.ok(!text(all).includes(dailyNote) && !text(all).includes(projectNote));
      for (const [name, who] of Object.entries(outsiders)) await refused(start(who, 'profile'), name);
      await refused(start(profileOnly, 'global'), 'daily session');
      await refused(start(profileOnly, project), 'project session');
    });

    await t.test('search all covers profile only with its grant and labels the scope', async () => {
      const open = await start(both);
      const found = await rpc(both, 'mcp_search_context', { context_key: 'global', session_token: open.session_token, query: SECRET, scope: 'all' });
      const hits = found.results.filter((row) => [fact, movedNote].includes(row.id));
      assert.equal(hits.length, 2, text(found));
      assert.ok(hits.every((row) => row.scope === 'profile'), text(hits));
      assert.ok(!(found.unread_scopes ?? []).includes('profile'));
      for (const [name, who] of Object.entries(outsiders)) {
        const session = await start(who);
        for (const query of [SECRET, 'ordinary']) {
          const result = await rpc(who, 'mcp_search_context', { context_key: 'global', session_token: session.session_token, query, scope: 'all' });
          assert.deepEqual(result.unread_scopes, ['profile'], name);
          const { query: _echo, ...rest } = result;
          for (const id of [fact, residentFact, movedNote, movedRule]) assert.ok(!text(rest).includes(id), `${name} ${id}`);
          if (query === 'ordinary') assert.ok(text(rest).includes(dailyNote), name);
        }
      }
    });

    await t.test('logs, receipts, packs and exports judge records by their present scope', async () => {
      // An old daily event that quotes a record which is profile now.
      await admin.query(`insert into public.whimwren_context_events(user_id,binding_id,context_key,event_type,payload,record_id,idempotency_key)
        values($1,$2,'global','note',$3,$4,$5)`, [userId, both.id, { quoted: `${SECRET} original text` }, movedNote, uuid()]);
      const owner = await start(both);
      assert.ok(text(await rpc(both, 'mcp_read_log', { context_key: 'global', session_token: owner.session_token })).includes(`${SECRET} original`));
      for (const [name, who] of Object.entries(outsiders)) {
        const session = await start(who);
        const input = { context_key: 'global', session_token: session.session_token };
        const reads = {
          read_log: rpc(who, 'mcp_read_log', input),
          list_log: rpc(who, 'record_list', { level: 'global', record_type: 'log', limit: 100 }),
          audit: rpc(who, 'mcp_audit_receipts', { ...input, limit: 100 }),
          export: rpc(who, 'canonical_export_v2', { idempotency_key: uuid() }),
          start_log: start(who, 'global', { response_view: 'work_log' }),
          search: rpc(who, 'mcp_search_context', { ...input, query: SECRET, scope: 'all' }).then((found) => found.results),
        };
        for (const [entry, promise] of Object.entries(reads)) {
          const value = await promise;
          assert.ok(!text(value).includes(SECRET), `${name} ${entry}`);
        }
      }
      assert.ok(text(await rpc(both, 'canonical_export_v2', { idempotency_key: uuid() })).includes(SECRET), 'granted export keeps profile');
      for (const [name, who] of Object.entries(outsiders)) {
        const session = await start(who);
        const imported = await rpc(who, 'mcp_import_log', { context_key: 'global', session_token: session.session_token,
          base_version: session.version, markdown: '# 日志\n\nImported.', source: 'fixture', idempotency_key: uuid() });
        assert.equal(imported.status, 'imported', text(imported));
        assert.ok(!text(imported).includes(SECRET), `${name} import_log`);
      }
    });

    await t.test('checkpoints stay daily or project only', async () => {
      const session = await start(both, 'profile');
      await assert.rejects(rpc(both, 'mcp_commit_checkpoint', { context_key: 'profile', session_token: session.session_token,
        idempotency_key: uuid(), base_version: session.version, summary: 'x', next_action: 'x', snapshot: {} }), /profile/u);
    });

    await t.test('newer-than-checkpoint follows content or status, never a move', async () => {
      const changed = async (id) => (await admin.query('select content_changed_at v from public.whimwren_memories where id=$1', [id])).rows[0].v.getTime();
      const calm = await create('global', 'decision', 'Calm decision', 'Calm.', { rationale: 'r' });
      const before = await changed(calm);
      await moveToProfile(calm);
      assert.equal(await changed(calm), before, 'a move is not a content change');
      await admin.query(`update public.whimwren_memories set content='Calm, edited.',version=version+1 where id=$1`, [calm]);
      const edited = await changed(calm);
      assert.ok(edited > before, 'an edit is');
      await admin.query(`update public.whimwren_memories set lifecycle_status='archived',archived_at=now(),version=version+1 where id=$1`, [calm]);
      assert.ok(await changed(calm) > edited, 'a status change is');
      const session = await start(both);
      assert.ok(ids(session.authority_conflicts).includes(residentFact), 'standing facts count');
      assert.ok(!ids(session.authority_conflicts).includes(fact), 'ordinary facts do not');
    });

    const commit = (who, session, context = 'global') => rpc(who, 'mcp_commit_checkpoint', { context_key: context,
      session_token: session.session_token, base_version: session.version, snapshot: { stage: 'profile' },
      summary: 'Profile fixture checkpoint.', next_action: 'Continue.', idempotency_key: uuid(),
      coverage: { mode: 'explicit', contexts: [context], tracks: ['profile'], event_ids: [] } });

    await t.test('renewal carries profile standing rules only with the grant', async () => {
      for (const context of ['global', project]) {
        const { session_renewal: renewal } = await commit(both, await start(both, context), context);
        assert.ok(text(renewal.active_constraint_refs).includes(residentFact), text(renewal));
        assert.ok(!(renewal.unread_scopes ?? []).includes('profile'));
        for (const [name, who] of Object.entries(outsiders)) {
          const result = await commit(who, await start(who, context), context);
          assert.deepEqual(result.session_renewal.unread_scopes, ['profile'], `${name} ${context}`);
          for (const id of [residentFact, movedRule, SECRET]) assert.ok(!text(result).includes(id), `${name} ${context} ${id}`);
        }
      }
    });

    await t.test('checkpoint snapshots withhold the parts that name a profile record', async () => {
      const session = await start(both);
      const snapshot = { stage: 'checkpointstage', items: [{ id: movedNote, title: SECRET }, { id: dailyNote, title: 'Daily note' }],
        lines: [`${movedRule.toUpperCase()} ${SECRET}`, 'kept line'], byId: { [fact]: SECRET } };
      const saved = await rpc(both, 'mcp_commit_checkpoint', { context_key: 'global', session_token: session.session_token,
        base_version: session.version, snapshot, summary: 'Snapshot fixture.', next_action: 'Continue.', idempotency_key: uuid(),
        coverage: { mode: 'explicit', contexts: ['global'], tracks: ['profile'], event_ids: [] } });
      assert.equal(saved.status, 'committed', text(saved));
      // The outer layers blank an unreconciled checkpoint, so read the layer that returns the stored one.
      const stored = async (who) => (await admin.query('select public.whimwren_mcp_restore_before_project_access_v13($1,$2) v',
        [who.token, { context_key: 'global', response_view: 'structured' }])).rows[0].v.snapshot;
      assert.deepEqual(await stored(both), snapshot);
      for (const [name, who] of Object.entries(outsiders)) {
        const opened = await start(who);
        const found = await rpc(who, 'mcp_search_context', { context_key: 'global', session_token: opened.session_token, query: 'checkpointstage', scope: 'all', include_history: true });
        const hit = found.results.find((row) => row.kind === 'checkpoint');
        assert.ok(hit, text(found));
        for (const seen of [await stored(who), hit.snapshot]) {
          assert.ok(!text(seen).includes(SECRET), `${name}: ${text(seen)}`);
          assert.equal(seen.stage, 'checkpointstage');
          assert.deepEqual(seen.items[1], snapshot.items[1]);
          assert.equal(seen.lines[1], 'kept line');
        }
      }
    });

    await t.test('a record only moved after the checkpoint is not a conflict', async () => {
      const make = (title) => create('global', 'decision', title, title, { rationale: 'r', constraint: true });
      const [onlyMoved, movedAndEdited] = [await make('Only moved'), await make('Moved and edited')];
      await commit(both, await start(both));
      await moveToProfile(onlyMoved);
      await moveToProfile(movedAndEdited);
      await admin.query(`update public.whimwren_memories set content='Edited after.',version=version+1 where id=$1`, [movedAndEdited]);
      const conflicts = ids((await start(both)).authority_conflicts);
      assert.ok(!conflicts.includes(onlyMoved), text(conflicts));
      assert.ok(conflicts.includes(movedAndEdited), text(conflicts));
    });

    await t.test('candidates promoted into a record that is now profile are withheld', async () => {
      await admin.query('begin');
      await admin.query('set local session_replication_role=replica');
      // A connection only lists what it submitted itself.
      for (const { id } of [both, daily, legacy]) {
        await admin.query(`insert into whimwren_private.information_candidates(user_id,submission_id,scope,candidate_local_id,payload,
          source_kind,evidence_ids,input_digest,status,promoted_record_id,promoted_version,created_receipt_id,last_receipt_id,binding_id)
          values($1,$2,'global','item',$3,'agent_binding',array[$2::uuid],$4,'promoted',$5,1,$2,$2,$6)`,
          [userId, uuid(), { claim: SECRET }, hash(), movedNote, id]);
        await admin.query(`insert into whimwren_private.knowledge_candidates(user_id,scope,rule_id,assertion,sources,source_kind,
          input_digest,idempotency_key,status,promoted_record_id,promoted_version,created_receipt_id,last_receipt_id,binding_id)
          values($1,'global','knowledge.dedup.v1',$2,'[{"id":"x","version":1}]','agent_binding',$3,$4,'promoted',$5,1,$6,$6,$7)`,
          [userId, SECRET, hash(), uuid(), movedNote, uuid(), id]);
      }
      await admin.query('commit');
      for (const tier of ['information', 'knowledge']) {
        const input = { scope: 'global', tier, status: 'promoted' };
        assert.ok(text(await rpc(both, 'intake_list', input)).includes(SECRET), tier);
        for (const [name, who] of Object.entries(outsiders)) {
          const listed = await rpc(who, 'intake_list', input);
          assert.equal(listed.candidates.length, 1, `${name} ${tier}`);
          assert.ok(!text(listed).includes(SECRET), `${name} ${tier}: ${text(listed)}`);
        }
      }
    });

    await t.test('a context pack takes profile records only with the grant', async () => {
      // Policy acceptance has its own suite; here only the scope choice of the compiler matters.
      await admin.query('begin');
      try {
        await admin.query('set local session_replication_role=replica');
        const policy = { schema: 'whimwren.context-policy.v1', task_class: 'tc.profile', allowed_scopes: ['global', 'profile'],
          allowed_record_types: ['note', 'profile_fact'], allowed_tiers: ['authority_information'], allow_agent_authored: true,
          require_evidence: false, fields: { required: ['title'], optional: ['content'] }, max_items: 50, token_budget: 32768,
          freshness: { mode: 'current' } };
        const policyId = (await admin.query(`insert into whimwren_private.context_policies(user_id,task_class,policy_version,schema_version,
          policy,policy_digest,decision_record_id,decision_version,decision_receipt_id,acceptance_receipt_id,token_id)
          values($1,'tc.profile',1,'whimwren.context-policy.v1',$2,$3,$4,1,$4,$4,$4) returning id`, [userId, policy, hash(), uuid()])).rows[0].id;
        await admin.query(`create or replace function whimwren_private.context_policy_usable_v1(p_user_id uuid,p_policy_id uuid)
          returns text language sql stable security definer set search_path to '' as 'select null::text'`);
        const pack = async (who) => text((await admin.query(`select whimwren_private.context_pack_compile_v1($1,$2,$3,$4,null) v`,
          [userId, who.id, policyId, { scope: 'global', task_class: 'tc.profile' }])).rows[0].v);
        assert.ok((await pack(both)).includes(fact));
        for (const [name, who] of Object.entries(outsiders)) {
          const value = await pack(who);
          assert.ok(value.includes(dailyNote), `${name}: ${value}`);
          assert.ok(!value.includes(fact) && !value.includes(SECRET), name);
        }
      } finally { await admin.query('rollback'); }
    });

    await t.test('the standing rule lookup is served by its partial index', async () => {
      await admin.query('begin');
      try {
        await admin.query('set local enable_seqscan=off');
        const plan = text((await admin.query(`explain (format json) select m.id from public.whimwren_memories m
          where m.user_id='${userId}' and m.record_schema_version is not null and (m.record_type='decision'
            or (m.canonical_scope='profile' and m.record_type='profile_fact' and coalesce(m.type_fields->>'constraint','false')='true'))
            and m.lifecycle_status='active' and m.canonical_scope='global' order by m.updated_at desc`)).rows);
        assert.ok(plan.includes('whimwren_memories_active_standing_scope_idx'), plan);
      } finally { await admin.query('rollback'); }
    });

    await t.test('patched functions no longer carry CRLF line breaks', async () => {
      const left = (await admin.query(`select s from unnest($1::text[]) s
        where strpos(pg_get_functiondef(s::regprocedure),chr(13))>0`, [patched])).rows;
      assert.deepEqual(left, []);
    });

    await t.test('no grant changed', async () => assert.deepEqual(await grants(), grantsBefore));
  } finally {
    await Promise.allSettled(clients.map((client) => client.end()));
    await stopCluster(server);
    await removeTestDirectory(directory);
  }
});
