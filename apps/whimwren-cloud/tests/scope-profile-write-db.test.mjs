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

// ScopeModel v0.1 §2, §2.1, §2.3, §4.2 and the write rows of §9.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const uuid = () => crypto.randomUUID();
const hash = () => crypto.randomBytes(32).toString('hex');
const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');

test('profile scope writes', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'whimwren-profile-write-'));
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
      if (name.endsWith('_scope_write_profile_v1.sql')) {
        // Production keeps some function bodies with CRLF line breaks; the migration must still match them.
        patched = [...new Set([...sql.matchAll(/scope_write_patch\('([^']+)'/g)].map((match) => match[1]))];
        assert.ok(patched.includes('public.whimwren_record_mutate(text,jsonb)'));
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
    const rw = ['read', 'write', 'close', 'audit'];
    const both = await connection('Both', { global: rw, profile: rw, [project]: rw });
    const daily = await connection('Daily only', { global: rw, [project]: rw });
    const legacy = await connection('Legacy without itemized grant', null);

    const gateway = server.getPgClient();
    clients.push(gateway);
    await gateway.connect();
    await setWorkerGatewayCaller(gateway);
    const rpc = async (who, name, input = {}) =>
      (await gateway.query(`select public.whimwren_${name}($1,$2) v`, [who.token, input])).rows[0].v;
    const refused = (promise, label) => assert.rejects(promise, (error) => error.code === '42501'
      || /not_authorized|not_granted|denied/u.test(error.message), label);
    const mutate = (who, scope, type, typeFields, extra = {}) => rpc(who, 'record_mutate', { operation: 'create',
      record_type: type, record_schema_version: 1, lifecycle_status: 'active', scope, idempotency_key: uuid(),
      authority: 'user_explicit', user_confirmed: true, confidence_reason: 'fixture', source_refs: [],
      source_unavailable_reason: 'fixture', mutation: { title: `${type} title`, content: `${type} text`, type_fields: typeFields }, ...extra });
    const create = async (...args) => {
      const result = await mutate(...args);
      assert.equal(result.status, 'committed', JSON.stringify(result));
      return result.target_refs[0].id;
    };
    const row = async (id) => (await admin.query(`select scope,canonical_scope,project_id,record_type,lifecycle_status,
      version::int,content,type_fields from public.whimwren_memories where id=$1`, [id])).rows[0];
    const recordCount = async (scope = null) => (await admin.query(`select count(*)::int n from public.whimwren_memories
      where user_id=$1 and ($2::text is null or canonical_scope=$2)`, [userId, scope])).rows[0].n;
    const change = async (who, id, operation, scope, extra = {}) => {
      const current = await row(id);
      return rpc(who, 'record_mutate', { operation, id, base_version: current.version, record_type: current.record_type,
        record_schema_version: 1, lifecycle_status: operation === 'close' ? 'completed' : 'active', scope, idempotency_key: uuid(),
        authority: 'user_explicit', user_confirmed: true, confidence_reason: 'fixture', ...extra });
    };
    const move = (who, id, scope) => change(who, id, 'reclassify_scope', scope, { reclassification_reason: 'fixture' });

    await t.test('MTPE answers a connection without an itemized grant while profile is empty', async () => {
      assert.notEqual((await rpc(legacy, 'mcp_mtpe_snapshot')).status, 'denied');
      assert.notEqual((await rpc(legacy, 'mcp_mtpe_validate')).status, 'denied');
    });

    await t.test('creation refuses a wrong scope and type pair and says how to retry', async () => {
      const before = await recordCount();
      const note = await mutate(both, 'profile', 'note', { note_kind: 'log' });
      assert.match(note.error_code ?? '', /^profile_accepts_only_profile_fact: retry with record_type=profile_fact, or with scope=global/);
      for (const scope of ['global', project]) {
        const fact = await mutate(both, scope, 'profile_fact', { fact_kind: 'preference' });
        assert.match(fact.error_code ?? '', /^profile_fact_requires_profile_scope: retry with scope=profile/);
      }
      assert.equal(await recordCount(), before, 'nothing is saved somewhere else');
      const fact = await row(await create(both, 'profile', 'profile_fact', { fact_kind: 'preference' }));
      assert.deepEqual([fact.scope, fact.canonical_scope, fact.project_id], ['global', 'profile', null]);
      await create(both, 'global', 'note', { note_kind: 'log' });
      await refused(mutate(daily, 'profile', 'profile_fact', { fact_kind: 'preference' }), 'no profile write grant');
    });

    await t.test('a record moved into profile keeps its type and stays editable; its decision can be superseded', async () => {
      const note = await create(both, 'global', 'note', { note_kind: 'log' });
      const decision = await create(both, 'global', 'decision', { rationale: 'fixture' });
      for (const id of [note, decision]) assert.equal((await move(both, id, 'profile')).status, 'committed');
      const updated = await change(both, note, 'update', 'profile', { mutation: { content: 'edited' } });
      assert.equal(updated.status, 'committed', JSON.stringify(updated));
      assert.deepEqual([(await row(note)).record_type, (await row(note)).content], ['note', 'edited']);
      const closed = await change(both, note, 'close', 'profile', { mutation: { closure_summary: 'done' } });
      assert.equal(closed.status, 'committed', JSON.stringify(closed));

      const superseded = await rpc(both, 'decision_supersede', { idempotency_key: uuid(),
        source_decisions: [{ id: decision, base_version: (await row(decision)).version }], supersede_reason: 'fixture',
        replacement: { record_schema_version: 1, title: 'New decision', content: 'New decision text',
          type_fields: { rationale: 'fixture' }, relations: { supersedes: [decision] }, source_refs: [], source_unavailable_reason: 'fixture',
          authority: 'inferred', confidence_reason: 'fixture', scope: 'profile' } });
      assert.equal(superseded.status, 'committed', JSON.stringify(superseded));
      const replacement = (await admin.query(`select scope,canonical_scope,project_id from public.whimwren_memories
        where user_id=$1 and title='New decision'`, [userId])).rows;
      assert.deepEqual(replacement, [{ scope: 'global', canonical_scope: 'profile', project_id: null }]);
    });

    await t.test('a move needs write on the source scope for old and new connections', async () => {
      const itemized = await connection('Target only', { global: rw });
      const old = await connection('Old, target only', null);
      await admin.query(`update public.whimwren_agent_bindings set context_keys=array['global'] where id=$1`, [old.id]);
      const after = {};
      for (const [name, who] of Object.entries({ itemized, old, both })) {
        const id = await create(both, project, 'note', { note_kind: 'log' });
        const code = await move(who, id, 'global').then((result) => result.status, (error) => error.code);
        after[name] = [code, (await row(id)).canonical_scope];
      }
      assert.deepEqual(after, { itemized: ['42501', project], old: ['42501', project], both: ['committed', 'global'] });
    });

    await t.test('MTPE refuses a connection that may not read profile once profile has records', async () => {
      // Snapshot reads the projected work items, validation reads every record: a moved task is in both.
      const task = await create(both, 'global', 'task', { execution_bucket: 'next' });
      assert.equal((await move(both, task, 'profile')).status, 'committed');
      for (const name of ['mcp_mtpe_snapshot', 'mcp_mtpe_validate']) {
        for (const who of [legacy, daily]) {
          const result = await rpc(who, name);
          assert.equal(result.status, 'denied', name);
          assert.deepEqual(result.error.missing_context_keys, ['profile']);
        }
        assert.notEqual((await rpc(both, name)).status, 'denied', name);
      }
    });

    const human = server.getPgClient();
    clients.push(human);
    await human.connect();
    await human.query('set role authenticated');
    const claims = { sub: userId, role: 'authenticated', session_id: 'sess-main', aal: 'aal1',
      amr: [{ method: 'password', timestamp: Number((await admin.query('select extract(epoch from now())::bigint n')).rows[0].n) }] };
    await human.query(`select set_config('request.jwt.claim.sub',$1,false),set_config('request.jwt.claims',$2,false)`,
      [userId, JSON.stringify(claims)]);
    const native = async (name, input) => (await human.query(`select public.${name}($1,$2) v`, [input, sha256(JSON.stringify(input))])).rows[0].v;
    const issue = async (id) => (await human.query('select public.whimwren_candidate_confirmation_issue_v1($1) v',
      [{ tier: 'information', candidate_id: id, base_version: 1, authority: 'user_explicit' }])).rows[0].v;
    let counter = 0;
    const candidate = async (kind, scope, who = null) => {
      const segmentId = `seg_write_${counter += 1}`;
      const text = `The owner said ${kind} ${counter}.`;
      const input = { idempotency_key: uuid(), scope,
        segment: { schema_version: 'segment_input.v1', segment_id: segmentId, reference_time: '2026-09-23T10:00:00+08:00',
          timezone: 'Asia/Shanghai', messages: [{ message_id: 'msg_a', evidence_id: 'ev_a', author_role: 'user',
            created_at: '2026-09-23T09:58:00+08:00', context_only: false, content: text }] },
        candidates: { schema_version: 'candidate_information.v1', segment_id: segmentId, items: [{
          candidate_local_id: 'item_a', item_type: kind, claim: text, summary: `${kind} ${counter}`, action_level: 'reference',
          priority: null, entity_mentions: [], topics: [], temporal_mentions: [],
          source_anchors: [{ message_id: 'msg_a', exact_quote: text }], confidence: 0.9, uncertainties: [], sensitivity_hint: 'none' }] } };
      const result = who ? await rpc(who, 'intake_submit', input) : await native('whimwren_user_intake_submit', input);
      assert.equal(result.status, 'committed', JSON.stringify(result));
      return result.supplemental.candidates[0].id;
    };
    const status = async (id) => (await admin.query('select status from whimwren_private.information_candidates where id=$1', [id])).rows[0].status;
    const promote = async (id) => {
      const issued = await issue(id);
      assert.equal(issued.status, 'issued', JSON.stringify(issued));
      const result = await native('whimwren_candidate_promote_v1', { idempotency_key: uuid(), tier: 'information', candidate_id: id,
        base_version: issued.candidate_version, confirmation_token: issued.confirmation_token, view_digest: issued.view_digest });
      assert.equal(result.supplemental?.outcome, 'promoted', JSON.stringify(result));
      return row((await admin.query('select promoted_record_id id from whimwren_private.information_candidates where id=$1', [id])).rows[0].id);
    };
    const notIssued = async (id, pattern) => {
      const outcome = await issue(id).then((value) => JSON.stringify(value), (error) => error.message);
      assert.match(outcome, pattern);
    };

    await t.test('promotion sends a preference to profile, a project preference to a note, and refuses the rest', async () => {
      for (const [scope, who] of [['global', null], ['profile', null], ['global', both]]) {
        const record = await promote(await candidate('preference', scope, who));
        assert.deepEqual([record.canonical_scope, record.record_type, record.type_fields.fact_kind, record.type_fields.constraint],
          ['profile', 'profile_fact', 'preference', undefined]);
      }
      const inProject = await promote(await candidate('preference', project));
      assert.deepEqual([inProject.canonical_scope, inProject.record_type, inProject.type_fields.note_kind], [project, 'note', 'preference']);
      const fact = await promote(await candidate('fact', 'global'));
      assert.deepEqual([fact.canonical_scope, fact.record_type], ['global', 'note']);

      const before = await recordCount();
      const other = await candidate('fact', 'profile');
      const pending = await status(other);
      await notIssued(other, /profile_accepts_only_preferences: submit this item again with scope=global/);
      const ungranted = await candidate('preference', 'global', daily);
      await notIssued(ungranted, /profile_write_not_granted/);
      assert.deepEqual([await status(other), await status(ungranted)], [pending, pending], 'the candidates stay');
      assert.equal(await recordCount(), before, 'nothing is saved somewhere else');
    });

    await t.test('a CI notice goes to the configured project, or reports the missing setting', async () => {
      const alert = async (reason) => (await admin.query(`select whimwren_private.ci_failover_alert_v1($1,'fixture',$2,'{}') id`,
        [userId, reason])).rows[0].id;
      const notice = async (receipt) => (await admin.query(`select whimwren_private.ci_failover_note_v1($1,$2,'fixture','Notice','Text') v`,
        [userId, receipt])).rows[0].v;
      const noticeError = async (receipt) => (await admin.query(`select metadata->>'notice_error_code' v
        from public.whimwren_audit_receipts where id=$1`, [receipt])).rows[0].v;
      const [missing, configured] = [await alert('missing'), await alert('configured')];
      const before = await recordCount();
      assert.deepEqual(await notice(missing), { status: 'failed', error_code: 'ci_notice_project_missing' });
      assert.equal(await noticeError(missing), 'ci_notice_project_missing', 'the receipt keeps the code');
      assert.equal(await recordCount(), before);
      const daily0 = await recordCount('global');
      const noticeProject = '0597aa60-9b98-4da6-a4ab-63d7705b632f'; // the one ci_notice_scope_v1 names
      await admin.query(`insert into public.whimwren_projects(id,user_id,name,normalized_name,context_key,
      certainty_status,confirmed_at,lifecycle_status) values($1,$2,'CI notices','ci notices',$3,'confirmed',now(),'active')`,
      [noticeProject, userId, `project:${noticeProject}`]);
      const written = await notice(configured);
      assert.equal(written.status, 'committed', JSON.stringify(written));
      assert.equal((await row(written.note_id)).canonical_scope, `project:${noticeProject}`);
      assert.equal(await noticeError(configured), null);
      assert.equal(await recordCount('global'), daily0, 'nothing new in the daily scope');
    });
  } finally {
    await Promise.allSettled(clients.map((client) => client.end()));
    await stopCluster(server);
    await removeTestDirectory(directory);
  }
});
