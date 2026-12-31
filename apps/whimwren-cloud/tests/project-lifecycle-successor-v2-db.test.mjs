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
import { AUTHORIZATION_SUCCESSOR_MIGRATIONS, CLOSEOUT_MIGRATION, assertAuthorizationSuccessorBoundary,
  assertGatewayCloseoutBoundary, snapshotAuthorizationCallerBoundary, snapshotCallerCatalog, withRetiredWorkerStandIns, workerGatewayRpc } from './worker-gateway-caller-fixture.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const migration = '20260924120000_project_lifecycle_successor_v2.sql';
const currentnessMigration = '20260924121000_project_lifecycle_successor_v2_frontier_invalidation.sql';
const issuerMigration = '20261009070001_issuer_identity_credentials_v1.sql';
const gatewayMigration = '20261009070002_worker_gateway_transition_v1.sql';
const storageMasterMigration = '20261011035952_storage_master_control_v1.sql';
const storageReconnectRetryMigration = '20261011101500_storage_reconnect_retry_v1.sql';
const storageReconnectRefreshMigration = '20261012033722_storage_reconnect_refresh_default_v1.sql';
const storageConflictMigration = '20261016040000_storage_conflict_isolation_v1.sql';
const storageAutomaticReconcileMigration = '20261016090000_storage_automatic_reconcile_v1.sql';
const storageRegistrationRecoveryMigration = '20261016133429_storage_registration_recovery_v1.sql';
const storageSemanticRecoveryMigration = '20261017043050_storage_semantic_recovery_v1.sql';
const storageRecoveryCoverageMigration = '20261017053535_storage_recovery_coverage_v1.sql';
const storageRecoveryReaderMigration = '20261017060438_storage_recovery_read_connection_v1.sql';
const storageRecoveryNativeMigration = '20261017063317_storage_recovery_native_coverage_v1.sql';
const storageLegacyDirectoryMigration = '20261017074657_storage_legacy_directory_recovery_v1.sql';
const storageCurrentRegistrationMigration = '20261017102500_storage_registration_reconcile_v1.sql';
const imprintBulkMigration = '20261017121706_imprint_bulk_backfill_v1.sql';
const storageLegacyCreateMigration = '20261017131000_storage_legacy_create_adoption_v1.sql';
const storageDirectoryCurrentRegistrationMigration = '20261017160500_storage_directory_current_registration_v2.sql';
const imprintClassifierScanMigration = '20261017142000_imprint_classifier_scan_v1.sql';
const storageDemandRenewalMigrations = [
  '20261012103238_storage_demand_refresh_prepare_v1.sql',
  '20261012113128_storage_demand_refresh_runtime_v1.sql',
];
// This scenario reconstructs the lifecycle transition before handover support.
// Defer the exact migration family until the historical lifecycle assertions
// and gateway/storage prerequisites below have been replayed. The final
// subtest installs the whole family, including the observation successor,
// and checks the unchanged caller grants.
const workClaimHandoverMigration = '20261011131755_work_claim_handover_execution_v1.sql';
const workClaimHandoverMigrations = [
  workClaimHandoverMigration,
  '20261012114500_work_claim_handover_legacy_drain_v1.sql',
  '20261017215600_work_verify_shared_observation_v1.sql',
];
// Freeze the historical scenario before CI admission started patching the
// deferred handover definitions. Replay every migration from this boundary
// only after all historical gateway/storage/hash assertions, so new successors
// join the final timestamp-ordered replay instead of leaking into the past.
const handoverSuccessorStart = '20261023010000_ci_admission_handover_v1.sql';
const storageOwnerLifecycleMigrations = [
  '20261010055701_storage_owner_lifecycle_v1.sql',
  '20261010150000_storage_owner_root_trash_scope_v2.sql',
];
const gatewayProbeMigrations = [
  '20261009160000_worker_gateway_request_context_probe_v1.sql',
  '20261009160100_close_worker_gateway_request_context_probe_v1.sql',
];
const uuid = () => crypto.randomUUID();
const hash = () => crypto.randomBytes(32).toString('hex');


test('Project Lifecycle v2 deterministically disposes legacy rows and preserves authorization/currentness', { timeout: 180000 }, async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'whimwren-project-v2-'));
  const server = newCluster({
    databaseDir: directory, user: 'postgres', password: hash(), 
    persistent: true, initdbFlags: [...EPHEMERAL_INITDB_FLAGS], postgresFlags: [...EPHEMERAL_POSTGRES_FLAGS],
    onLog() {}, onError(message) { process.stderr.write(`${message}\n`); },
  });
  const clients = [];
  try {
    await startCluster(server);
    const admin = server.getPgClient(); clients.push(admin); await admin.connect();
    t.diagnostic('actual local PostgreSQL '+(await admin.query('show server_version')).rows[0].server_version);
    const appliedMigrations=new Set();
    const applyMigration=async name=>{
      await admin.query(await fs.readFile(path.join(root,'supabase/migrations',name),'utf8'));
      appliedMigrations.add(name);
    };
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
    const migrationNames = (await fs.readdir(path.join(root, 'supabase/migrations')))
      .filter((name) => name.endsWith('.sql')).sort();
    const handoverSuccessorMigrations=migrationNames.filter(name=>name>=handoverSuccessorStart);
    assert.equal(handoverSuccessorMigrations[0],handoverSuccessorStart,'the exact historical boundary is present');
    for (const name of migrationNames.filter((name) =>
      name !== CLOSEOUT_MIGRATION && name !== storageMasterMigration && name !== storageReconnectRetryMigration && name !== storageReconnectRefreshMigration && name !== storageConflictMigration && name !== storageAutomaticReconcileMigration && name !== storageRegistrationRecoveryMigration && name !== storageSemanticRecoveryMigration && name !== storageRecoveryCoverageMigration && name !== storageRecoveryReaderMigration && name !== storageRecoveryNativeMigration && !workClaimHandoverMigrations.includes(name) && !handoverSuccessorMigrations.includes(name) && name !== migration && name !== currentnessMigration && name !== issuerMigration && name !== gatewayMigration && !storageOwnerLifecycleMigrations.includes(name) &&
      name !== storageLegacyDirectoryMigration && name !== storageCurrentRegistrationMigration && name !== imprintBulkMigration && name !== storageLegacyCreateMigration && name !== storageDirectoryCurrentRegistrationMigration && name !== imprintClassifierScanMigration && !gatewayProbeMigrations.includes(name) && !storageDemandRenewalMigrations.includes(name) && !AUTHORIZATION_SUCCESSOR_MIGRATIONS.includes(name))) {
      try { await applyMigration(name); }
      catch (error) { throw new Error(`Migration ${name}: ${error.message}`, { cause: error }); }
    }
    await allowRawTestBindings(admin);

    const userId = uuid();
    const confirmedId = uuid();
    const mentionedId = uuid();
    const evidenceOnlyId = uuid();
    await admin.query("insert into auth.users(id,email,email_confirmed_at) values($1,'project-v2@example.invalid',now())", [userId]);
    await admin.query(`insert into public.whimwren_projects
      (id,user_id,name,normalized_name,context_key,certainty_status,confirmed_at,confidence)
      values($1::uuid,$4::uuid,'Confirmed',whimwren_private.normalize_project_name('Confirmed'),'project:'||$1::text,'confirmed',now(),1),
            ($2::uuid,$4::uuid,'Confirmed mention',whimwren_private.normalize_project_name('Confirmed mention'),'project:'||$2::text,'unconfirmed',null,0.7),
            ($3::uuid,$4::uuid,'Mention only',whimwren_private.normalize_project_name('Mention only'),'project:'||$3::text,'unconfirmed',null,0.4)`,
    [confirmedId, mentionedId, evidenceOnlyId, userId]);
    await admin.query(`insert into public.whimwren_project_mentions
      (user_id,project_id,intent,evidence_summary,confidence,source_ref,idempotency_key)
      values($1,$2,'confirmed','Owner said this is a Project',0.9,'fixture','confirmed-mention-v2'),
            ($1,$3,'possible','Possible mention only',0.4,'fixture','possible-mention-v2')`,
    [userId, mentionedId, evidenceOnlyId]);

    const preflight = (await admin.query(await fs.readFile(
      path.join(root, 'supabase/preflight/project_lifecycle_v2_inventory.sql'), 'utf8'))).rows;
    const priorFrontierState = (await admin.query(`select coalesce(max(invalidation_revision),0) as revision,
        coalesce(max(resolved_through_revision),0) as resolved
      from whimwren_private.projection_invalidation_heads where user_id=$1 and target_scope='global'
        and projection_key='global.priority_frontier'`, [userId])).rows[0];
    const priorFrontierRevision = Number(priorFrontierState.revision);
    const priorFrontierResolved = Number(priorFrontierState.resolved);
    await applyMigration(migration);
    await applyMigration(currentnessMigration);
    // In production these two ran long before 20261008210000_credential_verifier_v1.sql, which rewrites the
    // functions they create to compare Binding verifiers; replay it here so the order matches.
    await applyMigration('20261008210000_credential_verifier_v1.sql');
    // 2b wraps issuer-authenticated functions only after their strict 2a Binding-verifier
    // rewrite. Deferring it preserves that historical assertion before installing wrappers.
    await applyMigration(issuerMigration);
    // C1 requires the complete real RPC surface, including whimwren_canonical_export_v2 created by
    // the deferred lifecycle cutover. Apply it after those targets, the verifier replay and 2b; only
    // this legacy-row fixture defers them, while production uses normal timestamp order.
    await applyMigration(gatewayMigration);
    // Apply the probe opening and mandatory cleanup after their gateway role,
    // following the same deferred prerequisite sequence as this historical fixture.
    for (const name of gatewayProbeMigrations) {
      await applyMigration(name);
    }
    // Native storage lifecycle uses the 2b issuer resolver and extends its RPC
    // inventory. Install it after that exact historical inventory cutover,
    // matching production, rather than replaying future functions before 2b.
    // The V2 successor upgrades this exact Native function, so both must follow
    // the deferred prerequisites in their original timestamp order.
    for (const name of storageOwnerLifecycleMigrations) {
      await applyMigration(name);
    }

    await t.test('deferred Native lifecycle includes its V2 successor with authenticated-only ACL and exact GW80', async () => {
      const signature = 'public.whimwren_storage_owner_lifecycle_v1(text,jsonb)';
      const native = (await admin.query(`select pg_get_userbyid(proowner) as owner,prosecdef,proconfig,
        encode(sha256(convert_to(prosrc,'UTF8')),'hex') as source_hash
        from pg_proc where oid=$1::regprocedure`, [signature])).rows[0];
      assert.equal(native.source_hash, 'a6eb23ee9c69dae6e1f0ac709587f2b46f675478a326b30f2b3a909bf8170017');
      assert.equal(native.owner, 'postgres');
      assert.equal(native.prosecdef, true);
      assert.deepEqual(native.proconfig, ['search_path=""']);
      for (const role of ['anon', 'authenticated', 'service_role', 'whimwren_worker_gateway']) {
        assert.equal((await admin.query("select has_function_privilege($1,$2,'EXECUTE') as allowed", [role, signature])).rows[0].allowed,
          role === 'authenticated', role);
      }
      assert.equal((await admin.query(`select count(*)::int as count from pg_proc
        where pronamespace='public'::regnamespace and has_function_privilege('whimwren_worker_gateway',oid,'EXECUTE')`)).rows[0].count, 80);
    });

    await t.test('cutover advances and enqueues the dedicated Frontier currentness revision', async () => {
      const state = (await admin.query(`select h.invalidation_revision,h.resolved_through_revision,
        h.latest_source_ref,j.target_invalidation_revision,j.status
        from whimwren_private.projection_invalidation_heads h
        join whimwren_private.projection_refresh_jobs j using(user_id,target_scope,projection_key)
        where h.user_id=$1 and h.target_scope='global'
          and h.projection_key='global.priority_frontier'`, [userId])).rows[0];
      assert.equal(Number(state.invalidation_revision), priorFrontierRevision + 1);
      assert.equal(Number(state.resolved_through_revision), priorFrontierResolved);
      assert.equal(Number(state.target_invalidation_revision), priorFrontierRevision + 1);
      assert.equal(state.status, 'queued');
      assert.deepEqual(state.latest_source_ref, {
        id: 'migration:20260924121000', kind: 'project_lifecycle_v2_cutover', scope: 'global',
      });
    });

    await t.test('legacy rows receive one immutable, deterministic disposition without bulk promotion', async () => {
      const rows = (await admin.query(`select project_id,disposition,disposition_reason,recognition_source,
        recognition_confidence,source_refs,basis
        from whimwren_private.project_lifecycle_v2_dispositions where user_id=$1 order by project_id`, [userId])).rows;
      const byId = Object.fromEntries(rows.map((row) => [row.project_id, row]));
      const proposed = Object.fromEntries(preflight.map((row) => [row.project_id, row]));
      assert.equal(byId[confirmedId].disposition, 'recognized_project');
      assert.equal(byId[confirmedId].recognition_source, 'v1_confirmed');
      assert.equal(byId[mentionedId].disposition, 'recognized_project');
      assert.equal(byId[mentionedId].recognition_source, 'confirmed_mention');
      assert.equal(byId[evidenceOnlyId].disposition, 'evidence_only');
      assert.equal(byId[evidenceOnlyId].recognition_source, 'legacy_mention_only');
      assert.equal(Number(byId[evidenceOnlyId].basis.mention_count), 1);
      for (const row of rows) {
        assert.equal(row.disposition, proposed[row.project_id].proposed_disposition);
        assert.equal(row.recognition_source, proposed[row.project_id].proposed_recognition_source);
        assert.equal(Number(row.recognition_confidence), Number(proposed[row.project_id].proposed_recognition_confidence));
        assert.deepEqual(row.source_refs, proposed[row.project_id].proposed_source_refs);
        assert.equal(row.disposition_reason, proposed[row.project_id].proposed_disposition_reason);
        assert.deepEqual(row.basis, proposed[row.project_id].basis);
      }
      await assert.rejects(admin.query(`update whimwren_private.project_lifecycle_v2_dispositions
        set disposition='recognized_project' where project_id=$1`, [evidenceOnlyId]), /immutable/);
    });

    const tokenHash = hash();
    await admin.query(`insert into public.whimwren_agent_bindings
      (user_id,vendor,agent_name,token_hash,context_keys,scopes)
      values($1,'fixture','Project v2',$2,array['*'],array['context:read','context:write','audit:read'])`,
    [userId, tokenHash]);
    const anon = server.getPgClient(); clients.push(anon); await anon.connect(); await anon.query('set role anon');
    const rpc = async (name, input) => (await anon.query(`select public.${name}($1,$2) value`, [tokenHash, input])).rows[0].value;

    await t.test('v2 list exposes only recognized Projects and no certainty axis', async () => {
      const listed = await rpc('whimwren_project_list_v2', { limit: 200 });
      assert.deepEqual(new Set(listed.projects.map((project) => project.id)), new Set([confirmedId, mentionedId]));
      for (const project of listed.projects) {
        assert.equal(project.project_schema_version, 2);
        assert.equal('certainty_status' in project, false);
        assert.equal('confirmed_at' in project, false);
        assert.equal('confidence' in project, false);
      }
      await assert.rejects(rpc('whimwren_project_list_v2', { certainty_status: 'confirmed' }), /legacy_project_certainty_forbidden/);
      const privileges = (await admin.query(`select
        has_table_privilege('anon','public.whimwren_projects_v2','select') anon_view,
        has_table_privilege('authenticated','public.whimwren_projects_v2','select') authenticated_view,
        has_function_privilege('anon','public.whimwren_project_list_v2(text,jsonb)','execute') anon_rpc,
        has_function_privilege('authenticated','public.whimwren_user_project_list_v2(jsonb)','execute') authenticated_rpc`)).rows[0];
      assert.equal(privileges.anon_view, false);
      assert.equal(privileges.authenticated_view, false);
      assert.equal(privileges.anon_rpc, true);
      assert.equal(privileges.authenticated_rpc, true);
    });

    const compatId = uuid();
    await t.test('bounded v1 compatibility never promotes an unconfirmed create and appends a later explicit recognition', async () => {
      const created = await rpc('whimwren_project_mutate', {
        operation: 'create', canonical_project_id: compatId, project_schema_version: 1,
        base_version: null, idempotency_key: uuid(),
        mutation: { name: 'Compat recognition', progress_status: 'active', certainty_status: 'unconfirmed', aliases: [] },
      });
      assert.equal(created.status, 'committed');
      const before = (await admin.query(`select p.id,p.version,p.certainty_status,p.project_recognized_v2,
        d.disposition,d.recognition_source from public.whimwren_projects p
        join whimwren_private.project_lifecycle_v2_dispositions d on d.project_id=p.id
        where p.id=$1`, [compatId])).rows[0];
      assert.equal(before.id, compatId);
      assert.equal(Number(before.version), 1);
      assert.equal(before.certainty_status, 'unconfirmed');
      assert.equal(before.project_recognized_v2, false);
      assert.equal(before.disposition, 'evidence_only');
      assert.equal(before.recognition_source, 'legacy_mention_only');
      assert.equal((await rpc('whimwren_project_list_v2', { limit: 200 })).projects.some((project) => project.id === compatId), false);
      const revisionBefore = Number((await admin.query(`select snapshot_revision
        from whimwren_private.scope_currentness_heads where user_id=$1 and canonical_scope=$2`,
      [userId, `project:${compatId}`])).rows[0].snapshot_revision);

      const confirmKey = uuid();
      const confirmInput = {
        operation: 'update', canonical_project_id: compatId, project_schema_version: 1,
        base_version: 1, idempotency_key: confirmKey, mutation: { certainty_status: 'confirmed' },
      };
      const confirmed = await rpc('whimwren_project_mutate', confirmInput);
      assert.equal(confirmed.status, 'committed');
      const replay = await rpc('whimwren_project_mutate', confirmInput);
      assert.equal(replay.status, 'committed');
      assert.equal(replay.receipt_id, confirmed.receipt_id);
      const after = (await admin.query(`select p.id,p.version,p.certainty_status,p.project_recognized_v2,
        d.disposition,r.recognition_source,r.source_receipt_id,r.basis
        from public.whimwren_projects p
        join whimwren_private.project_lifecycle_v2_dispositions d on d.project_id=p.id
        join whimwren_private.project_lifecycle_v2_recognitions r on r.project_id=p.id
        where p.id=$1`, [compatId])).rows[0];
      assert.equal(after.id, compatId);
      assert.equal(Number(after.version), 2);
      assert.equal(after.certainty_status, 'confirmed');
      assert.equal(after.project_recognized_v2, true);
      assert.equal(after.disposition, 'evidence_only');
      assert.equal(after.recognition_source, 'v1_confirmed');
      assert.equal(after.basis.operation, 'v1_compat_confirm');
      assert.ok(after.source_receipt_id);
      assert.equal((await rpc('whimwren_project_list_v2', { limit: 200 })).projects.some((project) => project.id === compatId), true);
      assert.equal(Number((await admin.query(`select count(*) count from whimwren_private.project_lifecycle_v2_recognitions
        where project_id=$1`, [compatId])).rows[0].count), 1);
      const receipt = (await admin.query(`select status,operation,operation_family,user_id,event_ids
        from public.whimwren_audit_receipts where id=$1`, [after.source_receipt_id])).rows[0];
      assert.equal(receipt.status, 'committed');
      assert.equal(receipt.operation, 'project_mutation');
      assert.equal(receipt.operation_family, 'project_mutation');
      assert.equal(receipt.user_id, userId);
      assert.equal(receipt.event_ids.length, 1);
      const event = (await admin.query(`select canonical_event_type from public.whimwren_context_events
        where id=$1::bigint`, [receipt.event_ids[0]])).rows[0];
      assert.equal(event.canonical_event_type, 'project_updated');
      const revisionAfter = Number((await admin.query(`select snapshot_revision
        from whimwren_private.scope_currentness_heads where user_id=$1 and canonical_scope=$2`,
      [userId, `project:${compatId}`])).rows[0].snapshot_revision);
      assert.ok(revisionAfter > revisionBefore);
      const privileges = (await admin.query(`select
        has_table_privilege('anon','whimwren_private.project_lifecycle_v2_recognitions','select') anon_select,
        has_table_privilege('authenticated','whimwren_private.project_lifecycle_v2_recognitions','select') authenticated_select,
        has_table_privilege('service_role','whimwren_private.project_lifecycle_v2_recognitions','select') service_select`)).rows[0];
      assert.equal(privileges.anon_select, false);
      assert.equal(privileges.authenticated_select, false);
      assert.equal(privileges.service_select, false);
      await assert.rejects(admin.query(`update whimwren_private.project_lifecycle_v2_recognitions
        set recognition_reason='rewrite' where project_id=$1`, [compatId]), /immutable/);
    });

    await t.test('v1 confirmed create is recognized atomically without a transition row', async () => {
      const projectId = uuid();
      const result = await rpc('whimwren_project_mutate', {
        operation: 'create', canonical_project_id: projectId, project_schema_version: 1,
        base_version: null, idempotency_key: uuid(),
        mutation: { name: 'Compat confirmed create', progress_status: 'active', certainty_status: 'confirmed', aliases: [] },
      });
      assert.equal(result.status, 'committed');
      const stored = (await admin.query(`select p.project_recognized_v2,d.disposition,
        (select count(*) from whimwren_private.project_lifecycle_v2_recognitions r where r.project_id=p.id) transition_count
        from public.whimwren_projects p join whimwren_private.project_lifecycle_v2_dispositions d on d.project_id=p.id
        where p.id=$1`, [projectId])).rows[0];
      assert.equal(stored.project_recognized_v2, true);
      assert.equal(stored.disposition, 'recognized_project');
      assert.equal(Number(stored.transition_count), 0);
    });

    await t.test('v1 confirmation fails closed when a recognized Project already owns the normalized name', async () => {
      const legacyId = uuid();
      const recognizedId = uuid();
      assert.equal((await rpc('whimwren_project_mutate', {
        operation: 'create', canonical_project_id: legacyId, project_schema_version: 1,
        base_version: null, idempotency_key: uuid(),
        mutation: { name: 'Compat name conflict', progress_status: 'paused', certainty_status: 'unconfirmed', aliases: [] },
      })).status, 'committed');
      assert.equal((await rpc('whimwren_project_mutate_v2', {
        operation: 'create', canonical_project_id: recognizedId, project_schema_version: 2,
        base_version: null, idempotency_key: uuid(),
        mutation: { name: 'Compat name conflict', progress_status: 'not_started', aliases: [] },
        recognition: { confidence: 1, reason: 'Explicit duplicate-name conflict fixture.', source: 'v2_agent_recognition', source_refs: [] },
      })).status, 'committed');
      const rejected = await rpc('whimwren_project_mutate', {
        operation: 'update', canonical_project_id: legacyId, project_schema_version: 1,
        base_version: 1, idempotency_key: uuid(), mutation: { certainty_status: 'confirmed' },
      });
      assert.equal(rejected.status, 'rejected');
      const state = (await admin.query(`select project_recognized_v2,
        (select count(*) from whimwren_private.project_lifecycle_v2_recognitions where project_id=$1) transition_count
        from public.whimwren_projects where id=$1`, [legacyId])).rows[0];
      assert.equal(state.project_recognized_v2, false);
      assert.equal(Number(state.transition_count), 0);
    });

    const createdId = uuid();
    await t.test('v2 create preserves caller-selected identity and records private recognition evidence', async () => {
      const result = await rpc('whimwren_project_mutate_v2', {
        operation: 'create', canonical_project_id: createdId, project_schema_version: 2,
        base_version: null, idempotency_key: uuid(),
        mutation: { name: 'Created v2', progress_status: 'not_started', aliases: [] },
        recognition: { confidence: 0.86, reason: 'Agent recognition crossed the Project decision.', source: 'v2_agent_recognition', source_refs: [] },
      });
      assert.equal(result.status, 'committed');
      assert.equal(result.supplemental.project.id, createdId);
      assert.equal(result.supplemental.project.progress_status, 'not_started');
      assert.equal('certainty_status' in result.supplemental.project, false);
      const stored = (await admin.query(`select p.id,p.project_schema_version,d.disposition,
        d.recognition_confidence,d.recognition_source from public.whimwren_projects p
        join whimwren_private.project_lifecycle_v2_dispositions d on d.project_id=p.id where p.id=$1`, [createdId])).rows[0];
      assert.equal(stored.id, createdId);
      assert.equal(stored.project_schema_version, 2);
      assert.equal(stored.disposition, 'recognized_project');
      assert.equal(Number(stored.recognition_confidence), 0.86);
      assert.equal(stored.recognition_source, 'v2_agent_recognition');
      const rejected = await rpc('whimwren_project_mutate_v2', {
        operation: 'update', canonical_project_id: createdId, project_schema_version: 2,
        base_version: 1, idempotency_key: uuid(), mutation: { certainty_status: 'confirmed' },
      });
      assert.equal(rejected.status, 'rejected');
      assert.match(rejected.error_code, /legacy_project_certainty_forbidden/);
    });

    await t.test('evidence-only history does not reserve a recognized Project name', async () => {
      const promotedAsNewId = uuid();
      const result = await rpc('whimwren_project_mutate_v2', {
        operation: 'create', canonical_project_id: promotedAsNewId, project_schema_version: 2,
        base_version: null, idempotency_key: uuid(),
        mutation: { name: 'Mention only', progress_status: 'not_started', aliases: [] },
        recognition: { confidence: 1, reason: 'A later explicit decision creates a distinct stable Project.', source: 'v2_agent_recognition', source_refs: [] },
      });
      assert.equal(result.status, 'committed');
      assert.equal(result.supplemental.project.id, promotedAsNewId);
      const rows = (await admin.query(`select id,normalized_name,project_recognized_v2 from public.whimwren_projects
        where user_id=$1 and id=any($2::uuid[]) order by id`, [userId, [evidenceOnlyId, promotedAsNewId]])).rows;
      assert.equal(rows.length, 2);
      assert.equal(rows[0].normalized_name, rows[1].normalized_name);
      assert.equal(rows.find((row) => row.id === evidenceOnlyId).project_recognized_v2, false);
      assert.equal(rows.find((row) => row.id === promotedAsNewId).project_recognized_v2, true);
    });

    await t.test('Record and Event writes use effective Project/lifecycle disposition, not certainty', async () => {
      const recordInput = (scope) => ({
        operation: 'create', id: uuid(), record_type: 'note', record_schema_version: 1,
        lifecycle_status: 'active', scope, idempotency_key: uuid(), authority: 'user_explicit',
        user_confirmed: true, confidence_reason: 'Project Lifecycle v2 fixture',
        source_refs: [], source_unavailable_reason: null,
        mutation: { title: 'Project note', content: 'Project note', type_fields: { note_kind: 'fixture' }, relations: {} },
      });
      assert.equal((await rpc('whimwren_record_mutate', recordInput(`project:${confirmedId}`))).status, 'committed');
      assert.equal((await rpc('whimwren_record_mutate', recordInput(`project:${compatId}`))).status, 'committed');
      const deniedRecord = await rpc('whimwren_record_mutate', recordInput(`project:${evidenceOnlyId}`));
      assert.equal(deniedRecord.status, 'rejected');
      assert.match(deniedRecord.error_code, /project_not_active/i);
      const deniedEvent = await rpc('whimwren_event_append', {
        event_schema_version: 1, event_type: 'extension:fixture:note',
        event_scope: `project:${evidenceOnlyId}`, idempotency_key: uuid(),
        target_refs: [], change_summary: [], evidence_refs: [], artifact_refs: [],
      });
      assert.equal(deniedEvent.status, 'rejected');
      assert.match(deniedEvent.error_code, /project_not_active/i);
    });

    await t.test('v2 canonical export keeps evidence-only rows in legacy history and advances Currentness', async () => {
      const exported = await rpc('whimwren_canonical_export_v2', { idempotency_key: uuid() });
      assert.equal(exported.snapshot.schema_version, 2);
      assert.equal(exported.snapshot.project_contract_version, 2);
      assert.equal(exported.snapshot.projects.some((project) => project.canonical_project_id === evidenceOnlyId), false);
      assert.equal(exported.snapshot.legacy_projects.some((project) => project.legacy_id === evidenceOnlyId && project.migration_status === 'evidence_only'), true);
      assert.equal(exported.snapshot.projects.some((project) => project.canonical_project_id === compatId), true);
      assert.equal(exported.snapshot.legacy_projects.some((project) => project.legacy_id === compatId), false);
      const revisions = (await admin.query(`select canonical_scope,snapshot_revision from whimwren_private.scope_currentness_heads
        where user_id=$1 and canonical_scope like 'project:%'`, [userId])).rows;
      assert.ok(revisions.every((row) => Number(row.snapshot_revision) > 0));
    });
    await t.test('historical legacy assertions are followed by actual G6 closeout, replay and current Worker access',async()=>{
      const sql=await fs.readFile(path.join(root,'supabase/migrations',CLOSEOUT_MIGRATION),'utf8');
      const before=await snapshotCallerCatalog(admin);
      await withRetiredWorkerStandIns(admin,()=>admin.query(sql));appliedMigrations.add(CLOSEOUT_MIGRATION);
      await assertGatewayCloseoutBoundary(admin);
      const after=await snapshotCallerCatalog(admin);
      const fixed=rows=>rows.filter(r=>r.nspname!=='public'||!r.signature.replace(/^public\./,'').startsWith('whimwren_mcp_currentness_g6_gate(')).map(({acl,...r})=>r);
      assert.deepEqual(fixed(after),fixed(before),'all original non-G6 business definitions remain');
      const native=rows=>rows.filter(r=>r.nspname==='auth'||r.nspname==='whimwren_private'||r.signature.includes('whimwren_storage_owner_lifecycle_v1('));
      assert.deepEqual(native(after),native(before),'Native V2 and platform/private ACL preserved');
      await withRetiredWorkerStandIns(admin,()=>admin.query(sql));
      assert.deepEqual(await snapshotCallerCatalog(admin),after);
      await assertGatewayCloseoutBoundary(admin);
      await assert.rejects(rpc('whimwren_project_mutate',{operation:'create'}),e=>e.code==='42501');
      await assert.rejects(rpc('whimwren_project_list_v2',{limit:200}),e=>e.code==='42501');
      const gateway=server.getPgClient();clients.push(gateway);await gateway.connect();
      const listed=await workerGatewayRpc(gateway,'whimwren_project_list_v2',tokenHash,{limit:200});
      assert.ok(listed.projects.some(p=>p.id===compatId),'current v2 business reads remain available through GW');
    });
    await t.test('storage master follows its deferred historical prerequisites and preserves the Native/GW boundary',async()=>{
      // Keep the immutable V2 hash and legacy caller assertions above. The new
      // successor requires their actual production definitions, so install it
      // only after this fixture has replayed every deferred cutover.
      await applyMigration(storageMasterMigration);
      await applyMigration(storageReconnectRetryMigration);
      await applyMigration(storageReconnectRefreshMigration);
      assert.equal((await admin.query("select encode(sha256(convert_to(prosrc,'UTF8')),'hex') h from pg_proc where oid='public.whimwren_storage_owner_lifecycle_v1(text,jsonb)'::regprocedure")).rows[0].h,
        '5507655146cad446408ddb26136a3c8cbeb84b88ee559aa19114b8f3c03a2238');
      // Demand renewal depends on the issuer/gateway and all Owner successors;
      // first preserve the actual old hash assertion, then verify its successor.
      for(const name of storageDemandRenewalMigrations){
        await applyMigration(name);
      }
      assert.equal((await admin.query("select encode(sha256(convert_to(prosrc,'UTF8')),'hex') h from pg_proc where oid='public.whimwren_storage_owner_lifecycle_v1(text,jsonb)'::regprocedure")).rows[0].h,
        'e0637d3279d7f1b6bb77f7b12258f2839c51187f8dbe283a030bbbc694c80740');
      await assertGatewayCloseoutBoundary(admin);
      assert.ok((await admin.query("select to_regclass('whimwren_private.storage_master_controls_v1') as table_id")).rows[0].table_id);
      const signature='public.whimwren_storage_owner_lifecycle_v1(text,jsonb)';
      for(const role of ['anon','authenticated','service_role','whimwren_worker_gateway'])
        assert.equal((await admin.query("select has_function_privilege($1,$2,'EXECUTE') as allowed",[role,signature])).rows[0].allowed,role==='authenticated',role);
    });
    await t.test('work-claim handover follows the real deferred gateway/storage dependencies without changing caller grants',async()=>{
      for (const name of workClaimHandoverMigrations)
        await applyMigration(name);
      await assertGatewayCloseoutBoundary(admin);
      assert.ok((await admin.query("select to_regclass('whimwren_private.work_claim_storage_authorizations_v1') as table_id")).rows[0].table_id);
      assert.ok((await admin.query("select to_regclass('whimwren_private.work_claim_activation_drains_v1') as table_id")).rows[0].table_id);
      assert.equal((await admin.query('select whimwren_private.work_claim_execution_enabled_v1() as active')).rows[0].active,false);
      const signature='whimwren_private.work_claim_ci_command_v1(text,jsonb)';
      for(const role of ['anon','authenticated','service_role','whimwren_worker_gateway'])
        assert.equal((await admin.query("select has_function_privilege($1,$2,'EXECUTE') as allowed",[role,signature])).rows[0].allowed,false,role);
      for(const role of ['anon','authenticated','service_role','whimwren_worker_gateway'])
        assert.equal((await admin.query("select has_function_privilege($1,'whimwren_private.work_claim_execution_activate_v1(text)','EXECUTE') as allowed",[role])).rows[0].allowed,false,role);
    });
    await t.test('authorization successors follow every deferred prerequisite and qualify the actual current caller catalog',async()=>{
      const before=await snapshotAuthorizationCallerBoundary(admin);
      for (const name of AUTHORIZATION_SUCCESSOR_MIGRATIONS)
        await applyMigration(name);
      await assertAuthorizationSuccessorBoundary(admin,before);
      const gateway=server.getPgClient();clients.push(gateway);await gateway.connect();
      const listed=await workerGatewayRpc(gateway,'whimwren_project_list_v2',tokenHash,{limit:200});
      assert.ok(listed.projects.some(p=>p.id===compatId),'recognized history remains readable through the actual current gateway');
      await assert.rejects(rpc('whimwren_project_list_v2',{limit:200}),e=>e.code==='42501');
    });
    await t.test('storage conflict isolation follows its actual deferred prerequisites and preserves current caller grants',async()=>{
      // I9 patches the issuer-wrapped Worker/recovery functions and the final
      // demand-renewal implementation. Replay it only after those historical
      // dependencies, preserving every earlier cutover/hash assertion above.
      const before=await snapshotAuthorizationCallerBoundary(admin);
      await applyMigration(storageConflictMigration);
      // The automatic successor wraps I9 functions; this historical replay
      // defers it with I9 instead of loading it before its prerequisites.
      await applyMigration(storageAutomaticReconcileMigration);
      assert.deepEqual(await snapshotAuthorizationCallerBoundary(admin),before,
        'I9 preserves every public RPC OID, owner, definer configuration and ACL');
      await assertGatewayCloseoutBoundary(admin);
      assert.ok((await admin.query("select to_regclass('whimwren_private.storage_conflict_isolations_v1') as table_id")).rows[0].table_id,
        'the actual deferred I9 module is installed');
      const worker=(await admin.query("select pg_get_functiondef('whimwren_private.ii_priv_storage_cloud_worker_v2(text,jsonb)'::regprocedure) as body")).rows[0].body;
      assert.ok(worker.includes('storage_conflict_assert_v1'),'the actual Worker load contains the I9 admission guard');
      for(const role of ['anon','authenticated','service_role','whimwren_worker_gateway']){
        assert.equal((await admin.query("select has_table_privilege($1,'whimwren_private.storage_conflict_isolations_v1','SELECT,INSERT,UPDATE,DELETE') as allowed",[role])).rows[0].allowed,false,role);
        for(const signature of ['whimwren_private.storage_conflict_sweep_v1()','whimwren_private.storage_conflict_require_scheduler_v1()'])
          assert.equal((await admin.query("select has_function_privilege($1,$2,'EXECUTE') as allowed",[role,signature])).rows[0].allowed,false,role+' '+signature);
      }
    });
    await t.test('registration recovery follows I9 and automatic reconciliation without widening the caller boundary',async()=>{
      // The registration successor clones the actual I9 Worker and automatic
      // status/queue implementations. Install it after their historical hash
      // and guard assertions above, preserving the production dependency order.
      const before=await snapshotAuthorizationCallerBoundary(admin);
      const workerSignature='whimwren_private.ii_priv_storage_cloud_worker_v2(text,jsonb)';
      const implementation=async signature=>(await admin.query(`select oid::text oid,
        pg_get_userbyid(proowner) owner,prosecdef,proconfig,prosrc
        from pg_proc where oid=$1::regprocedure`,[signature])).rows[0];
      const original=await implementation(workerSignature);
      assert.ok(original.prosrc.includes('storage_conflict_assert_v1'),'the source being cloned contains the actual I9 admission guard');
      await applyMigration(storageRegistrationRecoveryMigration);
      assert.deepEqual(await snapshotAuthorizationCallerBoundary(admin),before,
        'registration recovery preserves every public RPC OID, owner, definer configuration and ACL');
      await assertGatewayCloseoutBoundary(admin);
      const preserved=await implementation('whimwren_private.storage_cloud_before_registration_v1(text,jsonb)');
      assert.equal(preserved.prosrc,original.prosrc,'the private clone preserves the complete original Worker, including its I9 admission guard');
      for(const key of ['owner','prosecdef','proconfig'])assert.deepEqual(preserved[key],original[key],key);
      const wrapper=await implementation(workerSignature);
      assert.equal(wrapper.oid,original.oid,'the existing private Worker keeps its OID');
      for(const key of ['owner','prosecdef','proconfig'])assert.deepEqual(wrapper[key],original[key],key);
      assert.ok(wrapper.prosrc.includes('storage_registration_recovery_v1'),'the installed wrapper routes only its new internal recovery actions');
      assert.ok(wrapper.prosrc.includes('storage_cloud_before_registration_v1'),'ordinary Worker actions retain their original guarded implementation');
      const privateNames=['ii_priv_storage_cloud_worker_v2','storage_cloud_before_registration_v1',
        'storage_registration_finish_v1','storage_registration_recovery_v1','storage_delivery_issuer_compatible_v1',
        'storage_registration_check_audit_v1','storage_registration_job_closed_v1',
        'storage_job_status_before_registration_v1','storage_queue_before_registration_v1',
        'storage_job_status_v1','ii_pub_whimwren_storage_queued_sweep_v1'];
      const helpers=(await admin.query(`select proname,oid::regprocedure::text signature,
        pg_get_userbyid(proowner) owner,prosecdef,proconfig from pg_proc
        where pronamespace='whimwren_private'::regnamespace and proname=any($1::text[]) order by proname`,[privateNames])).rows;
      assert.deepEqual(helpers.map(row=>row.proname),[...privateNames].sort(),'every new helper, clone and existing wrapper is checked');
      for(const helper of helpers){
        assert.equal(helper.owner,'postgres',helper.signature);assert.equal(helper.prosecdef,true,helper.signature);
        assert.deepEqual(helper.proconfig,['search_path=""'],helper.signature);
        for(const role of ['anon','authenticated','service_role','whimwren_worker_gateway'])
          assert.equal((await admin.query("select has_function_privilege($1,$2,'EXECUTE') allowed",[role,helper.signature])).rows[0].allowed,false,helper.signature+' '+role);
      }
      const table='whimwren_private.storage_registration_checks_v1';
      const sidecar=(await admin.query('select pg_get_userbyid(relowner) owner,relrowsecurity from pg_class where oid=$1::regclass',[table])).rows[0];
      assert.equal(sidecar.owner,'postgres');assert.equal(sidecar.relrowsecurity,true);
      for(const role of ['anon','authenticated','service_role','whimwren_worker_gateway'])
        assert.equal((await admin.query("select has_table_privilege($1,$2,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') allowed",[role,table])).rows[0].allowed,false,table+' '+role);
    });
    await t.test('semantic recovery installs after the real gateway and I9 prerequisites without widening caller access', async () => {
      const before = await snapshotAuthorizationCallerBoundary(admin);
      await applyMigration(storageSemanticRecoveryMigration);
      assert.deepEqual(await snapshotAuthorizationCallerBoundary(admin), before);
      await assertGatewayCloseoutBoundary(admin);
      for (const table of ['storage_semantic_attempts_v1', 'storage_semantic_verifications_v1']) {
        const signature = 'whimwren_private.' + table;
        assert.equal((await admin.query('select relrowsecurity enabled from pg_class where oid=$1::regclass', [signature])).rows[0].enabled, true);
        for (const role of ['anon', 'authenticated', 'service_role', 'whimwren_worker_gateway'])
          assert.equal((await admin.query("select has_table_privilege($1,$2,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') allowed", [role, signature])).rows[0].allowed, false);
      }
    });
    await t.test('recovery coverage follows its semantic predecessor with the same public caller boundary', async () => {
      const before = await snapshotAuthorizationCallerBoundary(admin);
      await applyMigration(storageRecoveryCoverageMigration);
      assert.deepEqual(await snapshotAuthorizationCallerBoundary(admin), before);
      await assertGatewayCloseoutBoundary(admin);
    });
    await t.test('recovery reader installs after its real predecessors without expanding the public caller catalog', async () => {
      const before = await snapshotAuthorizationCallerBoundary(admin);
      await applyMigration(storageRecoveryReaderMigration);
      assert.deepEqual(await snapshotAuthorizationCallerBoundary(admin), before);
      await assertGatewayCloseoutBoundary(admin);
      assert.equal((await admin.query("select has_function_privilege('whimwren_worker_gateway','whimwren_private.storage_recovery_reader_v1(text,uuid,uuid,uuid)','execute') allowed")).rows[0].allowed, false);
      assert.equal((await admin.query(`select bool_and(not has_function_privilege(role_name,signature,'execute')) denied
        from (values('anon'),('authenticated'),('service_role'),('whimwren_worker_gateway')) roles(role_name)
        cross join (values('whimwren_private.storage_recovery_reader_refresh_v1(uuid,uuid,uuid,uuid,boolean,uuid,uuid,text)'),
          ('whimwren_private.storage_recovery_refresh_input_guard_v1(jsonb)')) helpers(signature)`)).rows[0].denied,true);
      assert.equal((await admin.query("select has_function_privilege('whimwren_worker_gateway','whimwren_private.storage_recovery_client_input_guard_v1(jsonb)','execute') allowed")).rows[0].allowed, false);
    });
    await t.test('Native predecessor recovery listing follows the read-connection migration with unchanged caller grants', async () => {
      const before = await snapshotAuthorizationCallerBoundary(admin);
      await applyMigration(storageRecoveryNativeMigration);
      assert.deepEqual(await snapshotAuthorizationCallerBoundary(admin), before);
      await assertGatewayCloseoutBoundary(admin);
      assert.equal((await admin.query("select has_function_privilege('whimwren_worker_gateway','whimwren_private.storage_recovery_native_visible_v1(uuid,uuid,uuid,text)','execute') allowed")).rows[0].allowed, false);
    });
    await t.test('legacy directory before recovery installs after I9 and the actual reader without widening callers', async () => {
      const before = await snapshotAuthorizationCallerBoundary(admin);
      await applyMigration(storageLegacyDirectoryMigration);
      assert.deepEqual(await snapshotAuthorizationCallerBoundary(admin), before);
      await assertGatewayCloseoutBoundary(admin);
      for (const role of ['anon', 'authenticated', 'service_role', 'whimwren_worker_gateway'])
        assert.equal((await admin.query("select has_function_privilege($1,'whimwren_private.storage_legacy_directory_reconcile_v1(text,jsonb)','execute') allowed", [role])).rows[0].allowed, false);
    });
    await t.test('current registration installs after its actual issuer, master and legacy dependencies with unchanged callers', async () => {
      const before = await snapshotAuthorizationCallerBoundary(admin);
      await applyMigration(storageCurrentRegistrationMigration);
      assert.deepEqual(await snapshotAuthorizationCallerBoundary(admin), before);
      await assertGatewayCloseoutBoundary(admin);
      const names = ['storage_registration_program_authority_v1', 'storage_registration_artifact_permitted_v1',
        'storage_current_registration_node_v1', 'storage_current_registration_plan_v1', 'storage_current_registration_observation_v1',
        'storage_current_registration_reconcile_v1', 'storage_current_registration_status_v1',
        'storage_scheduled_before_current_registration_v1', 'ii_pub_whimwren_storage_scheduled_recovery_v2',
        'storage_job_status_before_current_registration_v1', 'storage_conflict_public_before_current_registration_v1',
        'storage_job_status_v1', 'storage_conflict_public_status_v1', 'storage_conflict_exit_allowed_v1', 'storage_conflict_artifact_guard_v1'];
      const helpers = (await admin.query(`select proname,oid::regprocedure::text signature,
        pg_get_userbyid(proowner) owner,prosecdef,proconfig from pg_proc
        where pronamespace='whimwren_private'::regnamespace and proname=any($1::text[]) order by proname`, [names])).rows;
      assert.deepEqual(helpers.map(row => row.proname), [...names].sort());
      for (const helper of helpers) {
        assert.equal(helper.owner, 'postgres', helper.signature);
        // This private immutable node projection is an invoker, while the
        // authority/registry helpers remain definers. Both stay owner-only.
        assert.equal(helper.prosecdef, helper.proname !== 'storage_current_registration_node_v1', helper.signature);
        assert.deepEqual(helper.proconfig, ['search_path=""'], helper.signature);
        for (const role of ['anon', 'authenticated', 'service_role', 'whimwren_worker_gateway'])
          assert.equal((await admin.query("select has_function_privilege($1,$2,'execute') allowed", [role, helper.signature])).rows[0].allowed, false, helper.signature+' '+role);
      }
      for (const table of ['whimwren_private.storage_current_registration_results_v1', 'whimwren_private.storage_registration_artifact_permits_v1']) {
        const catalog = (await admin.query(`select pg_get_userbyid(c.relowner) owner,c.relrowsecurity,
          not exists(select 1 from aclexplode(coalesce(c.relacl,acldefault('r',c.relowner))) a where a.grantee<>c.relowner or a.grantor<>c.relowner) owner_only,
          not exists(select 1 from pg_attribute a where a.attrelid=c.oid and a.attnum>0 and a.attacl is not null) no_column_grants,
          not exists(select 1 from pg_policy p where p.polrelid=c.oid) no_policies
          from pg_class c where c.oid=$1::regclass`, [table])).rows[0];
        assert.deepEqual(catalog, {owner:'postgres',relrowsecurity:true,owner_only:true,no_column_grants:true,no_policies:true}, table);
        for (const role of ['anon', 'authenticated', 'service_role', 'whimwren_worker_gateway']) {
          assert.equal((await admin.query("select has_table_privilege($1,$2,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') allowed", [role, table])).rows[0].allowed, false, table+' '+role);
          assert.equal((await admin.query("select has_any_column_privilege($1,$2,'SELECT,INSERT,UPDATE,REFERENCES') allowed", [role, table])).rows[0].allowed, false, table+' '+role);
        }
      }
    });
    await t.test('bounded imprint rehearsal installs after its real lifecycle dependency without widening existing callers', async () => {
      // This historical scenario deliberately defers recognized-project helpers.
      // Install the actual migration once, after every original assertion and
      // predecessor; the ordinary full-chain test keeps timestamp order.
      const before = await snapshotAuthorizationCallerBoundary(admin);
      await applyMigration(imprintBulkMigration);
      const after = await snapshotAuthorizationCallerBoundary(admin);
      // The snapshot is translated to new names on the pre-expand fixture, and the new names on an
      // expanded one; the migration's own three entry points are excluded under either spelling.
      assert.deepEqual(after.filter(row => !/^(?:clued|whimwren)_imprint_bulk_/.test(row.signature.replace(/^public\./, ''))), before);
      assert.equal(after.length, before.length + 3);
      await assertGatewayCloseoutBoundary(admin);
      const nativeSignatures = ['public.whimwren_imprint_bulk_preview_v1(jsonb)', 'public.whimwren_imprint_bulk_status_v1()',
        'public.whimwren_imprint_bulk_mutate_v1(jsonb,text)'];
      for (const signature of nativeSignatures) for (const role of ['anon', 'authenticated', 'service_role', 'whimwren_worker_gateway'])
        assert.equal((await admin.query("select has_function_privilege($1,$2,'execute') allowed", [role, signature])).rows[0].allowed, role === 'authenticated');
      const helpers = (await admin.query(`select proname,oid::regprocedure::text signature,pg_get_userbyid(proowner) owner,prosecdef,proconfig
        from pg_proc where pronamespace='whimwren_private'::regnamespace and proname like 'imprint_bulk_%' order by proname`)).rows;
      assert.equal(helpers.length, 7);
      for (const helper of helpers) {
        assert.equal(helper.owner, 'postgres'); assert.deepEqual(helper.proconfig, ['search_path=""']);
        assert.equal(helper.prosecdef, helper.proname !== 'imprint_bulk_domains_v1');
        for (const role of ['anon', 'authenticated', 'service_role', 'whimwren_worker_gateway'])
          assert.equal((await admin.query("select has_function_privilege($1,$2,'execute') allowed", [role, helper.signature])).rows[0].allowed, false);
      }
      for (const table of ['imprint_bulk_batches_v1', 'imprint_bulk_items_v1', 'imprint_bulk_proof_key_v1']) {
        const catalog = (await admin.query(`select pg_get_userbyid(c.relowner) owner,c.relrowsecurity,
          not exists(select 1 from aclexplode(coalesce(c.relacl,acldefault('r',c.relowner))) a where a.grantee<>c.relowner or a.grantor<>c.relowner) owner_only,
          not exists(select 1 from pg_attribute a where a.attrelid=c.oid and a.attnum>0 and a.attacl is not null) no_column_grants,
          not exists(select 1 from pg_policy p where p.polrelid=c.oid) no_policies from pg_class c where c.oid=$1::regclass`, ['whimwren_private.' + table])).rows[0];
        assert.deepEqual(catalog, { owner: 'postgres', relrowsecurity: true, owner_only: true, no_column_grants: true, no_policies: true });
      }
    });
    await t.test('legacy create registration follows its actual deferred registry dependencies without widening callers', async () => {
      const before = await snapshotAuthorizationCallerBoundary(admin);
      await applyMigration(storageLegacyCreateMigration);
      assert.deepEqual(await snapshotAuthorizationCallerBoundary(admin), before);
      await assertGatewayCloseoutBoundary(admin);
      const names = ['storage_legacy_create_registration_authority_v1', 'storage_legacy_create_registration_plan_v1',
        'storage_legacy_create_registration_observation_v1', 'storage_legacy_create_registration_v1', 'storage_registration_before_create_v1'];
      const helpers = (await admin.query(`select proname,oid::regprocedure::text signature,
        pg_get_userbyid(proowner) owner,prosecdef,proconfig from pg_proc
        where pronamespace='whimwren_private'::regnamespace and proname=any($1::text[]) order by proname`, [names])).rows;
      assert.deepEqual(helpers.map(row => row.proname), [...names].sort());
      for (const helper of helpers) {
        assert.equal(helper.owner, 'postgres');assert.equal(helper.prosecdef, true);assert.deepEqual(helper.proconfig, ['search_path=""']);
        for (const role of ['anon', 'authenticated', 'service_role', 'whimwren_worker_gateway'])
          assert.equal((await admin.query("select has_function_privilege($1,$2,'execute') allowed", [role, helper.signature])).rows[0].allowed, false);
      }
    });
    await t.test('nonempty directory registration follows both deferred helpers and preserves every caller and private function catalog', async () => {
      const beforeCallers = await snapshotAuthorizationCallerBoundary(admin);
      const privateCatalog = async () => (await admin.query(`select oid::text,proname,prosrc,
        pg_get_userbyid(proowner) owner,prosecdef,provolatile,proparallel,proconfig,proacl::text
        from pg_proc where pronamespace='whimwren_private'::regnamespace order by oid`)).rows;
      const before = await privateCatalog();
      await applyMigration(storageDirectoryCurrentRegistrationMigration);
      const expected = before.map(row => ['storage_current_registration_observation_v1', 'storage_legacy_create_registration_observation_v1'].includes(row.proname)
        ? { ...row, prosrc: row.prosrc.replace("p_observation->'target'->'empty' is distinct from 'true'::jsonb",
          "jsonb_typeof(p_observation->'target'->'empty') is distinct from 'boolean'") } : row);
      assert.equal(expected.filter((row, index) => row.prosrc !== before[index].prosrc).length, 2);
      assert.deepEqual(await privateCatalog(), expected, 'only the two current directory child-presence predicates change');
      assert.deepEqual(await snapshotAuthorizationCallerBoundary(admin), beforeCallers);
      await assertGatewayCloseoutBoundary(admin);
    });
    await t.test('classifier successor follows deferred bulk without changing function identity or caller privileges', async () => {
      const beforeCallers = await snapshotAuthorizationCallerBoundary(admin);
      const identity = async () => (await admin.query(`select oid::text,pg_get_userbyid(proowner) owner,
        prosecdef,provolatile,proparallel,proconfig,proacl::text from pg_proc
        where oid='whimwren_private.imprint_auto_domains_v1(text)'::regprocedure`)).rows[0];
      const before = await identity();
      const sql = await fs.readFile(path.join(root, 'supabase/migrations', imprintClassifierScanMigration), 'utf8');
      await admin.query(sql);appliedMigrations.add(imprintClassifierScanMigration);
      assert.deepEqual(await identity(), before);
      assert.deepEqual(await snapshotAuthorizationCallerBoundary(admin), beforeCallers);
      await assertGatewayCloseoutBoundary(admin);
      const installed = (await admin.query("select md5(prosrc) body from pg_proc where oid='whimwren_private.imprint_auto_domains_v1(text)'::regprocedure")).rows[0].body;
      const expected = /as \$\$([\s\S]*)\$\$;/.exec(sql);
      assert.ok(expected, 'the actual single-function successor is present');
      assert.equal(installed, crypto.createHash('md5').update(expected[1]).digest('hex'), 'the deferred bulk migration cannot restore an older classifier');
    });
    await t.test('complete handover successor chain installs once in timestamp order after every historical assertion',async()=>{
      assert.deepEqual(handoverSuccessorMigrations,[...handoverSuccessorMigrations].sort());
      assert.equal((await admin.query("select to_regclass('whimwren_private.work_claim_head_authorizations_v1') as relation")).rows[0].relation,
        'whimwren_private.work_claim_head_authorizations_v1','the scheduling FK has its actual handover prerequisite');
      for(const name of handoverSuccessorMigrations){
        assert.equal(appliedMigrations.has(name),false,name+' has not run before its prerequisites');
        try{await applyMigration(name);}catch(error){throw new Error(`Migration ${name}: ${error.message}`,{cause:error});}
      }
      assert.deepEqual([...appliedMigrations].sort(),migrationNames,'every repository migration actually executed; none is skipped');
      t.diagnostic(`all ${appliedMigrations.size} repository migrations executed, including ${handoverSuccessorMigrations.length} ordered successors`);
      await assertGatewayCloseoutBoundary(admin);
      const columns=(await admin.query(`select column_name from information_schema.columns
        where table_schema='whimwren_private' and table_name='ci_scan_start_keys_v1' and column_name in ('test_sha','attempt') order by column_name`)).rows;
      assert.deepEqual(columns.map(x=>x.column_name),['attempt','test_sha'],'the current batch-key successor is installed');
      const abort=(await admin.query("select pg_get_functiondef('whimwren_private.work_claim_independent_abort_v1(text,jsonb)'::regprocedure) body")).rows[0].body;
      assert.ok(abort.includes('r.object_id=p.claim_id::text and r.metadata'),'the real text receipt comparison is repaired');
      // 20261113090000 removed the UUID-principal verify clone the lint repair also patched: scan start calls the live verifier.
      assert.equal((await admin.query("select to_regprocedure('whimwren_private.ci_scan_start_verify_principal_v1(uuid,jsonb)') p")).rows[0].p,null);
      for(const role of ['anon','authenticated','service_role','whimwren_worker_gateway'])
        for(const signature of ['whimwren_private.work_claim_independent_abort_v1(text,jsonb)'])
          assert.equal((await admin.query("select has_function_privilege($1,$2,'execute') allowed",[role,signature])).rows[0].allowed,false,role+' '+signature);
    });
    await t.test('Project delete and merge run through the v2 mutation core (ad79a32e)', async (s) => {
      const owner = uuid(), stranger = uuid();
      await admin.query("insert into auth.users(id,email,email_confirmed_at) values($1,'delmerge-owner@example.invalid',now()),($2,'delmerge-stranger@example.invalid',now())", [owner, stranger]);
      const guarded = async (client, user, sql, args) => {
        await client.query('begin');
        try {
          await client.query('select whimwren_private.authorization_writer_guard_v2($1)', [user]);
          await client.query('select whimwren_private.authorization_writer_lock_fanout_v2($1)', [user]);
          const value = (await client.query(sql, args)).rows[0].v;
          await client.query('commit');
          return value;
        } catch (error) {
          await client.query('rollback');
          throw error;
        }
      };
      const coreSql = 'select whimwren_private.project_mutation_core_v2($1,null,$2,whimwren_private.m1_sha256($2)) v';
      const mutate = (input, user = owner, client = admin) => guarded(client, user, coreSql, [user, input]);
      const command = (operation, id, base, extra = {}) => ({ operation, canonical_project_id: id, project_schema_version: 2,
        base_version: base, idempotency_key: uuid(), ...extra });
      const merge = (source, sourceBase, target, targetBase, extra = {}) => command('merge', source, sourceBase,
        { target_project_id: target, target_base_version: targetBase, ...extra });
      const committed = async (input, user = owner) => {
        const result = await mutate(input, user);
        assert.equal(result.status, 'committed', JSON.stringify(result));
        return result;
      };
      const make = async ({ name = 'p-' + uuid(), status = 'active', aliases = [], user = owner } = {}) => {
        const id = uuid();
        await committed(command('create', id, null, { mutation: { name, progress_status: status, aliases } }), user);
        return id;
      };
      const row = async (id) => (await admin.query('select * from public.whimwren_projects where id=$1', [id])).rows[0];
      const rows = async (...ids) => (await admin.query('select to_jsonb(p) j from public.whimwren_projects p where id=any($1::uuid[]) order by id', [ids])).rows.map((r) => r.j);
      const version = async (id) => Number((await row(id)).version);
      const rejects = async (input, pattern, ...untouched) => {
        const before = await rows(...untouched);
        const result = await mutate(input);
        assert.equal(result.status, 'rejected', JSON.stringify(result));
        assert.match(String(result.error_code), pattern);
        assert.deepEqual(await rows(...untouched), before, 'a rejected command changes neither row');
      };
      const listed = async (input = {}) => (await admin.query('select whimwren_private.project_list_v2_for_owner($1,$2) v', [owner, input])).rows[0].v.projects.map((p) => p.id);
      const note = (projectId) => guarded(admin, owner,
        'select whimwren_private.record_mutation_core($1,null,$2,whimwren_private.m1_sha256($2)) v',
        [owner, { operation: 'create', id: uuid(), record_type: 'note', record_schema_version: 1,
          lifecycle_status: 'active', scope: `project:${projectId}`, idempotency_key: uuid(), authority: 'user_explicit',
          user_confirmed: true, confidence_reason: 'delete/merge fixture', source_refs: [], source_unavailable_reason: 'Synthetic fixture',
          mutation: { title: 'Note', content: 'Note', type_fields: { note_kind: 'fixture' }, relations: {} } }]);
      const event = async (result) => (await admin.query('select canonical_event_type,target_refs,event_scope,origin_scope from public.whimwren_context_events where id=$1::bigint', [result.event_ids[0]])).rows[0];

      await s.test('delete hides the Project, keeps its progress and replays by key', async () => {
        const id = await make({ status: 'paused' });
        const input = command('delete', id, 1);
        const result = await committed(input);
        const stored = await row(id);
        assert.equal(Number(stored.version), 2);
        assert.ok(stored.dismissed_at);
        assert.equal(stored.progress_status, 'paused');
        assert.equal(stored.closed_at, null);
        assert.equal((await event(result)).canonical_event_type, 'project_deleted');
        assert.equal((await listed()).includes(id), false);
        assert.equal((await listed({ include_dismissed: true })).includes(id), true);
        const replay = await mutate(input);
        assert.equal(replay.receipt_id, result.receipt_id);
        assert.equal(await version(id), 2);
        await rejects(command('delete', id, 2), /dismissed_project_read_only/i, id);
        await rejects(command('delete', id, 1), /project_version_conflict/i, id);
      });

      await s.test('a deleted Project is read only until restore', async () => {
        const name = 'deleted-' + uuid();
        const id = await make({ name }), other = await make();
        await committed(command('delete', id, 1));
        await rejects(command('update', id, 2, { mutation: { summary: 'no' } }), /dismissed_project_read_only/i, id);
        await rejects(command('complete', id, 2), /dismissed_project_read_only/i, id);
        await rejects(command('archive', id, 2), /dismissed_project_read_only/i, id);
        await rejects(merge(id, 2, other, 1), /dismissed_project_read_only/i, id, other);
        await rejects(merge(other, 1, id, 2), /dismissed_project_read_only/i, id, other);
        const denied = await note(id);
        assert.equal(denied.status, 'rejected', JSON.stringify(denied));
        assert.match(String(denied.error_code), /project_not_active/i);
        const duplicate = await mutate(command('create', uuid(), null, { mutation: { name, progress_status: 'active', aliases: [] } }));
        assert.equal(duplicate.status, 'rejected', 'a deleted Project still owns its name');
        assert.equal(duplicate.error_code, `project_name_taken:${id}`);
        await committed(command('restore', id, 2));
        assert.equal((await note(id)).status, 'committed');
      });

      await s.test('restore undoes one layer at a time', async () => {
        const paused = await make({ status: 'paused' });
        await committed(command('delete', paused, 1));
        const restored = await committed(command('restore', paused, 2));
        assert.equal(restored.supplemental.project.progress_status, 'paused');
        assert.equal((await row(paused)).dismissed_at, null);
        assert.equal((await event(restored)).canonical_event_type, 'project_restored');
        const done = await make();
        await committed(command('complete', done, 1, { mutation: { closure_summary: 'done' } }));
        const closedAt = (await row(done)).closed_at;
        await committed(command('delete', done, 2));
        await committed(command('restore', done, 3));
        let stored = await row(done);
        assert.equal(stored.progress_status, 'completed');
        assert.equal(stored.dismissed_at, null);
        assert.deepEqual(stored.closed_at, closedAt);
        await committed(command('restore', done, 4));
        stored = await row(done);
        assert.equal(stored.progress_status, 'active');
        assert.equal(stored.closed_at, null);
      });

      await s.test('merge moves identity to the target in one receipt', async () => {
        const sourceName = 'merge-source-' + uuid(), targetName = 'merge-target-' + uuid();
        const source = await make({ name: sourceName, status: 'not_started', aliases: ['source only'] });
        const target = await make({ name: targetName });
        // Overlapping names can only be data from before the name guard; write them past it, versions unchanged.
        await admin.query('begin');
        try {
          await admin.query('set local session_replication_role=replica');
          await admin.query('update public.whimwren_projects set aliases=$2 where id=$1', [source, ['Shared Alias', 'source only', 'SOURCE ONLY', targetName]]);
          await admin.query('update public.whimwren_projects set aliases=$2 where id=$1', [target, ['shared-alias']]);
          await admin.query('commit');
        } catch (error) {
          await admin.query('rollback');
          throw error;
        }
        const result = await committed(merge(source, 1, target, 1, { merge_reason: ' duplicate project ' }));
        const s1 = await row(source), t1 = await row(target);
        assert.equal(s1.lifecycle_status, 'merged');
        assert.equal(s1.merged_into_project_id, target);
        assert.ok(s1.dismissed_at);
        assert.ok(s1.closed_at);
        assert.equal(s1.progress_status, 'archived');
        assert.equal(s1.closed_reason, 'duplicate project');
        assert.equal(Number(s1.version), 2);
        assert.equal(Number(t1.version), 2);
        assert.equal(Number(t1.merge_generation), 1);
        assert.equal(t1.progress_status, 'active');
        assert.equal(t1.dismissed_at, null);
        // Spellings that differ in spaces or punctuation are all kept; ones that differ only in case are one.
        assert.deepEqual(t1.aliases, ['shared-alias', sourceName, 'Shared Alias', 'source only']);
        assert.equal(s1.receipt_id, result.receipt_id);
        assert.equal(t1.receipt_id, result.receipt_id);
        assert.equal(result.supplemental.project.id, target);
        assert.equal(result.supplemental.source_project.id, source);
        // The result envelope carries no base_versions; both bases are on the immutable Receipt row.
        assert.deepEqual((await admin.query('select base_versions from public.whimwren_audit_receipts where id=$1', [result.receipt_id])).rows[0].base_versions,
          { [source]: 1, [target]: 1 });
        assert.deepEqual(result.committed_versions, { [source]: 2, [target]: 2 });
        const logged = await event(result);
        assert.equal(logged.canonical_event_type, 'project_merged');
        assert.deepEqual(logged.target_refs.map((ref) => [ref.role, ref.id]), [['source', source], ['target', target]]);
        assert.equal(logged.event_scope, `project:${target}`);
        assert.equal(logged.origin_scope, `project:${source}`);
        assert.equal((await listed({ include_dismissed: true })).includes(source), false);
        const reuse = await mutate(command('create', uuid(), null, { mutation: { name: sourceName, progress_status: 'active', aliases: [] } }));
        assert.equal(reuse.status, 'rejected', JSON.stringify(reuse));
        assert.equal(reuse.error_code, `project_name_taken:${target}`);
        for (const input of [command('restore', source, 2), command('delete', source, 2),
          command('update', source, 2, { mutation: { summary: 'no' } }), merge(source, 2, target, 2)])
          await rejects(input, /merged_project_read_only/i, source, target);
        const third = await make();
        await rejects(merge(third, 1, source, 2), /merged_project_read_only/i, source, third);
        // Once the target gives the name up, the merged source row itself does not hold it.
        await committed(command('update', target, 2, { mutation: { aliases: ['shared-alias', 'source only'] } }));
        await make({ name: sourceName });
      });

      await s.test('a chain of merges resolves to the final Project', async () => {
        const a = await make(), b = await make(), c = await make();
        await committed(merge(a, 1, b, 1));
        await committed(merge(b, 2, c, 1));
        assert.equal((await admin.query('select whimwren_private.m1_effective_project($1,$2) v', [owner, a])).rows[0].v, c);
      });

      await s.test('terminal Projects merge only as the plan allows', async () => {
        const open = await make(), done = await make(), done2 = await make(), archived = await make();
        await committed(command('complete', done, 1));
        await committed(command('complete', done2, 1));
        await committed(command('archive', archived, 1));
        await rejects(merge(open, 1, done, 2), /merge_target_terminal/i, open, done);
        await rejects(merge(done, 2, archived, 2), /merge_terminal_status_mismatch/i, done, archived);
        await committed(merge(done, 2, done2, 2));
        await committed(merge(archived, 2, open, 1));
      });

      await s.test('refused merges leave both rows untouched', async () => {
        const source = await make(), target = await make();
        await rejects(merge(source, 9, target, 1), /project_version_conflict/i, source, target);
        await rejects(merge(source, 1, target, 9), /project_version_conflict/i, source, target);
        await rejects(merge(source, 1, source, 1), /merge_same_project/i, source);
        await rejects(merge(source, 1, source.toUpperCase(), 1), /merge_same_project/i, source);
        const foreign = await make({ user: stranger });
        await rejects(merge(source, 1, foreign, 1), /project_not_found/i, source, foreign);
        await rejects(merge(source, 1, uuid(), 1), /project_not_found/i, source);
        const full = await make({ aliases: Array.from({ length: 20 }, (_, i) => 'alias ' + i) });
        await rejects(merge(source, 1, full, 1), /merge_alias_limit_exceeded/i, source, full);
      });

      await s.test('two active Now tasks do not block a merge', async () => {
        const source = await make(), target = await make();
        const nowTask = (projectId) => guarded(admin, owner,
          'select whimwren_private.record_mutation_core($1,null,$2,whimwren_private.m1_sha256($2)) v',
          [owner, { operation: 'create', record_type: 'task', record_schema_version: 1, lifecycle_status: 'active',
            scope: `project:${projectId}`, idempotency_key: uuid(), authority: 'observed', confidence_reason: 'delete/merge fixture',
            source_refs: [], source_unavailable_reason: 'Synthetic fixture',
            mutation: { title: 'Now task', content: 'fixture', type_fields: { execution_bucket: 'now' }, relations: {} } }]);
        const ids = [];
        for (const projectId of [source, target]) {
          const result = await nowTask(projectId);
          assert.equal(result.status, 'committed', JSON.stringify(result));
          ids.push(result.target_refs[0].id);
        }
        await committed(merge(source, 1, target, 1));
        const action = (await admin.query('select whimwren_private.authoritative_current_action_v1($1,$2) v', [owner, `project:${target}`])).rows[0].v;
        // The current action reader matches canonical_scope exactly, so the merged source's Task keeps its own
        // scope and is not counted into the target: the target shows its own Task and raises no multiple_now.
        assert.equal(action.status, 'RESOLVED', JSON.stringify(action));
        assert.deepEqual(action.source_refs.map((ref) => ref.id), [ids[1]]);
        assert.equal(action.notices, undefined, JSON.stringify(action));
      });

      await s.test('parameters are validated per operation', async () => {
        const source = await make(), target = await make();
        await rejects(command('update', source, 1, { mutation: {}, target_project_id: target }), /merge_parameters_merge_only/i, source);
        await rejects(command('delete', source, 1, { merge_reason: 'x' }), /merge_parameters_merge_only/i, source);
        await rejects(command('delete', source, 1, { mutation: { summary: 'x' } }), /project_mutation_not_allowed/i, source);
        await rejects(merge(source, 1, target, 1, { mutation: { summary: 'x' } }), /project_mutation_not_allowed/i, source, target);
        await rejects(command('merge', source, 1, { target_base_version: 1 }), /target_project_id_required/i, source);
        await rejects(command('merge', source, 1, { target_project_id: target }), /positive_target_base_version_required/i, source, target);
        await rejects(merge(source, 1, target, 1, { merge_reason: '  ' }), /invalid_merge_reason/i, source, target);
        await rejects(merge(source, 1, target, 1, { merge_reason: 'x'.repeat(501) }), /invalid_merge_reason/i, source, target);
      });

      await s.test('a Project carrying a live CI node is neither deleted nor merged away', async () => {
        const source = await make(), target = await make();
        const bindingId = (await admin.query("insert into public.whimwren_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys) values($1,'synthetic','CI node fixture',$2,array['context:read'],array['*']) returning id", [owner, hash()])).rows[0].id;
        const nodeId = (await admin.query(`insert into whimwren_private.ci_nodes_v1(user_id,project_id,binding_id,name,profile,profile_sha256,
          identity_public_jwk,encryption_public_jwk,identity_fingerprint,encryption_fingerprint,state,registration_digest,idempotency_key)
          values($1,$2,$3,'fixture node','{}',$4,'{}','{}',$5,$6,'active','fixture','ci-node-fixture') returning node_id`,
        [owner, source, bindingId, hash(), hash(), hash()])).rows[0].node_id;
        await rejects(command('delete', source, 1), /project_has_active_ci/i, source);
        await rejects(merge(source, 1, target, 1), /project_has_active_ci/i, source, target);
        await admin.query("update whimwren_private.ci_nodes_v1 set state='retired' where node_id=$1", [nodeId]);
        await committed(command('delete', source, 1));
      });

      const registerRepository = (projectId, repositoryId) => admin.query(`insert into whimwren_private.ci_quota_counters_v1(
          user_id,project_id,row_kind,metric,subject_key,unit_key,amount,repository_id,repository_name,accepted_ref)
          values($1,$2,'repo_registration','repository',$3,'registration',0,$4,'fixture/repository','refs/heads/main')`,
      [owner, projectId, 'repo:' + repositoryId, repositoryId]);

      await s.test('a Project with a CI repository registration cannot be merged away', async () => {
        const source = await make(), target = await make();
        await registerRepository(source, 7001);
        await rejects(merge(source, 1, target, 1), /^project_has_ci_repository$/, source, target);
      });

      await s.test('a Project with a CI repository registration can still be deleted, or receive a merge', async () => {
        const registered = await make(), source = await make();
        await registerRepository(registered, 7002);
        await committed(merge(source, 1, registered, 1));
        await committed(command('delete', registered, 2));
        await committed(command('restore', registered, 3));
      });

      await s.test('a self merge is refused however the source id is written', async () => {
        const id = await make();
        const self = { target_project_id: id, target_base_version: 1 };
        for (const written of [id.replaceAll('-', ''), id.replaceAll('-', '').toUpperCase(), '{' + id + '}'])
          await rejects(command('merge', written, 1, self), /^merge_same_project$/, id);
        const malformed = await mutate(command('merge', 'not-a-uuid', 1, self)).catch((error) => ({ message: error.message }));
        assert.notEqual(malformed.status, 'committed');
        assert.match(JSON.stringify(malformed), /invalid input syntax for type uuid/);
      });

      await s.test('another user Project is not found as the source of delete or merge', async () => {
        const foreign = await make({ user: stranger }), target = await make();
        await rejects(command('delete', foreign, 1), /^project_not_found$/, foreign);
        await rejects(merge(foreign, 1, target, 1), /^project_not_found$/, foreign, target);
      });

      await s.test('a connection authorized only for the target does not see the source records', async () => {
        const source = await make(), target = await make();
        const written = async (projectId) => {
          const result = await note(projectId);
          assert.equal(result.status, 'committed', JSON.stringify(result));
          return result.target_refs[0].id;
        };
        const sourceNote = await written(source), targetNote = await written(target);
        await committed(merge(source, 1, target, 1));
        const token = hash();
        await admin.query(`insert into public.whimwren_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys)
          values($1,'synthetic','target only fixture',$2,array['context:read'],$3)`, [owner, token, [`project:${target}`]]);
        const gateway = server.getPgClient(); clients.push(gateway); await gateway.connect();
        const list = (projectId) => workerGatewayRpc(gateway, 'whimwren_record_list', token,
          { level: 'project', project_id: projectId, record_type: 'note', limit: 200 });
        const seen = JSON.stringify(await list(target));
        assert.ok(seen.includes(targetNote), seen);
        assert.equal(seen.includes(sourceNote), false, seen);
        await assert.rejects(list(source), /binding_not_authorized/);
      });

      await s.test('crossed concurrent merges commit exactly once without deadlock', async () => {
        const a = await make(), b = await make();
        const connect = async () => {
          const client = server.getPgClient(); clients.push(client); await client.connect();
          await client.query("set statement_timeout='20s'");
          return client;
        };
        const [one, two] = [await connect(), await connect()];
        const results = await Promise.all([mutate(merge(a, 1, b, 1), owner, one), mutate(merge(b, 1, a, 1), owner, two)]);
        assert.deepEqual(results.map((r) => r.status).sort(), ['committed', 'rejected'], JSON.stringify(results));
        const stored = await rows(a, b);
        assert.equal(stored.filter((p) => p.merged_into_project_id).length, 1);
      });

      await s.test('writer guard stays required and the merge function is private', async () => {
        const id = await make();
        await assert.rejects(admin.query(coreSql, [owner, command('delete', id, 1)]), /authorization_early_writer_guard_required/);
        const signature = 'whimwren_private.project_merge_apply_v1(uuid,uuid,jsonb,public.whimwren_audit_receipts,public.whimwren_projects)';
        for (const role of ['anon', 'authenticated', 'service_role', 'whimwren_worker_gateway'])
          assert.equal((await admin.query("select has_function_privilege($1,$2,'execute') allowed", [role, signature])).rows[0].allowed, false, role);
      });
    });
  } finally {
    for (const client of clients.reverse()) await client.end().catch(() => {});
    await stopCluster(server);
    const target = path.resolve(directory);
    if (path.dirname(target) !== path.resolve(os.tmpdir()) || !path.basename(target).startsWith('whimwren-project-v2-')) {
      throw new Error('Unsafe test cleanup');
    }
    await removeTestDirectory(target);
  }
});
