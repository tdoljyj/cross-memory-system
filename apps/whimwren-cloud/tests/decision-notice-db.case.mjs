// New Owner decisions reach the work they concern (migration 20261230110000,
// Task eb115050, plan v0.4 §6). Imported by work-claims-key-ack-shorten-db.test.mjs,
// so it runs with npm run test:work:claims.
import { stopCluster, EPHEMERAL_POSTGRES_FLAGS, EPHEMERAL_INITDB_FLAGS, startCluster, removeTestDirectory } from './cluster-cleanup.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { newCluster } from './pg-cluster-fixture.mjs';
import { allowRawTestBindings } from './raw-binding-grants-fixture.mjs';
import { CI_SIGNATURES, setWorkerGatewayCaller, workerGatewayRpc } from './worker-gateway-caller-fixture.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const uuid = () => crypto.randomUUID();
const hash = () => crypto.randomBytes(32).toString('hex');

test('new decisions reach the work they concern',
  { timeout: 300000 }, async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'whimwren-decision-notice-'));
  const server = newCluster({
    databaseDir: directory, user: 'postgres', password: hash(),
    persistent: false, initdbFlags: [...EPHEMERAL_INITDB_FLAGS], postgresFlags: [...EPHEMERAL_POSTGRES_FLAGS],
    onLog() {}, onError(message) { process.stderr.write(`${message}\n`); },
  });
  const clients = [];
  try {
    await startCluster(server);
    const admin = server.getPgClient(); clients.push(admin); await admin.connect();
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
    await allowRawTestBindings(admin);

    await admin.query("update whimwren_private.work_claim_execution_policy_v1 set activated_at=clock_timestamp(),qualification_commit=$1",
      ['f'.repeat(40)]);

    // The database's clock: tests may not read the host's.
    const dbNow = async () => (await admin.query('select (extract(epoch from clock_timestamp())*1000)::float8 ms')).rows[0].ms;
    const userId = uuid();
    await admin.query(`insert into auth.users(id,email,email_confirmed_at)
      values($1,'decision-notice@example.invalid',now())`, [userId]);
    const tokens = {}, ids = {};
    for (const name of ['a', 'b', 'c', 'old']) {
      tokens[name] = hash();
      ids[name] = (await admin.query(`insert into public.whimwren_agent_bindings
        (user_id,vendor,agent_name,token_hash,scopes,context_keys)
        values($1,'synthetic',$2,$3,array['context:read','context:write'],array['*']) returning id`,
        [userId, name, tokens[name]])).rows[0].id;
    }
    const anon = server.getPgClient(); clients.push(anon); await anon.connect(); await anon.query('set role anon');
    const gateway = server.getPgClient(); clients.push(gateway); await gateway.connect(); await setWorkerGatewayCaller(gateway);
    const human = server.getPgClient(); clients.push(human); await human.connect(); await human.query('set role authenticated');
    const agent = async (who, name, input) => CI_SIGNATURES.includes(name + '(text,jsonb)')
      ? (await anon.query(`select public.${name}($1,$2) v`, [tokens[who], input])).rows[0].v
      : await workerGatewayRpc(gateway, name, tokens[who], input);
    // Functions the fixture's list of Worker calls does not name.
    const direct = async (who, name, input) => (await gateway.query(`select public.${name}($1,$2) v`, [tokens[who], input])).rows[0].v;
    const native = async (name, input) => {
      const claims = { sub: userId, role: 'authenticated', session_id: 'sess-owner', aal: 'aal1',
        amr: [{ method: 'password', timestamp: Math.floor(await dbNow() / 1000) }] };
      await human.query("select set_config('request.jwt.claim.sub',$1,false),set_config('request.jwt.claims',$2,false)",
        [userId, JSON.stringify(claims)]);
      return (await human.query(`select public.${name}($1) v`, [input])).rows[0].v;
    };

    const committed = (result) => { assert.equal(result.status, 'committed', JSON.stringify(result)); return result; };
    const rejected = (result, code) => {
      assert.deepEqual([result.status, result.error_code], ['rejected', code], JSON.stringify(result));
      return result;
    };
    const projectId = uuid(), scope = `project:${projectId}`;
    await admin.query('begin');
    await admin.query(`insert into public.whimwren_projects(id,user_id,name,normalized_name,context_key,project_schema_version,
      project_recognized_v2) values($1,$2,'Notice fixture','notice fixture',$3,2,true)`, [projectId, userId, scope]);
    await admin.query(`insert into whimwren_private.project_lifecycle_v2_dispositions(project_id,user_id,disposition,disposition_reason,
      recognition_confidence,recognition_source,basis,disposition_hash)
      values($1,$2,'recognized_project','Synthetic isolated test',1,'v2_explicit_create','{}',$3)`, [projectId, userId, hash()]);
    await admin.query('commit');
    const record = (who, input) => agent(who, 'whimwren_record_mutate', { record_schema_version: 1, scope, idempotency_key: uuid(),
      authority: 'observed', confidence_reason: 'notice fixture', source_refs: [], source_unavailable_reason: 'fixture', ...input });
    const owner = { authority: 'user_explicit', user_confirmed: true };
    const create = (type, title, extra = {}) => record('old', { operation: 'create', record_type: type, lifecycle_status: 'active',
      mutation: { title, content: `${title} content`, type_fields: type === 'task' ? { execution_bucket: 'next' } : type === 'decision' ? { rationale: 'fixture' } : { note_kind: 'log' }, relations: {} }, ...extra });
    const idOf = (result) => committed(result).target_refs[0].id;
    const version = async (id) => Number((await admin.query('select version from public.whimwren_memories where id=$1', [id])).rows[0].version);
    const refOf = async (id) => { const { rows } = await admin.query(
      'select notice_version v from whimwren_private.decision_notice_decisions_v1 where decision_id=$1', [id]); return `${id}@${rows[0].v}`; };
    const task = async (title) => idOf(await create('task', title));
    const decide = async (title, extra = {}) => idOf(await create('decision', title, { ...owner, ...extra }));
    const change = async (id, type, mutation, extra = {}) => record('old', { operation: 'update', id, record_type: type,
      lifecycle_status: 'active', base_version: await version(id), field_mode: 'merge', mutation, ...extra });
    const close = async (id, extra = {}) => record('old', { operation: 'close', id, record_type: 'task', lifecycle_status: 'completed',
      base_version: await version(id), mutation: {}, ...extra });
    const claimInput = (taskId, extra = {}) => ({ scope, idempotency_key: uuid(), task_id: taskId,
      write_set: [`fixture/${taskId}/main.mjs`], holder_session_ref: `session-${taskId}`, ...extra });
    const claim = (who, input) => agent(who, 'whimwren_work_claim_v1', input);
    const work = (who, input) => agent(who, 'whimwren_work_renew_v1', { scope, ...input });
    const authorize = (who, r, extra = {}) => work(who, { action: 'authorize_head', claim_id: r.claim.claim_id, fence: r.claim.fence,
      lease_version: r.claim.lease_version, lease_key: r.lease_key, repository: 'owner/repository', head_sha: hash().slice(0, 40),
      idempotency_key: uuid(), ...extra });
    const release = async (who, r) => committed(await agent(who, 'whimwren_work_release_v1', { scope, claim_id: r.claim.claim_id,
      fence: r.claim.fence, lease_key: r.lease_key, outcome: 'completed' }));
    const answer = (refs, kind, extra = {}) => ({ decision_answers: [{ decisions: [refs].flat(), answer: kind, note: 'fixture note', ...extra }] });
    const refs = (result) => (result.new_decisions?.items ?? []).map((item) => item.ref).sort();
    const view = async (key = scope) => (await native('whimwren_decision_notice_setting_v1', {})).projects.find((p) => p.context_key === key);
    const setMode = async (mode, key = scope) => native('whimwren_decision_notice_setting_set_v1',
      { context_key: key, mode, base_version: (await view(key)).version });
    const count = async (table) => Number((await admin.query(`select count(*) n from whimwren_private.decision_notice_${table}_v1`)).rows[0].n);
    const lastLog = async () => (await admin.query('select * from whimwren_private.decision_notice_log_v1 order by log_id desc limit 1')).rows[0];

    const first = await decide('First decision');
    let firstRef = await refOf(first);

    await t.test('off: nothing is asked, listed or kept', async () => {
      const id = await task('Off task');
      const held = committed(await claim('a', claimInput(id)));
      assert.ok(!('new_decisions' in held) && !('earlier_answers' in held));
      const renewed = committed(await work('a', { claim_id: held.claim.claim_id, fence: 1, lease_version: held.claim.lease_version,
        progress_ref: uuid() }));
      assert.ok(!('new_decisions' in renewed));
      const authorized = committed(await authorize('a', { ...held, claim: renewed.claim }, answer(firstRef, 'changed')));
      assert.ok(!('new_decisions' in authorized));
      await release('a', { ...held, claim: renewed.claim });
      assert.ok(!('new_decisions' in committed(await close(id))));
      const words = committed(await create('task', 'Owner words while off', { ...owner, owner_decision: 'not_a_decision' }));
      assert.ok(!('owner_decision' in words));
      assert.ok(!('new_decisions' in await direct('a', 'whimwren_mcp_restore', { context_key: scope })));
      assert.deepEqual([await count('answers'), await count('log'), await count('subjects')], [0, 0, 0]);
    });

    await t.test('the setting is the Owner\'s, versioned, and block is not open yet', async () => {
      const listed = await native('whimwren_decision_notice_setting_v1', {});
      assert.equal(listed.block_available, false);
      assert.deepEqual(listed.projects.map((p) => [p.context_key, p.mode, p.version]), [['global', 'off', 0], [scope, 'off', 0]]);
      const refused = await setMode('block');
      assert.deepEqual([refused.status, refused.error_code], ['rejected', 'decision_notice_block_not_available']);
      const set = await setMode('remind');
      assert.deepEqual([set.status, set.changed, set.mode, set.version], ['committed', true, 'remind', 1]);
      const stale = await native('whimwren_decision_notice_setting_set_v1', { context_key: scope, mode: 'off', base_version: 0 });
      assert.deepEqual([stale.error_code, stale.current.version], ['decision_notice_setting_version_conflict', 1]);
      assert.equal((await setMode('remind')).changed, false);
      const receipt = (await admin.query("select metadata from public.whimwren_audit_receipts where operation='decision_notice_setting'")).rows;
      assert.deepEqual(receipt.map((r) => [r.metadata.mode, r.metadata.by]), [['remind', 'owner']]);
      // An agent has no way in: not through its own role, not through the Worker's.
      for (const client of [anon, gateway]) await assert.rejects(client.query(
        "select public.whimwren_decision_notice_setting_set_v1('{}'::jsonb)"), /permission denied/);
    });

    await t.test('remind: every step passes, lists what is open, logs it, and keeps the answers', async () => {
      const id = await task('Remind task');
      const held = committed(await claim('a', claimInput(id)));
      assert.equal(held.new_decisions.status, 'please_answer');
      assert.deepEqual(refs(held), [firstRef]);
      assert.ok(held.new_decisions.how_to_answer);
      assert.deepEqual([(await lastLog()).gate, (await lastLog()).would_refuse, (await lastLog()).open_count], ['claim', true, 1]);
      const authorized = committed(await authorize('a', held, answer(firstRef, 'unrelated')));
      assert.ok(!('new_decisions' in authorized));
      // Answered once is answered for this work.
      assert.ok(!('new_decisions' in committed(await authorize('a', held))));
      const second = await decide('Second decision');
      const renewed = committed(await work('a', { claim_id: held.claim.claim_id, fence: 1, lease_version: held.claim.lease_version,
        progress_ref: uuid() }));
      assert.equal(renewed.new_decisions.status, 'for_information');
      assert.deepEqual(refs(renewed), [await refOf(second)]);
      assert.deepEqual(renewed.new_decisions.tasks, [{ task_id: id, unanswered: 1 }]);
      const resumed = await direct('a', 'whimwren_mcp_restore', { context_key: scope });
      assert.deepEqual([resumed.new_decisions.status, resumed.new_decisions.count, resumed.new_decisions.window_days], ['for_information', 2, 3]);
      assert.deepEqual(resumed.new_decisions.tasks, [{ task_id: id, unanswered: 1 }]);
      await release('a', { ...held, claim: renewed.claim });
      const closed = committed(await close(id));
      assert.deepEqual(refs(closed), [await refOf(second)]);
      // Put the second decision out of the way of the cases below.
      await admin.query("update whimwren_private.decision_notice_decisions_v1 set changed_at=now()-interval '30 days' where decision_id=$1", [second]);
    });

    await t.test('remind never stops a step, not even by its own failure', async () => {
      await admin.query('alter table whimwren_private.decision_notice_log_v1 add constraint fixture_broken check(false) not valid');
      try {
        const id = await task('Broken log task');
        const held = committed(await claim('a', claimInput(id)));
        assert.deepEqual(held.new_decisions, { status: 'unavailable' });
        await release('a', held);
      } finally { await admin.query('alter table whimwren_private.decision_notice_log_v1 drop constraint fixture_broken'); }
    });

    // The later step: the Owner opens block.
    await admin.query(`create or replace function whimwren_private.decision_notice_block_available_v1() returns boolean
      language sql immutable set search_path='' as $$ select true $$`);
    assert.equal((await setMode('block')).mode, 'block');

    await t.test('block: a claim waits for the answers, and a refusal takes no place', async () => {
      const id = await task('Block task');
      const input = claimInput(id);
      const refused = rejected(await claim('a', input), 'decision_answers_required');
      assert.equal(refused.new_decisions.status, 'answer_required');
      assert.deepEqual(refs(refused), [firstRef]);
      assert.match(refused.next_step, /^Nothing was done\./);
      assert.ok(!('lease_key' in refused));
      assert.equal((await admin.query('select 1 from whimwren_private.work_claims_v1 where task_id=$1', [id])).rowCount, 0);
      // An answer for another version, or in the wrong form, does not count.
      const wrong = rejected(await claim('a', claimInput(id, answer(`${first}@999`, 'changed'))), 'decision_answers_required');
      assert.deepEqual(wrong.new_decisions.ignored, [`${first}@999`]);
      const faulty = rejected(await claim('a', claimInput(id, { decision_answers: [{ decisions: [firstRef], answer: 'maybe', note: 'x' }] })),
        'decision_answers_required');
      assert.equal(faulty.new_decisions.faults.length, 1);

      const answered = claimInput(id, answer(firstRef, 'later', { left_to: 'next version' }));
      const issued = committed(await claim('a', answered));
      assert.ok(!('new_decisions' in issued));
      // The same claim sent again is the same claim, and is not asked again.
      const again = await claim('a', answered);
      assert.equal(again.claim.claim_id, issued.claim.claim_id);
      const held = { ...issued, ...again, lease_key: again.lease_key ?? issued.lease_key };
      assert.equal((await admin.query('select count(*)::int n from whimwren_private.decision_notice_answers_v1 where subject_id=$1', [id])).rows[0].n, 1);

      // "later" at the claim is asked again at the next step.
      const early = rejected(await authorize('a', held), 'decision_answers_required');
      assert.deepEqual(early.new_decisions.items[0].previous_answer.answer, 'later');
      const key = uuid(), head = hash().slice(0, 40);
      const passed = { idempotency_key: key, head_sha: head, ...answer(firstRef, 'later') };
      committed(await authorize('a', held, passed));
      const newer = await decide('Decided after the authorization');
      // The same request again gets its first answer.
      committed(await authorize('a', held, passed));
      const newerRef = await refOf(newer);
      assert.deepEqual(refs(rejected(await authorize('a', held), 'decision_answers_required')), [newerRef]);
      // Someone without the key learns nothing from the check.
      const thief = await authorize('b', { ...held, lease_key: `whimwren_lk_${hash()}` });
      assert.equal(thief.status, 'rejected');
      assert.notEqual(thief.error_code, 'decision_answers_required');

      await release('a', held);
      // Closing: "later" must say who takes it.
      const unnamed = rejected(await close(id, answer([firstRef, newerRef], 'later')), 'decision_answers_required');
      assert.deepEqual(unnamed.new_decisions.later_needs_left_to.sort(), [firstRef, newerRef].sort());
      assert.equal((await admin.query('select lifecycle_status s from public.whimwren_memories where id=$1', [id])).rows[0].s, 'active');
      committed(await close(id, answer([firstRef, newerRef], 'later', { left_to: 'next version' })));
      await admin.query("update whimwren_private.decision_notice_decisions_v1 set changed_at=now()-interval '30 days' where decision_id=$1", [newer]);
    });

    await t.test('a taker-over sees what was answered before', async () => {
      const id = await task('Takeover task');
      const held = committed(await claim('a', claimInput(id, answer(firstRef, 'changed'))));
      await admin.query("update whimwren_private.work_claims_v1 set expires_at=issued_at where claim_id=$1", [held.claim.claim_id]);
      const taken = committed(await agent('b', 'whimwren_work_takeover_v1', { ...claimInput(id), claim_id: held.claim.claim_id, fence: held.claim.fence }));
      assert.deepEqual(taken.earlier_answers.map((a) => [a.ref, a.answer, a.note]), [[firstRef, 'changed', 'fixture note']]);
      assert.ok(!('new_decisions' in taken));
      await release('b', taken);
    });

    await t.test('a changed decision is asked again; a change of wording is not', async () => {
      const id = await task('Reworded task');
      const held = committed(await claim('a', claimInput(id, answer(firstRef, 'changed'))));
      committed(await change(first, 'decision', { content: 'Same thing, other words' }, { ...owner, wording_only: true }));
      assert.equal(await refOf(first), firstRef);
      committed(await authorize('a', held));
      // Decided in a scope that is off, asked about here: the note that only the wording changed is kept there too.
      const wide = await decide('Global decision', { scope: 'global' }), wideRef = await refOf(wide), logged = await count('log');
      const reword = { ...owner, scope: 'global', wording_only: true, idempotency_key: uuid(), base_version: await version(wide) };
      for (let i = 0; i < 2; i += 1) committed(await change(wide, 'decision', { content: 'Global, other words' }, reword));
      assert.equal(await refOf(wide), wideRef);
      assert.equal(await count('log'), logged + 1, 'a repeat of the request is not noted twice');
      const log = await lastLog();
      assert.deepEqual([log.gate, log.context_key, log.subject_id, log.mode], ['wording_only', 'global', wide, 'off']);
      await admin.query("update whimwren_private.decision_notice_decisions_v1 set changed_at=now()-interval '30 days' where decision_id=$1", [wide]);
      committed(await change(first, 'decision', { content: 'Something else now' }, owner));
      const changedRef = await refOf(first);
      assert.notEqual(changedRef, firstRef);
      const refused = rejected(await authorize('a', held, answer(firstRef, 'changed')), 'decision_answers_required');
      assert.deepEqual([refs(refused), refused.new_decisions.ignored], [[changedRef], [firstRef]]);
      assert.equal(refused.new_decisions.items[0].previous_answer.answer, 'changed');
      firstRef = changedRef;
      committed(await authorize('a', held, answer(firstRef, 'changed')));
      await release('a', held);
    });

    await t.test('a plan note is checked under either sign of a plan; other notes are not', async () => {
      const kind = (note_kind) => ({ mutation: { title: 'Design', content: 'text', type_fields: { note_kind }, relations: {} } });
      rejected(await create('note', 'x', kind('proposal')), 'decision_answers_required');
      rejected(await create('note', '钥匙方案 v2'), 'decision_answers_required');
      const plan = idOf(await create('note', '钥匙方案 v2', answer(firstRef, 'changed')));
      committed(await create('note', 'Meeting summary'));
      assert.ok(!('new_decisions' in committed(await change(plan, 'note', { content: 'Second draft' }))));
    });

    await t.test('the Owner\'s words name their decision', async () => {
      const missing = rejected(await create('task', 'Do it this way', owner), 'owner_decision_required');
      assert.equal(missing.owner_decision.reason, 'missing');
      assert.ok(!('new_decisions' in missing));
      assert.equal(rejected(await create('task', 'Do it this way', { ...owner, owner_decision: uuid() }),
        'owner_decision_required').owner_decision.reason, 'not_found');
      const linked = idOf(await create('task', 'Do it this way', { ...owner, owner_decision: first }));
      committed(await create('task', 'Buy milk', { ...owner, owner_decision: 'not_a_decision' }));
      // Same words, another field: nothing new was said.
      committed(await change(linked, 'task', { type_fields: { execution_bucket: 'now' } }, owner));
    });

    await t.test('a connection that cannot read a decision learns only that there is one', async () => {
      const elsewhere = await decide('Global secret title', { scope: 'global' });
      await admin.query('update public.whimwren_agent_bindings set context_keys=$2 where id=$1', [ids.c, [scope]]);
      const id = await task('Narrow task');
      const held = committed(await claim('c', claimInput(id, answer(firstRef, 'unrelated'))));
      assert.deepEqual([held.new_decisions.status, held.new_decisions.count, held.new_decisions.hidden_count], ['answered', 0, 1]);
      assert.ok(!JSON.stringify(held).includes('Global secret title') && !JSON.stringify(held).includes(elsewhere));
      await release('c', held);
      const wide = rejected(await claim('a', claimInput(id)), 'decision_answers_required');
      assert.deepEqual(refs(wide), [await refOf(elsewhere)]);
      await admin.query("update whimwren_private.decision_notice_decisions_v1 set changed_at=now()-interval '30 days' where decision_id=$1", [elsewhere]);
    });

    await t.test('a key in a note is not kept', async () => {
      const id = await task('Key in note task');
      const held = committed(await claim('a', claimInput(id, { decision_answers: [
        { decisions: [firstRef], answer: 'changed', note: `done with whimwren_lk_${'a'.repeat(64)}` }] })));
      const { rows } = await admin.query('select note from whimwren_private.decision_notice_answers_v1 where subject_id=$1', [id]);
      assert.deepEqual(rows, [{ note: 'done with [removed]' }]);
      await release('a', held);
    });

    await t.test('not asked: old decisions, inferred ones, superseded ones, dropped tasks', async () => {
      const id = await task('Quiet task');
      await create('decision', 'Only observed');
      const gone = await decide('Withdrawn');
      await admin.query("update public.whimwren_memories set lifecycle_status='superseded' where id=$1", [gone]);
      const held = committed(await claim('a', claimInput(id, answer(firstRef, 'changed'))));
      assert.ok(!('new_decisions' in held));
      await release('a', held);
      const later = await decide('Newest');
      committed(await record('old', { operation: 'close', id, record_type: 'task', lifecycle_status: 'cancelled',
        base_version: await version(id), mutation: {} }));
      assert.ok(later);
    });

    await t.test('off again is today\'s behaviour, whatever is open', async () => {
      assert.equal((await setMode('off')).mode, 'off');
      const before = [await count('answers'), await count('log')];
      const held = committed(await claim('a', claimInput(await task('Off again'))));
      assert.ok(!('new_decisions' in held));
      await release('a', held);
      assert.deepEqual([await count('answers'), await count('log')], before);
    });
  } finally {
    for (const client of clients) await client.end().catch(() => {});
    await stopCluster(server); await removeTestDirectory(directory);
  }
});
