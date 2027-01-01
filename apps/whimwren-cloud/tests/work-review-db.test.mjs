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
import { CI_SIGNATURES, setWorkerGatewayCaller, workerGatewayRpc, assertGatewayCloseoutBoundary } from './worker-gateway-caller-fixture.mjs';

// Independent review gate, batch 1 (Task 22c5a0ff; migration 20261231230000):
// review receipts, the admission-facing status, the Owner gate switch and
// void, and the two exact-head grant actions. Claims, PR bindings and head
// authorizations are built through the real record/claim/renew doors, as in
// work-claims-pr-task-binding-db.test.mjs; only the separation re-check moves
// a claim holder by direct update, standing in for a handover. The status
// helper calls the private status function directly (the verify wrapper is
// asserted separately below). Real isolated PostgreSQL, complete-repository
// migration shape only; no live API or credentials.

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const uuid = () => crypto.randomUUID();
const hash = () => crypto.randomBytes(32).toString('hex');
const repo = 'fixture/pr-task';
const CHECKED = ['diff_read', 'completion_criteria', 'tests_evidence'];
const human = (sub, epochSeconds) => ({ sub, role: 'authenticated', session_id: 'sess-review-gate-owner',
  aal: 'aal1', amr: [{ method: 'password', timestamp: epochSeconds }] });

test('work review: receipts, sticky fail, gate switch, void and exact-head grant actions',
  { timeout: 300000 }, async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'whimwren-work-review-'));
  const server = newCluster({ databaseDir: directory, user: 'postgres', password: hash(),
    persistent: false, initdbFlags: [...EPHEMERAL_INITDB_FLAGS], postgresFlags: [...EPHEMERAL_POSTGRES_FLAGS],
    onLog() {}, onError(message) { process.stderr.write(message + '\n'); } });
  const clients = [];
  try {
    await startCluster(server);
    const admin = server.getPgClient(); clients.push(admin); await admin.connect();
    await admin.query(`create role anon nologin; create role authenticated nologin;
      create role service_role nologin bypassrls; create role authenticator nologin noinherit;
      create schema auth; create schema extensions; create extension pgcrypto with schema extensions;
      create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz,banned_until timestamptz,deleted_at timestamptz);
      create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
      create function auth.jwt() returns jsonb language sql stable as $$select coalesce(nullif(current_setting('request.jwt.claims',true),''),'{}')::jsonb$$;
      grant usage on schema auth,extensions to anon,authenticated,service_role;
      grant execute on function auth.uid(),auth.jwt() to anon,authenticated,service_role;`);
    for (const name of (await fs.readdir(path.join(root, 'supabase/migrations')))
      .filter(n => n.endsWith('.sql')).sort()) {
      try { await admin.query(await fs.readFile(path.join(root, 'supabase/migrations', name), 'utf8')); }
      catch (error) { throw new Error(`Migration ${name}: ${error.message}`, { cause: error }); }
    }
    await allowRawTestBindings(admin);
    await allowTestIssuerCredentials(admin);
    await assertGatewayCloseoutBoundary(admin);

    const owner = uuid();
    await admin.query(`insert into auth.users(id,email,email_confirmed_at)
      values($1,'review-gate@example.invalid',now())`, [owner]);
    const tokens = {}, ids = {};
    for (const [name, scopes] of [['holder', ['context:read', 'context:write']],
      ['reviewer', ['context:read', 'context:write']], ['reviewer2', ['context:read', 'context:write']],
      ['ci', ['context:read']]]) {
      tokens[name] = hash();
      ids[name] = (await admin.query(`insert into public.whimwren_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys)
        values($1,'synthetic',$2,$3,$4,array['*']) returning id`, [owner, name, tokens[name], scopes])).rows[0].id;
    }
    const roleReceipt = (await admin.query(`insert into public.whimwren_audit_receipts(user_id,binding_id,context_key,operation,object_type,object_id,version,metadata)
      values($1,$2,'global','binding_role_set','binding_role','ci-admission',1,'{}'::jsonb) returning id`,
      [owner, ids.ci])).rows[0].id;
    await admin.query(`insert into whimwren_private.binding_roles_v1(user_id,binding_id,role,granted_at,granted_receipt_id)
      values($1,$2,'ci-admission',now(),$3)`, [owner, ids.ci, roleReceipt]);

    const anon = server.getPgClient(), gateway = server.getPgClient(), page = server.getPgClient();
    for (const client of [anon, gateway, page]) { clients.push(client); await client.connect(); }
    await anon.query('set role anon');
    await setWorkerGatewayCaller(gateway);
    await page.query('set role authenticated');
    // CI doors run as anon, the review doors as the Worker gateway, the rest
    // through the gateway fixture (its signature list has no review doors yet).
    const agent = async (who, name, input) => CI_SIGNATURES.includes(name + '(text,jsonb)')
      ? (await anon.query(`select public.${name}($1,$2) v`, [tokens[who], input])).rows[0].v
      : name.startsWith('whimwren_work_review_')
        ? (await gateway.query(`select public.${name}($1,$2) v`, [tokens[who], input])).rows[0].v
        : workerGatewayRpc(gateway, name, tokens[who], input);
    const native = async (name, input) => {
      await page.query("select set_config('request.jwt.claim.sub',$1,false),set_config('request.jwt.claims',$2,false)",
        [owner, JSON.stringify(human(owner,
        (await admin.query('select extract(epoch from clock_timestamp())::bigint s')).rows[0].s))]);
      return (await page.query(`select public.${name}($1) v`, [input])).rows[0].v;
    };
    const committed = r => { assert.equal(r.status, 'committed', JSON.stringify(r)); return r; };
    const status = async (claimId, pr, head, base = 'main') =>
      (await admin.query('select whimwren_private.work_review_status_v1($1,$2,$3,$4,$5,$6) v',
        [owner, claimId, repo, pr, head, base])).rows[0].v;
    const findings = (pr, verdict) => `FINDINGS-MARKER-${pr}-${verdict}-` + 'x'.repeat(220);
    const submit = (who, pr, head, verdict, extra = {}) => agent(who, 'whimwren_work_review_submit_v1', {
      repository: repo, pr_number: pr, head_sha: head, base_ref: 'main', verdict,
      findings_summary: findings(pr, verdict), checked: CHECKED, idempotency_key: uuid(), ...extra });
    const read = (who, pr) => agent(who, 'whimwren_work_review_read_v1', { repository: repo, pr_number: pr });
    const makeClaim = async (pr, head) => {
      const taskId = committed(await agent('holder', 'whimwren_record_mutate', {
        operation: 'create', record_type: 'task', record_schema_version: 1, lifecycle_status: 'active',
        scope: 'global', idempotency_key: uuid(), authority: 'observed',
        confidence_reason: 'work review fixture', source_refs: [], source_unavailable_reason: 'fixture',
        mutation: { title: uuid(), content: 'fixture', type_fields: { execution_bucket: 'next' }, relations: {} },
      })).target_refs[0].id;
      const claim = committed(await agent('holder', 'whimwren_work_claim_v1', {
        task_id: taskId, scope: 'global', write_set: [`fixture/${taskId}/**`],
        holder_label: 'work review fixture', holder_session_ref: uuid(), idempotency_key: uuid() }));
      const authorize = async nextHead => {
        const done = committed(await agent('holder', 'whimwren_work_renew_v1', {
          scope: 'global', action: 'authorize_head', claim_id: claim.claim.claim_id,
          fence: claim.claim.fence, lease_version: claim.claim.lease_version, lease_key: claim.lease_key,
          repository: repo, head_sha: nextHead, target_branch: 'main', pr_number: pr, idempotency_key: uuid() }));
        if (done.claim?.lease_version) claim.claim.lease_version = done.claim.lease_version;
        if (done.claim?.fence) claim.claim.fence = done.claim.fence;
        return done;
      };
      await authorize(head);
      return { taskId, claimId: claim.claim.claim_id, fence: claim.claim.fence, authorize };
    };
    // The admission flow resolves the PR claim first, then verifies the head.
    const verify = async (claim, pr, head) => {
      await agent('ci', 'whimwren_work_verify_v1', { action: 'resolve_pr_claim',
        pr_ref: `${repo}#${pr}`, head_sha: head, base_sha: 'b'.repeat(40), target_branch: 'main' });
      return agent('ci', 'whimwren_work_verify_v1', {
        scope: 'global', claim_id: claim.claimId, fence: claim.fence, pr_ref: `${repo}#${pr}`, head_sha: head,
        base_sha: 'b'.repeat(40), target_branch: 'main', changed_paths: [`fixture/${claim.taskId}/source.mjs`] });
    };

    // --- Submit refusals, then a pass on PR 1. ---
    const h1 = '1'.repeat(40), h2 = '2'.repeat(40);
    assert.deepEqual(await submit('reviewer', 999, h1, 'pass'),
      { status: 'rejected', code: 'review_no_claim' }, 'no claim bound to the PR');
    const one = await makeClaim(1, h1);
    assert.deepEqual(await submit('holder', 1, h1, 'pass'),
      { status: 'rejected', code: 'review_same_binding' }, 'the holder cannot review their own head');
    assert.deepEqual(await submit('reviewer', 1, h1, 'pass', { checked: ['diff_read'] }),
      { status: 'rejected', code: 'review_checked_incomplete' });
    assert.deepEqual(await submit('reviewer', 1, 'f'.repeat(40), 'pass'),
      { status: 'rejected', code: 'review_head_not_authorized' }, 'no receipt for a head nobody authorized');
    assert.equal((await status(one.claimId, 1, h1)).verdict, 'required');
    let verified = await verify(one, 1, h1);
    assert.equal(verified.verdict, 'ADMITTED', JSON.stringify(verified));
    assert.deepEqual([verified.independent_review.gate, verified.independent_review.effective_gate,
      verified.independent_review.verdict, verified.independent_review.receipt_seq],
      ['off', 'off', 'required', null], 'the default verify payload carries the review status');
    const passKey = uuid();
    const passed = await submit('reviewer', 1, h1, 'pass', { idempotency_key: passKey });
    assert.equal(passed.status, 'submitted', JSON.stringify(passed));
    assert.equal(passed.replayed, false);
    assert.equal(passed.receipt.reviewer_label, 'reviewer (synthetic)', 'the label is server-derived');
    assert.equal(passed.receipt.claim_id, one.claimId, 'the claim is resolved by the server');
    const replay = await submit('reviewer', 1, h1, 'pass', { idempotency_key: passKey });
    assert.deepEqual([replay.status, replay.replayed, replay.receipt.receipt_seq],
      ['submitted', true, passed.receipt.receipt_seq], 'an idempotent replay writes no new row');
    assert.equal((await admin.query(`select count(*)::int n from whimwren_private.work_review_receipts_v1
      where user_id=$1 and pr_number=1`, [owner])).rows[0].n, 1);
    assert.deepEqual([(await status(one.claimId, 1, h1)).verdict,
      (await status(one.claimId, 1, h1)).receipt_seq], ['passed', passed.receipt.receipt_seq]);
    verified = await verify(one, 1, h1);
    assert.deepEqual([verified.independent_review.verdict, verified.independent_review.receipt_seq,
      verified.independent_review.reviewer_label], ['passed', passed.receipt.receipt_seq, 'reviewer (synthetic)']);
    assert.ok(!JSON.stringify(verified).includes('FINDINGS-MARKER'), 'findings never enter the verify payload');

    // --- Read: full text for holder and reviewer, summary for everyone else. ---
    assert.ok((await read('holder', 1)).receipts[0].findings_summary.includes('FINDINGS-MARKER-1-pass'));
    assert.ok((await read('reviewer', 1)).receipts[0].findings_summary.includes('FINDINGS-MARKER-1-pass'));
    assert.ok(!('findings_summary' in (await read('reviewer2', 1)).receipts[0]),
      'another Binding reads a summary without findings');

    // --- A new head makes the pass stale until it is reviewed itself. ---
    await one.authorize(h2);
    const stale = await status(one.claimId, 1, h2);
    assert.deepEqual([stale.verdict, stale.reviewed_head], ['stale', h1.slice(0, 7)]);
    assert.equal((await status(one.claimId, 1, h1)).verdict, 'passed');
    await submit('reviewer', 1, h2, 'pass');
    assert.equal((await status(one.claimId, 1, h2)).verdict, 'passed');

    // --- Separation is re-checked when the status is read: handing the claim
    // to the reviewer (direct update standing in for a handover) voids the
    // receipt's effect without deleting it. ---
    await admin.query('update whimwren_private.work_claims_v1 set holder_binding_id=$1 where claim_id=$2',
      [ids.reviewer, one.claimId]);
    assert.equal((await status(one.claimId, 1, h2)).verdict, 'required',
      'a receipt whose reviewer became the holder stops counting');
    await admin.query('update whimwren_private.work_claims_v1 set holder_binding_id=$1 where claim_id=$2',
      [ids.holder, one.claimId]);
    assert.equal((await status(one.claimId, 1, h2)).verdict, 'passed');

    // --- Fail is sticky on PR 2: another pass does not clear it, the same
    // reviewer's later pass does. ---
    const h3 = '3'.repeat(40);
    const two = await makeClaim(2, h3);
    const failed = await submit('reviewer', 2, h3, 'fail', { checked: [] });
    assert.equal(failed.status, 'submitted', JSON.stringify(failed));
    assert.deepEqual([(await status(two.claimId, 2, h3)).verdict,
      (await status(two.claimId, 2, h3)).receipt_seq], ['failed', failed.receipt.receipt_seq]);
    await submit('reviewer2', 2, h3, 'pass');
    assert.deepEqual([(await status(two.claimId, 2, h3)).verdict,
      (await status(two.claimId, 2, h3)).receipt_seq], ['failed', failed.receipt.receipt_seq],
      "another reviewer's pass does not clear a fail");
    await submit('reviewer', 2, h3, 'pass');
    assert.equal((await status(two.claimId, 2, h3)).verdict, 'passed',
      "the failing reviewer's own later verdict clears it");

    // --- Conditional pass, required and unverifiable. ---
    const h4 = '4'.repeat(40);
    const three = await makeClaim(3, h4);
    await submit('reviewer', 3, h4, 'conditional_pass');
    assert.equal((await status(three.claimId, 3, h4)).verdict, 'conditional_pass');
    const h5 = '5'.repeat(40);
    const four = await makeClaim(4, h5);
    assert.equal((await status(four.claimId, 4, h5)).verdict, 'required');
    assert.equal((await status(uuid(), 4, h5)).verdict, 'unverifiable', 'an unknown claim cannot be verified');
    assert.equal((await status(four.claimId, 4, 'not-a-sha')).verdict, 'unverifiable');

    // --- Owner void on PR 5: the only exit when a fail sticks. ---
    const h6 = '6'.repeat(40);
    const five = await makeClaim(5, h6);
    const stuck = await submit('reviewer', 5, h6, 'fail', { checked: [] });
    assert.equal((await status(five.claimId, 5, h6)).verdict, 'failed');
    const voided = await native('whimwren_work_review_void_v1',
      { receipt_seq: stuck.receipt.receipt_seq, reason: 'reviewer is gone' });
    assert.deepEqual([voided.status, voided.changed], ['committed', true], JSON.stringify(voided));
    assert.equal((await status(five.claimId, 5, h6)).verdict, 'required', 'a voided fail no longer counts');
    assert.equal((await native('whimwren_work_review_void_v1',
      { receipt_seq: stuck.receipt.receipt_seq, reason: 'again' })).changed, false);
    assert.deepEqual(await native('whimwren_work_review_void_v1', { receipt_seq: 999999, reason: 'none' }),
      { status: 'rejected', error_code: 'work_review_receipt_not_found' });
    const voidRead = (await read('holder', 5)).receipts[0];
    assert.ok(voidRead.voided_at && voidRead.void_reason === 'reviewer is gone', 'the void stays visible');

    // --- The gate switch: default off, CAS, and the section-8 downgrade. ---
    const gate = await native('whimwren_independent_review_gate_v1', {});
    assert.deepEqual([gate.status, gate.gate, gate.effective_gate, gate.version, gate.default],
      ['ok', 'off', 'off', 0, true], 'the gate defaults off and reading creates nothing');
    const warn = await native('whimwren_independent_review_gate_set_v1', { mode: 'warn', base_version: 0 });
    assert.deepEqual([warn.status, warn.changed, warn.gate, warn.effective_gate, warn.version],
      ['committed', true, 'warn', 'warn', 1]);
    const conflict = await native('whimwren_independent_review_gate_set_v1', { mode: 'enforce', base_version: 0 });
    assert.deepEqual([conflict.status, conflict.error_code, conflict.current.gate],
      ['rejected', 'independent_review_gate_version_conflict', 'warn'], 'a stale base version is refused');
    const enforce = await native('whimwren_independent_review_gate_set_v1', { mode: 'enforce', base_version: 1 });
    assert.deepEqual([enforce.gate, enforce.effective_gate, enforce.version], ['enforce', 'enforce', 2]);
    committed(await native('whimwren_independent_review_setting_set_v1', { enabled: false, base_version: 0 }));
    const downgraded = await native('whimwren_independent_review_gate_v1', {});
    assert.deepEqual([downgraded.gate, downgraded.effective_gate], ['enforce', 'warn'],
      'section 8 off drops an enforce gate to warn');
    assert.deepEqual([(await status(four.claimId, 4, h5)).gate,
      (await status(four.claimId, 4, h5)).effective_gate], ['enforce', 'warn']);
    committed(await native('whimwren_independent_review_setting_set_v1', { enabled: true, base_version: 1 }));
    assert.equal((await native('whimwren_independent_review_gate_v1', {})).effective_gate, 'enforce');
    assert.equal((await native('whimwren_independent_review_gate_set_v1',
      { mode: 'off', base_version: 2 })).gate, 'off');

    // --- The two grant actions: registered auto-approvable, door-only for
    // agents, auto-approved through the admission door while the switch is on,
    // and a protected-change grant never covers a waiver. ---
    const actions = (await admin.query(`select action,auto_approvable,doors
      from whimwren_private.owner_grant_actions
      where action in ('repo.pr_size_exception','repo.independent_review_waiver') order by action`)).rows;
    assert.deepEqual(actions.map(a => [a.action, a.auto_approvable, a.doors]),
      [['repo.independent_review_waiver', true, ['ci-admission']],
       ['repo.pr_size_exception', true, ['ci-admission']]]);
    for (const action of ['repo.pr_size_exception', 'repo.independent_review_waiver']) {
      await assert.rejects(() => agent('holder', 'whimwren_owner_request_v1',
        { action, resources: [`repo:${repo}/${h1}`], idempotency_key: uuid() }),
        /owner_request_action_door_only/, action + ' cannot be asked for by an agent');
    }
    const door = (action, head) => agent('ci', 'whimwren_owner_grant_admission_door_v1',
      { action, resources: [`repo:${repo}/${head}`], note: `${repo}#1 @ ${head.slice(0, 7)}` });
    for (const [action, head] of [['repo.independent_review_waiver', h1], ['repo.pr_size_exception', h2]]) {
      const admitted = await door(action, head);
      assert.deepEqual([admitted.status, admitted.admitted, admitted.auto_approved],
        ['ok', true, true], action + ' is auto-approved through the door');
    }
    const waiverGrant = (await admin.query(`select max_uses,grantee_binding_id,
        expires_at<=granted_at+interval '24 hours' within_day
      from whimwren_private.owner_grants_v1 where action='repo.independent_review_waiver'`)).rows;
    assert.deepEqual(waiverGrant.map(g => [g.max_uses, g.grantee_binding_id, g.within_day]),
      [[1, ids.ci, true]], 'the waiver grant is once, to the requesting Binding, within a day');
    assert.equal((await door('repo.protected_change', h3)).admitted, true);
    const setSwitch = async enabled => committed(await native('whimwren_owner_auto_approve_set_v1',
      { enabled, base_version: (await native('whimwren_owner_grants_list_v1', {})).auto_approve.version }));
    await setSwitch(false);
    const notWaived = await door('repo.independent_review_waiver', h3);
    assert.deepEqual([notWaived.admitted, notWaived.owner_request.status, notWaived.owner_request.action],
      [false, 'pending', 'repo.independent_review_waiver'],
      'a protected-change grant for the same head does not cover the waiver');
    assert.equal((await door('repo.protected_change', h3)).admitted, true,
      'the protected-change grant itself still admits its own item');
    await setSwitch(true);

    await assertGatewayCloseoutBoundary(admin);
  } finally {
    for (const client of clients.reverse()) await client.end().catch(() => {});
    await stopCluster(server);
    await removeTestDirectory(directory);
  }
});
