// Regression for the production M2 qualification issuance failure: on a fresh
// isolated PostgreSQL with the full migration set, the real owner-request +
// Native confirm path, and the M2 normalizer templates (20270101180000), the
// issuer must COMMIT the three qualification artifacts instead of raising
// ACTOR_FREE_DOMAIN_TEMPLATE_SHAPE_REQUIRED (42501) from
// whimwren_private.model_domain_normalize_row_successor, which the worker
// flattens to M2_ISSUE_DATABASE_TRANSACTION_REJECTED.
import { EPHEMERAL_INITDB_FLAGS, EPHEMERAL_POSTGRES_FLAGS, removeTestDirectory, startCluster } from './cluster-cleanup.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { newCluster } from './pg-cluster-fixture.mjs';
import { allowRawTestBindings } from './raw-binding-grants-fixture.mjs';
import { GATEWAY_ROLE } from './worker-gateway-caller-fixture.mjs';

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(appRoot, '../..');
const testRoot = path.join(repoRoot, 'work', 'host-harness', 'model-m2-qualification-issue-db-repro');
const scope = 'project:0597aa60-9b98-4da6-a4ab-63d7705b632f';
const projectId = scope.slice(8);
const taskId = '1502fd80-8ff8-4adc-b4f5-da6d462f4f8a';
const decisionId = 'd256f10a-c5f7-4957-b1bf-9bd7462c1222';
const action = 'model.m2_qualification.issue';
const pin = '0ceb6352ce110a19932b6c1279d4a3ba549053c92bff77cc28942ee38b7f62e3';
const uuid = () => crypto.randomUUID();
const hash = () => crypto.randomBytes(32).toString('hex');

const issuerInput = {
  fixed_candidate_binding: {
    calibrator_revision: 'm2-ref-baseline-fixed-calibrator-v1',
    candidate_revision_sha256: pin,
    prompt_revision: 'm1-structured-generate-json-v1',
    schema_revision: 'DatasetSplit.v0.1',
    scorer_revision: 'm2-ref-baseline-fixed-scorer-v1',
    threshold_policy_revision: 'm2-ref-baseline-fixed-threshold-policy-v1',
    workflow_revision: 'm2-ref-baseline-qualification-workflow-v1',
  },
  idempotency_key: 'dsh-m2-issue-call-20270101-v1',
  permission_record_id: '86ab54cf-a9d1-426e-886c-c3379c86882f',
  profile_record_id: '7aa213d6-5946-455e-bec2-1fa599ff38d4',
  receipt_record_id: '24a2fd0f-9a3a-42af-bf4c-8e7088a568d5',
};

test('M2 qualification issue: issuer commits with the M2 normalizer templates', async () => {
  // Hold the complete migration byte set, exactly like the bootstrap test.
  const directory = path.join(appRoot, 'supabase/migrations');
  const names = (await fs.readdir(directory)).filter(n => n.endsWith('.sql')).sort();
  assert.ok(names.length > 190);
  const migrationBundle = [];
  for (const name of names) {
    const raw = await fs.readFile(path.join(directory, name));
    migrationBundle.push({ name, sql: raw.toString('utf8') });
  }

  await fs.mkdir(testRoot, { recursive: true });
  const runDirectory = await fs.mkdtemp(path.join(testRoot, 'whimwren-m2-repro-'));
  const databaseDir = path.join(runDirectory, 'database');
  const tempBefore = Object.fromEntries(['TEMP', 'TMP', 'TMPDIR'].map(k => [k, process.env[k]]));
  for (const key of ['TEMP', 'TMP', 'TMPDIR']) process.env[key] = runDirectory;
  const server = newCluster({
    databaseDir, user: 'postgres', password: hash(),
    persistent: true, createPostgresUser: false,
    initdbFlags: EPHEMERAL_INITDB_FLAGS,
    postgresFlags: [...EPHEMERAL_POSTGRES_FLAGS, '-c', 'listen_addresses=127.0.0.1'],
    onLog() {}, onError(message) { process.stderr.write(message + '\n'); },
  });
  let admin;
  try {
    await startCluster(server, { mark() {} });
    admin = server.getPgClient('postgres', '127.0.0.1');
    await admin.connect();
    await admin.query("set statement_timeout='60s'");
    await admin.query(`create role anon nologin; create role authenticated nologin;
      create role service_role nologin bypassrls; create role authenticator nologin noinherit;
      create schema auth; create schema extensions; create extension pgcrypto with schema extensions;
      create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz,banned_until timestamptz,deleted_at timestamptz);
      create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
      create function auth.jwt() returns jsonb language sql stable as $$select coalesce(nullif(current_setting('request.jwt.claims',true),''),'{}')::jsonb$$;
      grant usage on schema auth,extensions to anon,authenticated,service_role;
      grant execute on function auth.uid(),auth.jwt() to anon,authenticated,service_role;`);
    for (const entry of migrationBundle) {
      try { await admin.query(entry.sql); }
      catch (e) { throw new Error('Migration ' + entry.name + ': ' + e.message, { cause: e }); }
    }
    await allowRawTestBindings(admin);

    const userId = uuid(), token = hash();
    await admin.query("insert into auth.users(id,email,email_confirmed_at) values($1,'m2-repro@example.invalid',now())", [userId]);
    const bindingId = (await admin.query(`insert into public.whimwren_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys)
      values($1,'synthetic','M2 repro fixture',$2,array['context:read','context:write'],array['*']) returning id`, [userId, token])).rows[0].id;

    let faultTransaction = false;
    // The confirm token is bound to the issuing native session; both the issue
    // call and the grant call must present the same session id.
    const nativeSessionId = 'm2-repro-native-' + uuid();
    async function roleCall(role, sql, params) {
      const ownTransaction = !faultTransaction;
      if (ownTransaction) await admin.query('begin');
      try {
        if (role === GATEWAY_ROLE) {
          await admin.query("select set_config('request.jwt.claims',$1,true)", [JSON.stringify({ role: GATEWAY_ROLE })]);
        }
        if (role === 'authenticated') {
          await admin.query("select set_config('request.jwt.claim.sub',$1,true),set_config('request.jwt.claims',$2,true)",
            [userId, JSON.stringify({ sub: userId, role: 'authenticated', session_id: nativeSessionId, aal: 'aal1',
              // Fixed claim timestamp: the guard forbids a real clock in test code, and the value is never checked.
              amr: [{ method: 'password', timestamp: 1767225600 }] })]);
        }
        await admin.query('set local role ' + role);
        const result = await admin.query(sql, params);
        if (ownTransaction) await admin.query('commit'); else await admin.query('reset role');
        return result;
      } catch (error) {
        if (ownTransaction) await admin.query('rollback');
        throw error;
      }
    }
    const rpc = async (name, input, tk = token) =>
      (await roleCall(GATEWAY_ROLE, 'select public.' + name + '($1,$2) value', [tk, input])).rows[0].value;
    const native = async (name, input) =>
      (await roleCall('authenticated', 'select public.' + name + '($1) value', [input])).rows[0].value;

    // Project, task, adopted decision (exact id), all through the real M1 path.
    const project = await rpc('whimwren_project_mutate_v2', { operation: 'create', user_confirmed: true,
      recognition: { confidence: 1, reason: 'Synthetic Owner-requested Project fixture', source: 'v2_explicit_create', source_refs: [] },
      canonical_project_id: projectId, project_schema_version: 2, base_version: null, idempotency_key: uuid(),
      mutation: { name: 'Synthetic model fixture', progress_status: 'active', aliases: [] } });
    assert.equal(project.status, 'committed', JSON.stringify(project));
    await admin.query(`insert into public.whimwren_memories(id,user_id,title,content,scope,project_id,record_type,status,
      record_schema_version,lifecycle_status,canonical_scope,type_fields,relations,source_refs,authority,confidence_reason)
      values($1,$2,'M2 repro task','Ephemeral DB test only','project',$3,'task','active',1,'active',$4,
      '{"execution_bucket":"next"}','{}','{}','observed','DB fixture')`, [taskId, userId, projectId, scope]);
    const decision = await rpc('whimwren_record_mutate', { operation: 'create', id: decisionId, record_type: 'decision',
      record_schema_version: 1, lifecycle_status: 'active', scope, idempotency_key: uuid(), authority: 'user_explicit',
      user_confirmed: true, confidence_reason: 'Synthetic isolated DB fixture', source_refs: [], source_unavailable_reason: null,
      mutation: { title: 'Synthetic adopted decision fixture', content: 'No real dataset or model content',
        type_fields: { rationale: 'Fictional isolated M2 issue reproduction' }, relations: {} } });
    assert.equal(decision.status, 'committed', JSON.stringify(decision));
    const decisionFence = (await admin.query(
      'select whimwren_private.record_currentness_fence($1,$2::uuid,array[$3]) fence', [userId, decisionId, scope])).rows[0].fence;
    assert.equal(decisionFence, 'CURRENT', 'decision must be CURRENT before the issuer runs');

    // Owner request through the real agent path, then the real Native confirm path.
    const requested = await rpc('whimwren_owner_request_v1', { scope, action,
      resources: ['record:' + decisionId + '@1'], task_id: taskId,
      suggested_grant: { expires_seconds: 3600, max_uses: 1 },
      idempotency_key: 'm2-repro-request-' + uuid(), agent_note: 'Fictional isolated M2 issue reproduction' });
    assert.equal(requested.status, 'committed', JSON.stringify(requested));
    const issued = await native('whimwren_owner_grant_confirmation_issue_v1',
      { request_id: requested.request.request_id, choice: 'grant', expires_seconds: 3600, max_uses: 1, grantee: 'requester' });
    assert.equal(issued.status, 'issued', JSON.stringify(issued));
    const granted = await native('whimwren_owner_grant_v1',
      { confirmation_token: issued.confirmation_token, view_digest: issued.view_digest });
    assert.equal(granted.status, 'committed', JSON.stringify(granted));

    // Registration door check (issuer line 106).
    const doors = (await admin.query(
      "select doors from whimwren_private.owner_grant_actions where action=$1", [action])).rows[0].doors;
    assert.ok(doors.includes('model-domain-m2'), 'registration doors: ' + JSON.stringify(doors));

    // Call the issuer directly so the raw PG exception surfaces.
    let issuerResult = null, issuerError = null;
    try {
      issuerResult = (await roleCall(GATEWAY_ROLE,
        'select public.whimwren_model_m2_qualification_issue_candidate($1,$2) value', [token, issuerInput])).rows[0].value;
    } catch (error) {
      issuerError = { message: error.message, code: error.code, detail: error.detail ?? null };
    }
    console.log(JSON.stringify({ issuer_outcome: issuerError ? 'RAISED' : 'RETURNED',
      error: issuerError, result: issuerResult ? { status: issuerResult.status } : null }));
    assert.equal(issuerError, null, 'issuer must not raise: ' + JSON.stringify(issuerError));
    assert.equal(issuerResult.status, 'COMMITTED_NON_PRODUCTION_M2_QUALIFICATION_ARTIFACTS_ONLY');

    // All three artifacts exist at version 1 and the returned refs match them.
    for (const ref of [issuerResult.experiment_profile_ref, issuerResult.domain_authority_receipt_ref,
      issuerResult.data_permission_ref]) {
      const row = (await admin.query(
        'select version, lifecycle_status, content_hash, type_fields from public.whimwren_memories where user_id=$1 and id=$2',
        [userId, ref.id])).rows[0];
      assert.ok(row, 'M2 artifact record missing: ' + ref.id);
      assert.equal(Number(row.version), 1);
      assert.equal(String(row.version), String(ref.version));
      assert.equal(row.lifecycle_status, 'active');
      assert.equal(row.content_hash, ref.content_hash);
      assert.ok(row.type_fields.identity_binding, 'identity_binding missing on ' + ref.id);
    }
    assert.equal(issuerResult.canonical_receipt_ids.length, 3);
    assert.equal(issuerResult.canonical_event_ids.length, 3);
    const grantAfter = (await admin.query(
      'select uses, revoked_at from whimwren_private.owner_grants_v1 where user_id=$1', [userId])).rows[0];
    assert.equal(Number(grantAfter.uses), 1, 'the single Native use must be consumed');
    assert.equal(grantAfter.revoked_at, null);

    // Dump the fixture rows that explain the outcome, and evaluate every
    // approved_native conjunct (issuer lines 127-137) individually.
    const dump = (await admin.query(`select
      (select jsonb_agg(jsonb_build_object('id',t.id,'action',t.action,'consume_outcome',t.consume_outcome,
        'consumed_receipt_id',t.consumed_receipt_id,'session_id',t.session_id,'view_digest',t.view_digest,
        'native_choices',t.native_choices,'expires_at',t.expires_at,'consumed_at',t.consumed_at))
        from whimwren_private.native_confirmation_tokens t where t.user_id=$1) tokens,
      (select jsonb_agg(jsonb_build_object('id',g.id,'granted_session_id',g.granted_session_id,'expires_at',g.expires_at,
        'granted_at',g.granted_at,'max_uses',g.max_uses,'uses',g.uses,'revoked_at',g.revoked_at,'resources',g.resources,
        'task_id',g.task_id,'request_id',g.request_id,'token_id',g.token_id,'receipt_id',g.receipt_id))
        from whimwren_private.owner_grants_v1 g where g.user_id=$1) grants,
      (select jsonb_agg(jsonb_build_object('id',r.id,'operation',r.operation,'binding_id',r.binding_id,'metadata',r.metadata))
        from public.whimwren_audit_receipts r where r.user_id=$1 and r.operation='owner_grant') receipts`, [userId])).rows[0];
    console.log(JSON.stringify({ fixture_dump: dump }));

    const conjuncts = (await admin.query(`select
      t.action='owner_grant' c1, t.consume_outcome='committed' c2, t.consumed_at is not null c3,
      t.consumed_receipt_id=g.receipt_id c4, t.session_id is not null and t.session_id=g.granted_session_id c5,
      t.consumed_at<=t.expires_at c6, t.native_choices->>'action'=$2 c7, t.native_choices->>'task_id'=$3 c8,
      t.native_choices->>'grantee_binding_id'=$4::text c9, t.native_choices->>'max_uses'='1' c10,
      whimwren_private.m1_sha256(t.confirmation_view)=t.view_digest c11,
      extract(epoch from (g.expires_at-g.granted_at))=(t.native_choices->>'expires_seconds')::numeric c12,
      (select array_agg(v order by v) from jsonb_array_elements_text(t.native_choices->'resources') v)
        =array['record:'||$5::text||'@1'] c13,
      nr.operation='owner_grant' and nr.binding_id is null c14,
      nr.metadata->>'receipt_kind'='OWNER_GRANT_GIVEN' c15, nr.metadata->>'principal'='native_account_session' c16,
      nr.metadata->>'token_id'=t.id::text c17, nr.metadata->>'view_digest'=t.view_digest c18,
      nr.metadata->>'session_id'=t.session_id::text c19, nr.metadata->'choices'=t.native_choices c20
      from whimwren_private.native_confirmation_tokens t
      join whimwren_private.owner_grants_v1 g on g.token_id=t.id and g.user_id=t.user_id
      join public.whimwren_audit_receipts nr on nr.id=g.receipt_id and nr.user_id=t.user_id
      where t.user_id=$1`, [userId, action, taskId, bindingId, decisionId])).rows[0];
    console.log(JSON.stringify({ approved_native_conjuncts: conjuncts }));

    assert.ok(issuerResult, 'the issuer must commit');
  } finally {
    for (const [key, value] of Object.entries(tempBefore)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    if (admin) { try { await admin.end(); } catch { /* best effort */ } }
    const child = server.process;
    if (child) {
      let cleanup = false;
      try {
        const postmaster = (await fs.readFile(path.join(databaseDir, 'postmaster.pid'), 'utf8')).split(/\r?\n/)[0];
        if (Number(postmaster) === child.pid) {
          // Clock-free stop: server.stop() plus the child's exit event and flags prove the process is gone;
          // the entry bounds the whole command, so no timer is needed (the clock guard forbids one here).
          try { await server.stop(); } catch { /* stop may reject; the exit flags decide */ }
          if (child.exitCode === null && child.signalCode === null) await new Promise(resolve => child.once('exit', resolve));
          cleanup = child.exitCode !== null || child.signalCode !== null;
        }
      } catch { /* ownership errors never authorize a stop */ }
      if (cleanup) await removeTestDirectory(runDirectory);
      else console.error(JSON.stringify({ fixture_cleanup: 'NO_CLEANUP', directory: runDirectory }));
    }
  }
});
