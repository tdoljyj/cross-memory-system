// Task 573d5dce / proposal 08e0e633 layer 2 items 1+2 (migration 20261228120000):
// key receipt ack (key_ack_at/key_ack_epoch, key_unconfirmed after the grace period) and
// holder lease shortening (shorten_lease, refused while an open served PR exists).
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
import './work-claims-confirm-db.case.mjs';
import './decision-notice-db.case.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const uuid = () => crypto.randomUUID();
const hash = () => crypto.randomBytes(32).toString('hex');
const KEY = /^whimwren_lk_[0-9a-f]{64}$/;

test('work claims: key ack, key_unconfirmed exposure and holder lease shortening',
  { timeout: 300000 }, async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'whimwren-work-claims-key-ack-'));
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

    const userId = uuid();
    await admin.query(`insert into auth.users(id,email,email_confirmed_at)
      values($1,'claims-key-ack@example.invalid',now())`, [userId]);
    const tokens = {}, bindingIds = {};
    for (const name of ['claude', 'codex']) {
      tokens[name] = hash();
      bindingIds[name] = (await admin.query(`insert into public.whimwren_agent_bindings
        (user_id,vendor,agent_name,token_hash,scopes,context_keys)
        values($1,'synthetic',$2,$3,array['context:read','context:write'],array['*']) returning id`,
        [userId, name, tokens[name]])).rows[0].id;
    }
    const anon = server.getPgClient(); clients.push(anon); await anon.connect(); await anon.query('set role anon');
    const workerCaller = server.getPgClient(); clients.push(workerCaller); await workerCaller.connect();
    await setWorkerGatewayCaller(workerCaller);
    const agent = async (who, name, input) => CI_SIGNATURES.includes(name + '(text,jsonb)')
      ? (await anon.query(`select public.${name}($1,$2) v`, [tokens[who], input])).rows[0].v
      : await workerGatewayRpc(workerCaller, name, tokens[who], input);
    const committed = (result) => { assert.equal(result.status, 'committed', JSON.stringify(result)); return result; };
    const serverMs = async () => Number((await admin.query(
      'select extract(epoch from clock_timestamp())*1000 as ms')).rows[0].ms);
    const rejected = (result, code) => {
      assert.deepEqual([result.status, result.error_code], ['rejected', code], JSON.stringify(result));
      return result;
    };
    const createTask = async (title) => committed(await agent('claude', 'whimwren_record_mutate', {
      operation: 'create', record_type: 'task', record_schema_version: 1, lifecycle_status: 'active',
      scope: 'global', idempotency_key: uuid(), authority: 'observed',
      confidence_reason: 'key ack/shorten fixture', source_refs: [], source_unavailable_reason: 'fixture',
      mutation: { title, content: 'fixture', type_fields: { execution_bucket: 'next' }, relations: {} },
    })).target_refs[0].id;
    const claim = async (taskId, who = 'claude', extra = {}) => agent(who, 'whimwren_work_claim_v1',
      { scope: 'global', idempotency_key: uuid(), task_id: taskId, write_set: [`fixture/${taskId}/main.mjs`], ...extra });
    const renew = (who, c, extra = {}) => agent(who, 'whimwren_work_renew_v1', { scope: 'global',
      claim_id: c.claim_id, fence: c.fence, lease_version: c.lease_version, progress_ref: uuid(), ...extra });
    const row = async (claimId) => (await admin.query(
      'select * from whimwren_private.work_claims_v1 where claim_id=$1', [claimId])).rows[0];
    const active = async (who = 'claude') => (await agent(who, 'whimwren_work_claims_active_v1', { scope: 'global' }))
      .active_work_claims;
    const ageKey = (claimId) => admin.query(`update whimwren_private.work_claims_v1
      set key_issued_at=clock_timestamp()-interval '16 minutes' where claim_id=$1`, [claimId]);

    // ---- 1. a new key is not confirmed yet; past the grace period it shows key_unconfirmed ----
    const task = await createTask('key ack');
    const first = committed(await claim(task));
    assert.match(first.lease_key, KEY);
    let held = first.claim;
    assert.equal(held.key_unconfirmed, false, 'inside the grace period a fresh key is not yet flagged');
    assert.equal(held.key_ack_at, null);
    assert.equal(held.key_ack_epoch, null);
    assert.equal(held.key_unconfirmed, false);
    await ageKey(held.claim_id);
    const listedUnconfirmed = (await active()).find((c) => c.claim_id === held.claim_id);
    assert.equal(listedUnconfirmed.key_unconfirmed, true, 'resume list exposes key_unconfirmed after the grace period');
    assert.equal(JSON.stringify(listedUnconfirmed).includes(first.lease_key), false, 'the key never appears in views');
    const ownerRow = (await admin.query('select whimwren_private.work_claim_owner_row_v1(c) v from whimwren_private.work_claims_v1 c where claim_id=$1',
      [held.claim_id])).rows[0].v;
    assert.equal(ownerRow.key_unconfirmed, true, 'Owner page row exposes key_unconfirmed after the grace period');
    assert.equal('lease_key_hash' in ownerRow, false);

    // ---- 2. ack needs the current key and changes no lease state ----
    const beforeAck = await row(held.claim_id);
    rejected(await agent('claude', 'whimwren_work_renew_v1', { scope: 'global', action: 'ack_key', claim_id: held.claim_id }), 'work_claim_lease_key_required');
    rejected(await agent('claude', 'whimwren_work_renew_v1', { scope: 'global', action: 'ack_key', claim_id: held.claim_id,
      lease_key: `whimwren_lk_${hash()}` }), 'work_claim_lease_key_invalid');
    rejected(await agent('codex', 'whimwren_work_renew_v1', { scope: 'global', action: 'ack_key', claim_id: held.claim_id }), 'work_claim_not_holder');
    rejected(await agent('claude', 'whimwren_work_renew_v1', { scope: 'global', action: 'ack_key', claim_id: uuid(),
      lease_key: first.lease_key }), 'work_claim_not_found');
    const acked = committed(await agent('claude', 'whimwren_work_renew_v1', { scope: 'global', action: 'ack_key',
      claim_id: held.claim_id, lease_key: first.lease_key }));
    assert.equal(acked.claim.key_unconfirmed, false);
    assert.notEqual(acked.key_ack_at, null);
    assert.equal(acked.key_ack_epoch, acked.claim.execution_epoch);
    const afterAck = await row(held.claim_id);
    for (const field of ['lease_version', 'fence', 'renewals', 'lease_key_hash', 'progress_ref', 'expires_at', 'execution_epoch']) {
      assert.deepEqual(afterAck[field], beforeAck[field], `ack changes no ${field}`);
    }
    const ackReceipt = (await admin.query('select binding_id,metadata from public.whimwren_audit_receipts where id=$1',
      [acked.receipt_id])).rows[0];
    assert.deepEqual([ackReceipt.binding_id, ackReceipt.metadata.receipt_kind], [bindingIds.claude, 'WORK_CLAIM_KEY_ACKED']);
    const receiptText = JSON.stringify(ackReceipt.metadata);
    assert.equal(receiptText.includes(first.lease_key), false);
    assert.equal(receiptText.includes(beforeAck.lease_key_hash), false, 'no key hash in the ack receipt');
    // A second ack is idempotent: same confirmation time, still no state change.
    const again = committed(await agent('claude', 'whimwren_work_renew_v1', { scope: 'global', action: 'ack_key',
      claim_id: held.claim_id, lease_key: first.lease_key }));
    assert.equal(again.key_ack_at, acked.key_ack_at);
    // The confirmed claim still renews normally with fresh progress.
    const renewed = committed(await renew('claude', acked.claim, { lease_key: first.lease_key }));
    assert.equal(renewed.claim.key_unconfirmed, false);
    held = renewed.claim;

    // ---- 3. a rotated key (transfer returns a new key) starts unconfirmed again ----
    const moved = committed(await renew('codex', held, { lease_key: first.lease_key, holder_session_ref: 'session-codex' }));
    assert.equal(moved.transferred, true);
    assert.match(moved.lease_key, KEY);
    assert.notEqual(moved.lease_key, first.lease_key);
    held = moved.claim;
    const rotated = await row(held.claim_id);
    assert.equal(rotated.key_ack_at, null, 'a new key clears the old confirmation');
    assert.equal(rotated.key_ack_epoch, null);
    assert.equal(held.key_unconfirmed, false, 'a freshly rotated key gets its own grace period');
    await ageKey(held.claim_id);
    assert.equal((await active('codex')).find((c) => c.claim_id === held.claim_id).key_unconfirmed, true);
    // The old key is refused for ack; the new one confirms the new holder.
    rejected(await agent('codex', 'whimwren_work_renew_v1', { scope: 'global', action: 'ack_key', claim_id: held.claim_id,
      lease_key: first.lease_key }), 'work_claim_lease_key_invalid');
    rejected(await agent('claude', 'whimwren_work_renew_v1', { scope: 'global', action: 'ack_key', claim_id: held.claim_id }),
      'work_claim_not_holder');
    rejected(await agent('claude', 'whimwren_work_renew_v1', { scope: 'global', action: 'ack_key', claim_id: held.claim_id,
      lease_key: `whimwren_lk_${hash()}` }), 'work_claim_not_holder');
    const ack2 = committed(await agent('codex', 'whimwren_work_renew_v1', { scope: 'global', action: 'ack_key',
      claim_id: held.claim_id, lease_key: moved.lease_key }));
    assert.equal(ack2.claim.key_unconfirmed, false);
    assert.equal(JSON.stringify(ack2.claim).includes(moved.lease_key), false);
    // A claim without any key has nothing to confirm.
    const keylessTask = await createTask('keyless');
    const keyless = committed(await claim(keylessTask));
    await admin.query('update whimwren_private.work_claims_v1 set lease_key_hash=null where claim_id=$1', [keyless.claim.claim_id]);
    rejected(await agent('claude', 'whimwren_work_renew_v1', { scope: 'global', action: 'ack_key',
      claim_id: keyless.claim.claim_id, lease_key: keyless.lease_key }), 'work_claim_key_ack_unavailable');

    // ---- 4. shorten_lease: only the key holder, only shorter, no renewal spent, no epoch change ----
    const shortTask = await createTask('shorten lease');
    const started = committed(await claim(shortTask));
    const key = started.lease_key;
    let cur = started.claim;
    rejected(await agent('claude', 'whimwren_work_renew_v1', { scope: 'global', action: 'shorten_lease',
      claim_id: cur.claim_id, shorten_seconds: 600 }), 'work_claim_lease_key_required');
    rejected(await agent('claude', 'whimwren_work_renew_v1', { scope: 'global', action: 'shorten_lease',
      claim_id: cur.claim_id, shorten_seconds: 600, lease_key: `whimwren_lk_${hash()}` }), 'work_claim_lease_key_invalid');
    rejected(await agent('codex', 'whimwren_work_renew_v1', { scope: 'global', action: 'shorten_lease',
      claim_id: cur.claim_id, shorten_seconds: 600 }), 'work_claim_not_holder');
    await assert.rejects(() => agent('claude', 'whimwren_work_renew_v1', { scope: 'global', action: 'shorten_lease',
      claim_id: cur.claim_id, lease_key: key, shorten_seconds: 30 }), /work_claim_shorten_input_invalid/);
    const before = await row(cur.claim_id);
    const shortened = committed(await agent('claude', 'whimwren_work_renew_v1', { scope: 'global', action: 'shorten_lease',
      claim_id: cur.claim_id, lease_key: key, shorten_seconds: 600 }));
    assert.ok(Date.parse(shortened.claim.expires_at) < Date.parse(before.expires_at), 'expires_at moved earlier');
    assert.ok(Date.parse(shortened.claim.expires_at) > await serverMs() + 500000, 'close to now + shorten_seconds');
    const afterShort = await row(cur.claim_id);
    assert.equal(Number(afterShort.lease_version), Number(before.lease_version) + 1, 'shorten bumps lease_version');
    for (const field of ['fence', 'renewals', 'execution_epoch', 'progress_ref']) {
      assert.deepEqual(afterShort[field], before[field], `shorten changes no ${field}`);
    }
    const shortReceipt = (await admin.query('select binding_id,metadata from public.whimwren_audit_receipts where id=$1',
      [shortened.receipt_id])).rows[0];
    assert.deepEqual([shortReceipt.binding_id, shortReceipt.metadata.receipt_kind], [bindingIds.claude, 'WORK_CLAIM_LEASE_SHORTENED']);
    assert.equal(JSON.stringify(shortReceipt.metadata).includes(key), false);
    cur = shortened.claim;
    // A later target is refused; so is a target past the hard deadline.
    rejected(await agent('claude', 'whimwren_work_renew_v1', { scope: 'global', action: 'shorten_lease',
      claim_id: cur.claim_id, lease_key: key, shorten_seconds: 7200 }), 'work_claim_shorten_lease_not_shorter');
    // Another Binding that presents the current key is a key holder and may shorten (same proof as renew/release).
    const keyHolderShort = committed(await agent('codex', 'whimwren_work_renew_v1', { scope: 'global', action: 'shorten_lease',
      claim_id: cur.claim_id, lease_key: key, shorten_seconds: 300 }));
    assert.ok(Date.parse(keyHolderShort.claim.expires_at) < Date.parse(cur.expires_at));
    cur = keyHolderShort.claim;
    // The shortened lease still renews through the normal path to the regular 2 h lease.
    const regrown = committed(await renew('claude', cur, { lease_key: key }));
    assert.ok(Date.parse(regrown.claim.expires_at) > await serverMs() + 7000000, 'a normal renewal restores the 2 h lease');

    // ---- 5. a pending handover refuses both commands ----
    const pendingClaim = (await row(cur.claim_id));
    await admin.query('update whimwren_private.work_claims_v1 set execution_handover_pending=true where claim_id=$1', [cur.claim_id]);
    rejected(await agent('claude', 'whimwren_work_renew_v1', { scope: 'global', action: 'ack_key',
      claim_id: cur.claim_id, lease_key: key }), 'work_claim_handover_pending');
    rejected(await agent('claude', 'whimwren_work_renew_v1', { scope: 'global', action: 'shorten_lease',
      claim_id: cur.claim_id, lease_key: key, shorten_seconds: 600 }), 'work_claim_handover_pending');
    await admin.query('update whimwren_private.work_claims_v1 set execution_handover_pending=false where claim_id=$1', [cur.claim_id]);
    assert.equal(Number((await row(cur.claim_id)).execution_epoch), Number(pendingClaim.execution_epoch) + 1, 'pending handed over bumped epoch once');

    // ---- 6. a served open pull request refuses shortening (its queue place keeps the pin) ----
    const prTask = await createTask('shorten lease pr open');
    const prClaim = committed(await claim(prTask));
    const authorized = committed(await agent('claude', 'whimwren_work_renew_v1', { scope: 'global', action: 'authorize_head',
      claim_id: prClaim.claim.claim_id, fence: prClaim.claim.fence, lease_version: prClaim.claim.lease_version,
      lease_key: prClaim.lease_key, repository: 'fixture/key-ack-shorten', head_sha: 'a'.repeat(40),
      pr_number: 501, target_branch: 'main', idempotency_key: uuid() }));
    assert.deepEqual(authorized.claim.open_prs,
      [{ pr_ref: 'fixture/key-ack-shorten#501', status: 'unknown', covered: true, served: true }]);
    const pinned = await row(prClaim.claim.claim_id);
    assert.equal(pinned.expires_at.getTime(), pinned.hard_deadline_at.getTime(), 'authorize_head still pins to the hard deadline');
    const refused = rejected(await agent('claude', 'whimwren_work_renew_v1', { scope: 'global', action: 'shorten_lease',
      claim_id: prClaim.claim.claim_id, lease_key: prClaim.lease_key, shorten_seconds: 600 }), 'work_claim_shorten_lease_pr_open');
    assert.deepEqual(refused.open_prs.map((p) => [p.pr_ref, p.served]), [['fixture/key-ack-shorten#501', true]]);
    const afterRefused = await row(prClaim.claim.claim_id);
    assert.deepEqual([afterRefused.expires_at, afterRefused.lease_version], [pinned.expires_at, pinned.lease_version],
      'a refused shortening changes nothing');

    // ---- 7. helper functions stay private ----
    for (const role of ['anon', 'authenticated', 'service_role', 'whimwren_worker_gateway']) {
      const allowed = (await admin.query(`select bool_or(has_function_privilege($1,p.oid,'execute')) v
        from pg_proc p join pg_namespace n on n.oid=p.pronamespace
        where n.nspname='whimwren_private' and p.proname in ('work_claim_key_ack_v1','work_claim_shorten_lease_v1',
          'work_claim_key_unconfirmed_v1','work_claim_key_ack_grace_v1')`, [role])).rows[0].v;
      assert.notEqual(allowed, true, `${role} can execute a new helper`);
    }
    const publicAcl = (await admin.query(`select count(*) n from pg_proc p join pg_namespace n on n.oid=p.pronamespace
      cross join lateral aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
      where n.nspname='whimwren_private' and p.proname in ('work_claim_key_ack_v1','work_claim_shorten_lease_v1',
        'work_claim_key_unconfirmed_v1','work_claim_key_ack_grace_v1') and a.grantee=0`)).rows[0].n;
    assert.equal(Number(publicAcl), 0, 'PUBLIC cannot execute a new helper');
  } finally {
    for (const client of clients.reverse()) await client.end().catch(() => {});
    try { await stopCluster(server); } catch {}
    await removeTestDirectory(directory).catch(() => {});
  }
});
