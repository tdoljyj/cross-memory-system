// A claim counts only once its session has confirmed the key (migration
// 20261230100000, Decisions 8895fba2 and aca0ac76, plan v0.5 §9 items 1-9, 13, 19).
// Imported by work-claims-key-ack-shorten-db.test.mjs, so it runs with
// npm run test:work:claims.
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
const KEY = /^whimwren_lk_[0-9a-f]{64}$/;
const MIN = 60_000;

test('work claims: a claim or a move counts only once the key is confirmed',
  { timeout: 300000 }, async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'whimwren-work-claims-confirm-'));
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

    // The database's clock: the one the deadlines are set by, and tests may not read the host's.
    const dbNow = async () => (await admin.query('select (extract(epoch from clock_timestamp())*1000)::float8 ms')).rows[0].ms;
    const userId = uuid();
    await admin.query(`insert into auth.users(id,email,email_confirmed_at)
      values($1,'claims-confirm@example.invalid',now())`, [userId]);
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
    const native = async (name, input) => {
      const claims = { sub: userId, role: 'authenticated', session_id: 'sess-owner', aal: 'aal1',
        amr: [{ method: 'password', timestamp: Math.floor(await dbNow() / 1000) }] };
      await human.query("select set_config('request.jwt.claim.sub',$1,false),set_config('request.jwt.claims',$2,false)",
        [userId, JSON.stringify(claims)]);
      return (await human.query(`select public.${name}($1) v`, [input])).rows[0].v;
    };
    const keys = [];
    const seen = (result) => { if (result.lease_key) keys.push(result.lease_key);
      if (result.receiver_key) keys.push(result.receiver_key); return result; };
    const committed = (result) => { assert.equal(result.status, 'committed', JSON.stringify(result)); return seen(result); };
    const rejected = (result, code) => {
      assert.deepEqual([result.status, result.error_code], ['rejected', code], JSON.stringify(result));
      return result;
    };
    const createTask = async (title) => committed(await agent('old', 'whimwren_record_mutate', {
      operation: 'create', record_type: 'task', record_schema_version: 1, lifecycle_status: 'active',
      scope: 'global', idempotency_key: uuid(), authority: 'observed',
      confidence_reason: 'confirm fixture', source_refs: [], source_unavailable_reason: 'fixture',
      mutation: { title, content: 'fixture', type_fields: { execution_bucket: 'next' }, relations: {} },
    })).target_refs[0].id;
    const claimInput = (taskId, extra = {}) => ({ scope: 'global', idempotency_key: uuid(), task_id: taskId,
      write_set: [`fixture/${taskId}/main.mjs`], holder_session_ref: `session-${taskId}`, ...extra });
    const claim = (who, input) => agent(who, 'whimwren_work_claim_v1', input);
    const work = (who, input) => agent(who, 'whimwren_work_renew_v1', { scope: 'global', ...input });
    const ack = (who, claimId, key, extra = {}) => work(who, { action: 'ack_key', claim_id: claimId, lease_key: key, ...extra });
    const renew = (who, c, extra = {}) => work(who, { claim_id: c.claim_id, fence: c.fence,
      lease_version: c.lease_version, progress_ref: uuid(), ...extra });
    const release = (who, c, extra = {}) => agent(who, 'whimwren_work_release_v1',
      { scope: 'global', claim_id: c.claim_id, fence: c.fence, outcome: 'completed', ...extra });
    const authorize = (who, c, key, extra = {}) => work(who, { action: 'authorize_head', claim_id: c.claim_id, fence: c.fence,
      lease_version: c.lease_version, lease_key: key, repository: 'owner/repository', head_sha: hash().slice(0, 40),
      idempotency_key: uuid(), ...extra });
    const active = async (who) => (await agent(who, 'whimwren_work_claims_active_v1', { scope: 'global' })).active_work_claims;
    const row = async (claimId) => (await admin.query(
      'select * from whimwren_private.work_claims_v1 where claim_id=$1', [claimId])).rows[0];
    const lapse = (claimId) => admin.query(`update whimwren_private.work_claims_v1 set confirm_by=issued_at,expires_at=issued_at
      where claim_id=$1`, [claimId]);
    const lapseMove = (claimId) => admin.query(`update whimwren_private.work_claim_pending_moves_v1
      set expires_at=clock_timestamp()-interval '1 second' where claim_id=$1`, [claimId]);
    const pending = async (claimId) => (await admin.query(
      'select * from whimwren_private.work_claim_pending_moves_v1 where claim_id=$1', [claimId])).rows[0];
    const openFor = async (enabled, names) => (await admin.query(
      'select whimwren_private.work_claim_confirm_policy_set_v1($1,$2::uuid[]) v',
      [enabled, `{${names.map((name) => ids[name]).join(',')}}`])).rows[0].v;
    const about = (value, from, ms, message) => assert.ok(
      Math.abs(Date.parse(value) - (from + ms)) < 20_000, `${message}: ${value}`);
    const held = async (who, title, extra = {}) => {
      const input = claimInput(await createTask(title), extra);
      const answer = committed(await claim(who, input));
      return { input, claim: answer.claim, key: answer.lease_key };
    };
    const confirmed = async (who, title, extra = {}) => {
      const h = await held(who, title, extra);
      return { ...h, claim: committed(await ack(who, h.claim.claim_id, h.key)).claim };
    };

    await t.test('switch off: a claim is what it was, with no new fields', async () => {
      const first = await held('a', 'switch off');
      for (const field of ['confirmed', 'confirm_by', 'pending_move']) assert.equal(field in first.claim, false, field);
      about(first.claim.expires_at, await dbNow(), 120 * MIN, 'full lease at once');
      const replay = committed(await claim('a', first.input));
      assert.deepEqual([replay.key_status, 'lease_key' in replay], ['not_repeated', false], 'a replay never repeats the key');
      const again = committed(await ack('a', first.claim.claim_id, first.key));
      assert.equal('first_confirm' in again, false);
      const moved = committed(await renew('b', first.claim, { lease_key: first.key }));
      assert.deepEqual([moved.claim.holder_binding_id, KEY.test(moved.lease_key)], [ids.b, true]);
      committed(await release('b', moved.claim, { lease_key: moved.lease_key }));
    });

    await openFor(false, ['a', 'b', 'c']);

    await t.test('1, 2: a hold can only be confirmed or released; the lease starts at the confirmation', async () => {
      const h = await held('a', 'hold');
      assert.match(h.key, KEY);
      assert.equal(h.claim.confirmed, false);
      assert.equal(h.claim.status, 'ACTIVE');
      about(h.claim.confirm_by, await dbNow(), 5 * MIN, 'five minutes to confirm');
      assert.equal(h.claim.expires_at, h.claim.confirm_by);
      rejected(await renew('a', h.claim), 'work_claim_unconfirmed');
      rejected(await renew('a', h.claim, { lease_key: h.key }), 'work_claim_unconfirmed');
      rejected(await renew('b', h.claim, { lease_key: h.key }), 'work_claim_unconfirmed');
      rejected(await authorize('a', h.claim, h.key), 'work_claim_unconfirmed');
      rejected(await work('a', { action: 'shorten_lease', claim_id: h.claim.claim_id, lease_key: h.key, shorten_seconds: 60 }),
        'work_claim_unconfirmed');
      const refused = async (run) => { try { return (await run()).error_code; } catch (error) { return error.message; } };
      assert.match(await refused(() => work('b', { action: 'prepare_handover', claim_id: h.claim.claim_id, fence: h.claim.fence,
        holder_label: 'receiver', idempotency_key: uuid() })), /work_claim_unconfirmed/);
      assert.match(await refused(() => native('whimwren_work_claim_handover_confirmation_issue_v1',
        { claim_id: h.claim.claim_id })), /work_claim_unconfirmed/);
      const gate = (await admin.query('select whimwren_private.work_claim_execution_key_error_v1(c,$2,$3) v from whimwren_private.work_claims_v1 c where claim_id=$1',
        [h.claim.claim_id, ids.a, h.key]).catch((error) => ({ rows: [{ v: error.message }] }))).rows[0].v;
      assert.match(JSON.stringify(gate), /work_claim_unconfirmed|does not exist/);
      const verify = await agent('a', 'whimwren_work_verify_v1', { scope: 'global', claim_id: h.claim.claim_id, fence: h.claim.fence });
      assert.ok(JSON.stringify(verify).includes('claim_unconfirmed'), JSON.stringify(verify));
      // Only the connection that made it confirms it; a wrong key confirms nothing.
      rejected(await ack('b', h.claim.claim_id, h.key), 'work_claim_not_holder');
      rejected(await ack('a', h.claim.claim_id, `whimwren_lk_${hash()}`), 'work_claim_lease_key_invalid');
      assert.equal((await row(h.claim.claim_id)).confirmed_at, null);

      const first = committed(await ack('a', h.claim.claim_id, h.key));
      assert.deepEqual([first.first_confirm, first.claim.confirmed, 'confirm_by' in first.claim], [true, true, false]);
      about(first.claim.expires_at, await dbNow(), 120 * MIN, 'two hours from the confirmation');
      const before = await row(h.claim.claim_id);
      assert.equal(before.hard_deadline_at.getTime() - before.issued_at.getTime(), 1440 * MIN, 'the cap counts from the claim');
      assert.equal(before.lease_key_required, false, 'an initial claim is still released without the key');
      for (let i = 0; i < 2; i++) {
        const repeat = committed(await ack('a', h.claim.claim_id, h.key));
        assert.deepEqual([repeat.first_confirm, repeat.key_ack_at], [false, first.key_ack_at]);
      }
      const after = await row(h.claim.claim_id);
      for (const field of ['expires_at', 'confirmed_at', 'renewals', 'lease_version', 'fence', 'execution_epoch', 'key_ack_at']) {
        assert.deepEqual(after[field], before[field], `a repeated confirmation changes no ${field}`);
      }
      const renewed = committed(await renew('a', first.claim, { lease_key: h.key }));
      assert.equal(renewed.claim.confirmed, true);
      committed(await authorize('a', renewed.claim, h.key));
      committed(await release('a', renewed.claim));

      const short = await held('a', 'ten minutes', { lease_seconds: 600 });
      about(committed(await ack('a', short.claim.claim_id, short.key)).claim.expires_at, await dbNow(), 10 * MIN, 'the lease asked for');
      const reminders = (await admin.query(`select whimwren_private.work_claim_release_reminders_v1(b.user_id,'global',b) v
        from public.whimwren_agent_bindings b where b.id=$1`, [ids.a])).rows[0].v;
      assert.equal(JSON.stringify(reminders ?? null).includes(short.claim.claim_id), false,
        '19: a lease asked short is not "about to expire unreleased"');
      committed(await release('a', short.claim));
    });

    await t.test('3, 7: a replay answers the state and never a key, from anyone', async () => {
      const h = await held('a', 'lost answer');
      const hashBefore = (await row(h.claim.claim_id)).lease_key_hash;
      const replay = committed(await claim('a', h.input));
      assert.deepEqual([replay.key_status, 'lease_key' in replay, replay.claim.confirmed], ['not_repeated', false, false]);
      assert.equal((await row(h.claim.claim_id)).lease_key_hash, hashBefore, 'the issued key is not replaced');
      // The session that lost the answer releases the hold without a key and claims again at once.
      committed(await release('a', h.claim));
      const retry = committed(await claim('a', { ...h.input, idempotency_key: uuid() }));
      assert.match(retry.lease_key, KEY);
      committed(await ack('a', retry.claim.claim_id, retry.lease_key));
      const later = rejected(await claim('a', h.input), 'work_claim_idempotency_spent');
      assert.deepEqual(['lease_key' in later, later.claim.confirmed], [false, false]);
      committed(await release('a', retry.claim));
      // Lapsed: the same parameters say so; new ones claim again.
      const l = await held('a', 'lapsed');
      await lapse(l.claim.claim_id);
      const lapsed = rejected(await claim('a', l.input), 'work_claim_idempotency_spent');
      assert.deepEqual(['lease_key' in lapsed, lapsed.claim.status, lapsed.claim.confirmed], [false, 'EXPIRED', false]);
      rejected(await ack('a', l.claim.claim_id, l.key), 'work_claim_expired');
      const receipt = (await admin.query(`select metadata from public.whimwren_audit_receipts
        where object_id=$1 and metadata->>'reason'='not_confirmed'`, [l.claim.claim_id])).rows;
      assert.equal(receipt.length, 1, 'the expiry receipt says why');
      const other = committed(await claim('b', { ...l.input, idempotency_key: uuid() }));
      committed(await release('b', other.claim));
    });

    await t.test('4: confirmation and expiry at the same moment have one outcome', async () => {
      for (const early of [true, false]) {
        const h = await held('a', `race ${early}`);
        // Early: the deadline falls about when both calls run, so either may win. Late: it has just passed.
        await admin.query(`update whimwren_private.work_claims_v1 set confirm_by=clock_timestamp()+$2::interval,
          expires_at=clock_timestamp()+$2::interval where claim_id=$1`, [h.claim.claim_id, early ? '20 milliseconds' : '0']);
        const [answer] = await Promise.all([ack('a', h.claim.claim_id, h.key),
          admin.query('select whimwren_private.work_claim_expire_due($1)', [userId])]);
        const state = await row(h.claim.claim_id);
        assert.equal(answer.status === 'committed', state.status === 'ACTIVE' && state.confirmed_at !== null);
        if (!early) assert.notEqual(answer.status, 'committed');
        if (answer.status === 'committed') committed(await release('a', answer.claim));
      }
    });

    await t.test('8: a hold conflicts and counts; three unconfirmed in a row wait 30 minutes', async () => {
      const shared = 'fixture/shared/file.mjs';
      const h = await held('a', 'conflict', { write_set: [shared] });
      const blockedInput = claimInput(await createTask('blocked'), { write_set: [shared] });
      const conflict = rejected(await claim('b', blockedInput), 'work_claim_conflict');
      const listed = JSON.stringify(conflict);
      assert.ok(listed.includes('"confirmed": false') || listed.includes('"confirmed":false'), listed);
      await lapse(h.claim.claim_id);
      const free = committed(await claim('b', { ...blockedInput, idempotency_key: uuid() }));
      committed(await release('b', free.claim));

      const taskId = await createTask('never confirms');
      const attempt = () => claim('c', claimInput(taskId));
      for (let i = 0; i < 2; i++) await lapse(committed(await attempt()).claim.claim_id);
      const good = committed(await attempt());
      committed(await ack('c', good.claim.claim_id, good.lease_key));
      committed(await release('c', good.claim));
      for (let i = 0; i < 3; i++) {
        const lost = committed(await attempt());
        if (i === 1) committed(await release('c', lost.claim)); else await lapse(lost.claim.claim_id);
      }
      const buckets = async () => (await admin.query('select count(*)::int n from whimwren_private.work_claims_v1 where task_id=$1', [taskId])).rows[0].n;
      const before = await buckets();
      const wait = rejected(await attempt(), 'work_claim_unconfirmed_cooldown');
      assert.ok(Date.parse(wait.retry_after) > await dbNow(), JSON.stringify(wait));
      assert.equal(await buckets(), before);
      const elsewhere = committed(await claim('b', claimInput(taskId)));
      committed(await release('b', elsewhere.claim));
    });

    await t.test('9: a lapsed hold in between does not cost a continuation', async () => {
      const first = await confirmed('a', 'continuation');
      committed(await release('a', first.claim, { evidence_ref: 'commit:' + hash() }));
      const lost = committed(await claim('a', { ...first.input, idempotency_key: uuid() }));
      assert.equal(lost.claim.continued_from, first.claim.claim_id, JSON.stringify(lost.claim));
      committed(await release('a', lost.claim));
      const next = committed(await claim('a', { ...first.input, idempotency_key: uuid() }));
      assert.equal(next.claim.continued_from, first.claim.claim_id, JSON.stringify(next));
      committed(await release('a', next.claim));
      // Somebody was refused by the hold: it is not a continuation any more.
      await admin.query(`update whimwren_private.work_claim_confirm_policy_v1 set max_unconfirmed=10`);
      const held2 = committed(await claim('a', { ...first.input, idempotency_key: uuid() }));
      rejected(await claim('b', { ...claimInput(await createTask('refused by hold')), write_set: first.input.write_set }), 'work_claim_conflict');
      committed(await release('a', held2.claim));
      const paid = committed(await claim('a', { ...first.input, idempotency_key: uuid() }));
      assert.equal(paid.claim.continued_from ?? null, null);
      await admin.query(`update whimwren_private.work_claim_confirm_policy_v1 set max_unconfirmed=3`);
      committed(await release('a', paid.claim));
    });

    await t.test('5, 6: reconnect: the holder keeps everything until the new key is confirmed', async () => {
      const h = await confirmed('a', 'reconnect');
      committed(await authorize('a', h.claim, h.key));
      const start = (await row(h.claim.claim_id));
      rejected(await renew('b', h.claim, { lease_key: h.key, write_set: ['fixture/else.mjs'] }), 'work_claim_move_scope_changed');
      const progress = uuid();
      const lost = committed(await renew('b', h.claim, { lease_key: h.key, progress_ref: progress, holder_session_ref: 'session-b' }));
      assert.deepEqual([lost.key_status, lost.claim.confirmed, lost.claim.pending_move.mode], ['confirm_to_move', true, 'reconnect']);
      about(lost.confirm_by, await dbNow(), 5 * MIN, 'five minutes for a reconnect');
      assert.deepEqual([(await row(h.claim.claim_id)).holder_binding_id, (await row(h.claim.claim_id)).renewals], [ids.a, 0]);
      // The same call again gives another key; the first one is void. A third connection may try too.
      const viaC = committed(await renew('c', h.claim, { lease_key: h.key }));
      rejected(await ack('b', h.claim.claim_id, lost.lease_key), 'work_claim_not_holder');
      const again = committed(await renew('b', h.claim, { lease_key: h.key, progress_ref: progress, holder_session_ref: 'session-b' }));
      rejected(await ack('c', h.claim.claim_id, viaC.lease_key), 'work_claim_not_holder');
      rejected(await ack('c', h.claim.claim_id, again.lease_key), 'work_claim_handover_receiver_invalid');
      // The pending key does nothing but confirm; the old one still works, for its holder.
      rejected(await renew('b', h.claim, { lease_key: again.lease_key }), 'work_claim_unconfirmed');
      assert.equal((await authorize('b', h.claim, again.lease_key)).status, 'rejected');
      rejected(await release('b', h.claim, { lease_key: again.lease_key }), 'work_claim_unconfirmed');
      const renewed = committed(await renew('a', h.claim, { lease_key: h.key, write_set: [`${h.input.write_set[0]}`] }));
      committed(await authorize('a', renewed.claim, h.key));
      // An old key from the new connection is current, but nothing has moved.
      const oldKey = committed(await ack('b', h.claim.claim_id, h.key));
      assert.deepEqual([oldKey.first_confirm, oldKey.on_previous_connection], [false, true]);
      const moved = committed(await ack('b', h.claim.claim_id, again.lease_key));
      assert.deepEqual([moved.transferred, moved.first_confirm, moved.claim.confirmed, 'pending_move' in moved.claim], [true, true, true, false]);
      about(moved.claim.expires_at, await dbNow(), 120 * MIN, 'two hours from the move, not the authorization cap');
      const end = await row(h.claim.claim_id);
      assert.deepEqual([end.holder_binding_id, end.holder_session_ref, end.fence, end.renewals, end.progress_ref, end.lease_key_required],
        [ids.b, 'session-b', start.fence, 2, progress, true]);
      assert.equal(end.execution_epoch, String(Number(start.execution_epoch) + 1));
      assert.equal(end.key_ack_epoch, end.execution_epoch);
      assert.equal((await admin.query(`select count(*)::int n from whimwren_private.work_claim_head_authorizations_v1
        where claim_id=$1 and revoked_at is null`, [h.claim.claim_id])).rows[0].n, 0, 'old authorizations are revoked');
      assert.equal(await pending(h.claim.claim_id), undefined);
      rejected(await renew('a', moved.claim, { lease_key: h.key }), 'work_claim_not_holder');
      const repeat = committed(await ack('b', h.claim.claim_id, again.lease_key));
      assert.equal(repeat.first_confirm, false, 'the answer to the confirmation was lost: confirm again');
      committed(await authorize('b', moved.claim, again.lease_key));
      committed(await release('b', moved.claim, { lease_key: again.lease_key }));

      // Released or lapsed meanwhile; progress spent meanwhile; caps full meanwhile; pending key past its time.
      const r = await confirmed('a', 'released meanwhile');
      const rMove = committed(await renew('b', r.claim, { lease_key: r.key }));
      committed(await release('a', r.claim));
      assert.equal(await pending(r.claim.claim_id), undefined);
      assert.equal((await ack('b', r.claim.claim_id, rMove.lease_key)).status, 'rejected');
      const p = await confirmed('a', 'progress spent');
      const spent = uuid();
      const pMove = committed(await renew('b', p.claim, { lease_key: p.key, progress_ref: spent }));
      const pHeld = committed(await renew('a', p.claim, { lease_key: p.key, progress_ref: spent }));
      rejected(await ack('b', p.claim.claim_id, pMove.lease_key), 'work_claim_no_progress');
      assert.equal((await row(p.claim.claim_id)).holder_binding_id, ids.a);
      const late = committed(await renew('b', pHeld.claim, { lease_key: p.key }));
      await lapseMove(p.claim.claim_id);
      rejected(await ack('b', p.claim.claim_id, late.lease_key), 'work_claim_not_holder');
      const full = committed(await renew('b', pHeld.claim, { lease_key: p.key, holder_session_ref: 'busy' }));
      const busy = [];
      for (let i = 0; i < 3; i++) busy.push(await confirmed('b', `busy ${i}`, { holder_session_ref: 'busy' }));
      const capped = rejected(await ack('b', p.claim.claim_id, full.lease_key), 'work_claim_budget_exhausted');
      assert.equal(capped.limit, 'max_active_per_session');
      assert.equal((await row(p.claim.claim_id)).holder_binding_id, ids.a, 'a refused confirmation moves nothing');
      committed(await release('b', busy[0].claim));
      const fits = committed(await ack('b', p.claim.claim_id, full.lease_key));
      committed(await release('b', fits.claim, { lease_key: full.lease_key }));
      for (const x of busy.slice(1)) committed(await release('b', x.claim));
    });

    await t.test('5, 6: session handover: accepted only at the confirmation', async () => {
      const h = await confirmed('a', 'handover');
      const prepare = (who, c, extra = {}) => work(who, { action: 'prepare_handover', claim_id: c.claim_id, fence: c.fence,
        holder_label: 'receiver', holder_session_ref: 'session-receiver', idempotency_key: uuid(), ...extra });
      const offer = (who, request, key) => work(who, { action: 'offer_handover', request_id: request.request_id, lease_key: key });
      const accept = (who, request) => work(who, { action: 'accept_handover', request_id: request.request_id, receiver_key: request.receiver_key });
      const state = async (request) => (await admin.query(
        'select * from whimwren_private.work_claim_handover_requests_v1 where request_id=$1', [request.request_id])).rows[0];
      const first = committed(await prepare('b', h.claim));
      committed(await offer('a', first, h.key));
      await admin.query(`update whimwren_private.work_claim_handover_requests_v1 set expires_at=clock_timestamp()+interval '1 minute'
        where request_id=$1`, [first.request_id]);
      const lost = committed(await accept('b', first));
      assert.deepEqual([lost.key_status, (await state(first)).state], ['confirm_to_move', 'offered']);
      about((await state(first)).expires_at, await dbNow(), 15 * MIN, 'the request starts its 15 minutes again');
      const extended = (await state(first)).expires_at;
      const second = committed(await accept('b', first));
      assert.deepEqual((await state(first)).expires_at, extended, 'only once');
      assert.notEqual(second.lease_key, lost.lease_key);
      rejected(await ack('b', h.claim.claim_id, lost.lease_key), 'work_claim_not_holder');
      committed(await renew('a', h.claim, { lease_key: h.key }));
      const before = await row(h.claim.claim_id);
      const moved = committed(await ack('b', h.claim.claim_id, second.lease_key));
      const after = await row(h.claim.claim_id);
      assert.deepEqual([after.holder_binding_id, after.fence, after.renewals, after.holder_label],
        [ids.b, String(Number(before.fence) + 1), before.renewals, 'receiver']);
      assert.equal((await state(first)).state, 'accepted');
      about(moved.claim.expires_at, await dbNow(), 120 * MIN, 'a full lease');
      const done = committed(await accept('b', first));
      assert.deepEqual([done.key_status, 'lease_key' in done], ['not_repeated', false]);
      const key = second.lease_key;
      committed(await authorize('b', moved.claim, key));

      // Scope narrowed meanwhile: refused, and a new request works.
      let current = moved.claim;
      const narrow = committed(await prepare('c', current)); committed(await offer('b', narrow, key));
      const narrowKey = committed(await accept('c', narrow)).lease_key;
      current = committed(await renew('b', current, { lease_key: key, write_set: ['fixture/narrow.mjs'] })).claim;
      rejected(await ack('c', current.claim_id, narrowKey), 'work_claim_handover_stale');
      const redo = committed(await prepare('c', current)); committed(await offer('b', redo, key));
      const redoKey = committed(await accept('c', redo)).lease_key;
      // The receiver gives up: its key is void.
      committed(await work('c', { action: 'cancel_handover', request_id: redo.request_id, receiver_key: redo.receiver_key }));
      assert.equal(await pending(current.claim_id), undefined);
      rejected(await ack('c', current.claim_id, redoKey), 'work_claim_not_holder');
      // The Owner turns free handover off: so is this one.
      const off = committed(await prepare('c', current)); committed(await offer('b', off, key));
      const offKey = committed(await accept('c', off)).lease_key;
      const set = await native('whimwren_work_free_handover_setting_set_v1', { enabled: false, base_version: 0 });
      assert.notEqual(set.status, 'rejected', JSON.stringify(set));
      rejected(await ack('c', current.claim_id, offKey), 'work_claim_not_holder');
      const on = await native('whimwren_work_free_handover_setting_set_v1', { enabled: true, base_version: 1 });
      assert.notEqual(on.status, 'rejected', JSON.stringify(on));
      committed(await release('b', current, { lease_key: key }));
    });

    await t.test('5: page handover: the old session stops when the new one confirms', async () => {
      const h = await confirmed('a', 'page handover', { holder_label: 'old session' });
      const page = async () => {
        const issued = await native('whimwren_work_claim_handover_confirmation_issue_v1', { claim_id: h.claim.claim_id });
        assert.equal(issued.status, 'issued', JSON.stringify(issued));
        const input = { confirmation_token: issued.confirmation_token, view_digest: issued.view_digest };
        return { input, answer: committed(await native('whimwren_work_claim_handover_v1', input)) };
      };
      const lost = await page();
      assert.deepEqual([lost.answer.key_status, lost.answer.claim.pending_move.mode], ['confirm_to_move', 'web']);
      about(lost.answer.confirm_by, await dbNow(), 30 * MIN, 'thirty minutes for a page handover');
      rejected(await native('whimwren_work_claim_handover_v1', lost.input), 'work_claim_handover_text_already_delivered');
      const { answer } = await page();
      let holder = committed(await renew('a', h.claim, { lease_key: h.key })).claim;
      committed(await authorize('a', holder, h.key));
      await assert.rejects(ack('b', h.claim.claim_id, answer.lease_key), /work_claim_holder_label_required/);
      await assert.rejects(ack('b', h.claim.claim_id, answer.lease_key, { holder_label: 'new session' }),
        /work_claim_holder_session_ref_required/);
      const moved = committed(await ack('b', h.claim.claim_id, answer.lease_key,
        { holder_label: 'new session', holder_session_ref: 'session-new' }));
      assert.deepEqual([moved.claim.holder_label, moved.claim.holder_session_ref, moved.claim.holder_binding_id, moved.claim.fence],
        ['new session', 'session-new', ids.b, holder.fence + 1]);
      rejected(await renew('a', holder, { lease_key: h.key }), 'work_claim_not_holder');
      committed(await authorize('b', moved.claim, answer.lease_key));
      const listed = (await native('whimwren_work_claims_owner_list_v1', {})).claims.find((x) => x.claim_id === h.claim.claim_id);
      assert.deepEqual([listed.confirmed, 'pending_move' in listed], [true, false]);
      committed(await release('b', moved.claim, { lease_key: answer.lease_key }));
    });

    await t.test('a Task closed before the confirmation: nothing is confirmed or moved', async () => {
      const end = (id) => admin.query("update public.whimwren_memories set lifecycle_status='completed' where id=$1", [id]);
      const h = await held('a', 'closed while held');
      await end(h.input.task_id);
      rejected(await ack('a', h.claim.claim_id, h.key), 'work_claim_task_closed');
      assert.equal((await row(h.claim.claim_id)).confirmed_at, null);
      const m = await confirmed('b', 'closed while moving');
      const move = committed(await renew('a', m.claim, { lease_key: m.key }));
      await end(m.input.task_id);
      rejected(await ack('a', m.claim.claim_id, move.lease_key), 'work_claim_task_closed');
      assert.equal((await row(m.claim.claim_id)).holder_binding_id, ids.b);
      // A repeated confirmation of a claim is still answered: it changes nothing.
      assert.equal(committed(await ack('b', m.claim.claim_id, m.key)).first_confirm, false);
      committed(await release('a', h.claim)); committed(await release('b', m.claim, { lease_key: m.key }));
    });

    await t.test('13, 19: opening and closing the switch leaves nobody stuck', async () => {
      await openFor(false, []);
      const legacy = await held('a', 'before the switch');
      await openFor(true, []);
      const listedLegacy = (await active('a')).find((c) => c.claim_id === legacy.claim.claim_id);
      assert.equal(listedLegacy.confirmed, true, 'a claim made before is a claim');
      const legacyNow = committed(await renew('a', legacy.claim)).claim;
      const h = await held('a', 'hold at closing', { lease_seconds: 3600 });
      const m = await confirmed('b', 'move at closing');
      const reminders = (await admin.query(`select whimwren_private.work_claim_release_reminders_v1(b.user_id,'global',b) v
        from public.whimwren_agent_bindings b where b.id=$1`, [ids.a])).rows[0].v;
      assert.equal(JSON.stringify(reminders ?? null).includes(h.claim.claim_id), false, 'a hold is no release reminder');
      assert.equal((await active('a')).find((c) => c.claim_id === h.claim.claim_id).confirmed, false);
      const move = committed(await renew('a', m.claim, { lease_key: m.key }));
      const closed = await openFor(false, []);
      assert.deepEqual([closed.holds_released_to_old_rules, closed.moves_dropped], [1, 1]);
      const back = await row(h.claim.claim_id);
      assert.deepEqual([back.confirm_by, back.confirmed_at], [null, null]);
      assert.equal(back.expires_at.getTime() - back.issued_at.getTime(), 60 * MIN, 'the lease it asked for');
      const worked = committed(await renew('a', h.claim, { lease_key: h.key })).claim;
      assert.equal('confirmed' in worked, false);
      rejected(await ack('a', m.claim.claim_id, move.lease_key), 'work_claim_not_holder');
      const moved = committed(await renew('a', m.claim, { lease_key: m.key }));
      assert.deepEqual([moved.claim.holder_binding_id, KEY.test(moved.lease_key)], [ids.a, true], 'moves work the old way again');
      committed(await release('a', worked)); committed(await release('a', legacyNow));
      committed(await release('a', moved.claim, { lease_key: moved.lease_key }));
    });

    await t.test('the shared reminder read: due only for a connection with a confirmed claim while its switch is on', async () => {
      const reminders = async (who, input = { scope: 'global' }) => {
        await setWorkerGatewayCaller(gateway);
        return (await gateway.query('select public.whimwren_response_reminders_v1($1,$2) v', [tokens[who], input])).rows[0].v;
      };
      await openFor(false, ['c']);
      assert.deepEqual(await reminders('old'), { status: 'ok', active: false, key_reminder: false });
      const h = await held('c', 'reminder task');
      const others = (await admin.query(`select count(*)::int n from whimwren_private.work_claims_v1 where holder_binding_id=$1
        and claim_id<>$2 and status in ('ACTIVE','DRAINING') and expires_at>clock_timestamp()`, [ids.c, h.claim.claim_id])).rows[0].n;
      if (others === 0) {
        assert.deepEqual(await reminders('c'), { status: 'ok', active: true, key_reminder: false }, 'a hold has its own next steps');
      }
      committed(await ack('c', h.claim.claim_id, h.key));
      const due = await reminders('c');
      assert.deepEqual(due, { status: 'ok', active: true, key_reminder: true });
      assert.equal(JSON.stringify(due).includes(h.key), false);
      // A connection for one project, and a call that names no scope.
      const project = `project:${uuid()}`;
      await admin.query('update public.whimwren_agent_bindings set context_keys=$2 where id=$1', [ids.c, [project]]);
      assert.deepEqual(await reminders('c', {}), due);
      await admin.query("update public.whimwren_agent_bindings set context_keys=array['*'] where id=$1", [ids.c]);
      assert.deepEqual(await reminders('c', {}), due);
      await openFor(false, []);
      assert.deepEqual(await reminders('c'), { status: 'ok', active: false, key_reminder: false });
      for (const role of ['anon', 'authenticated', 'service_role']) {
        assert.equal((await admin.query(`select has_function_privilege($1,'public.whimwren_response_reminders_v1(text,jsonb)','execute') v`,
          [role])).rows[0].v, false, role);
      }
      assert.match((await admin.query(`select pg_get_functiondef('public.whimwren_oauth_call(text,jsonb)'::regprocedure) v`)).rows[0].v,
        /when 'whimwren_response_reminders' then/);
    });

    await t.test('no key and no key hash is stored or listed; helpers are nobody\'s to call', async () => {
      const everything = JSON.stringify([
        await native('whimwren_work_claims_owner_list_v1', { ended_within_hours: 24 }),
        (await admin.query('select metadata from public.whimwren_audit_receipts where user_id=$1', [userId])).rows,
        (await admin.query('select to_jsonb(e) r from public.whimwren_context_events e where e.user_id=$1', [userId])).rows,
      ]);
      assert.ok(keys.length > 20);
      for (const key of keys) {
        assert.equal(everything.includes(key), false);
        assert.equal(everything.includes(crypto.createHash('sha256').update(key).digest('hex')), false);
      }
      for (const role of ['anon', 'authenticated', 'service_role', 'whimwren_worker_gateway']) {
        const open = (await admin.query(`select p.proname from pg_proc p join pg_namespace n on n.oid=p.pronamespace
          where n.nspname='whimwren_private' and p.proname=any($2) and has_function_privilege($1,p.oid,'execute')`,
        [role, ['work_claim_confirm_on_v1', 'work_claim_hold_v1', 'work_claim_task_ended_v1', 'work_claim_confirm_view_v1', 'work_claim_move_start_v1',
          'work_claim_move_confirm_v1', 'work_claim_confirm_policy_set_v1', 'work_claim_pending_move_clear_v1']])).rows;
        assert.deepEqual(open, [], role);
        for (const table of ['work_claim_confirm_policy_v1', 'work_claim_pending_moves_v1']) {
          assert.equal((await admin.query(`select has_table_privilege($1,$2,'select') v`,
            [role, `whimwren_private.${table}`])).rows[0].v, false, `${role} ${table}`);
        }
      }
    });
  } finally {
    for (const client of clients.reverse()) await client.end().catch(() => {});
    await stopCluster(server);
    await removeTestDirectory(directory);
  }
});
