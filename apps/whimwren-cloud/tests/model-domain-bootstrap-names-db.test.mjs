import { stopCluster, startCluster, removeTestDirectory, HOST_HARNESS_ROOT, EPHEMERAL_POSTGRES_FLAGS, EPHEMERAL_INITDB_FLAGS } from './cluster-cleanup.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { newCluster } from './pg-cluster-fixture.mjs';
import { allowRawTestBindings } from './raw-binding-grants-fixture.mjs';
import { GATEWAY_ROLE, assertGatewayCloseoutBoundary } from './worker-gateway-caller-fixture.mjs';
import { DOMAIN_POLICY as P } from '../worker/model-domain-policy.mjs';

// Whimwren rename B8 (DatasetSplit names). Real isolated PostgreSQL, the complete migration chain and synthetic accounts.
// The bootstrap has never run; this checks that the three records it creates carry only the new names, that the two
// Owner anchors keep their old name byte for byte (compared through whimwren_private.storage_contract_id_v1), and that a
// plan with an old schema or old subject name is refused.
// The real anchors b8c1d482 / 46b0ff1c cannot exist here, so the scene creates same-ID synthetic anchors through the
// genuine M1 writer and swaps, in this throwaway database only, the literals tied to the real Owner records (their two
// content hashes and receipt IDs), the plan sha256 that follows from them and the plan resource (whose commit SHA is a
// placeholder until the plan PR merges). Every name check, translation and writer stays the migrated code. This is not
// the fixed full-source positive, which stays NOT_RUN.
const app = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repo = path.resolve(app, '../..');
const PROJECT = '0597aa60-9b98-4da6-a4ab-63d7705b632f', scope = 'project:' + PROJECT;
const TASK = '1502fd80-8ff8-4adc-b4f5-da6d462f4f8a';
const ADOPTION = 'b8c1d482-9eb4-4bc5-8dd1-372b0d55174e', DESIGNATION = '46b0ff1c-f608-4ff9-89b9-dc90a61ce70f';
const REAL = { adoptionHash: 'b58db4fe2cc81c123f078aeff789fcc9fe971902321ffd36a9e3ebaa1af477eb',
  designationHash: '74fb324321a23eaa4dbc7194b9ec9964a9e1d59d1ef12e6c6f3c7dfce6b91329',
  adoptionReceipt: '45a657d9-ba34-437e-b17c-2d792ce5c692', designationReceipt: '4c9b9066-5146-4bd5-9e5d-8660624fdecb',
  planSha: 'db8c60635625ffaec8a5ce2d4ba3a036d0338348e52288e50c7319efc82c924f' };
const FIXTURE_RESOURCE = 'repo:tdoljyj/cross-memory-system/' + 'f'.repeat(40) +
  '/development/contracts/model-program/stage-admission/DatasetSplitBootstrapPlan.db8c6063.json';
const SIG = { commit: 'public.whimwren_model_dataset_split_bootstrap_commit_candidate(text,jsonb)',
  readiness: 'public.whimwren_model_dataset_split_bootstrap_readiness_candidate(text,jsonb)',
  adoption: 'whimwren_private.model_domain_bootstrap_adoption_constant_candidate()',
  plan: 'whimwren_private.model_domain_bootstrap_exact_plan_candidate()' };
const uid = () => crypto.randomUUID(), hash = () => crypto.randomBytes(32).toString('hex');
const sha256 = text => crypto.createHash('sha256').update(text, 'utf8').digest('hex');
const OLD_NAME = /clued\.model-|clued-cloud\/supabase/;

test('DatasetSplit bootstrap writes only new names; Owner anchors stay byte-identical; old-name plans are refused', async t => {
  const root = path.join(HOST_HARNESS_ROOT, 'mdn');
  await fs.mkdir(root, { recursive: true });
  assert.equal((await fs.realpath(root)).toLowerCase(), root.toLowerCase());
  const dir = await fs.mkdtemp(path.join(root, 'n-'));
  const ownership = { run_id: uid(), root, dir };
  await fs.writeFile(path.join(dir, 'Ownership.json'), JSON.stringify(ownership), { flag: 'wx' });
  const server = newCluster({ databaseDir: path.join(dir, 'db'), user: 'postgres', password: hash(), persistent: true,
    createPostgresUser: false, initdbFlags: [...EPHEMERAL_INITDB_FLAGS],
    postgresFlags: [...EPHEMERAL_POSTGRES_FLAGS, '-c', 'listen_addresses=127.0.0.1'], onLog() {}, onError() {} });
  let db, proc;
  const oldTemp = Object.fromEntries(['TEMP', 'TMP', 'TMPDIR'].map(k => [k, process.env[k]]));
  for (const k of ['TEMP', 'TMP', 'TMPDIR']) process.env[k] = dir;
  try {
    await startCluster(server); proc = server.process; assert.ok(proc?.pid);
    db = server.getPgClient('postgres', '127.0.0.1'); await db.connect();
    await db.query("set statement_timeout='20s'");
    await db.query(`create role anon nologin; create role authenticated nologin;
      create role service_role nologin bypassrls; create role authenticator nologin noinherit;
      create schema auth; create schema extensions; create extension pgcrypto with schema extensions;
      create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz,banned_until timestamptz,deleted_at timestamptz);
      create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
      create function auth.jwt() returns jsonb language sql stable as $$select coalesce(nullif(current_setting('request.jwt.claims',true),''),'{}')::jsonb$$;
      grant usage on schema auth,extensions to anon,authenticated,service_role;
      grant execute on function auth.uid(),auth.jwt() to anon,authenticated,service_role;`);
    const migrations = path.join(app, 'supabase/migrations');
    for (const name of (await fs.readdir(migrations)).filter(n => n.endsWith('.sql')).sort()) {
      try { await db.query(await fs.readFile(path.join(migrations, name), 'utf8')); }
      catch (e) { throw new Error('Migration ' + name + ': ' + e.message, { cause: e }); }
    }
    await assertGatewayCloseoutBoundary(db);
    await allowRawTestBindings(db);
    const owner = uid(), token = hash();
    await db.query("insert into auth.users(id,email,email_confirmed_at) values($1,'names@example.invalid',now())", [owner]);
    const binding = (await db.query(`insert into public.whimwren_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys)
      values($1,'synthetic','DatasetSplit names fixture',$2,array['context:read','context:write','audit:read'],array['*']) returning id`,
      [owner, token])).rows[0].id;

    async function roleCall(role, sql, values) {
      await db.query('begin');
      try {
        if (role === GATEWAY_ROLE) await db.query("select set_config('request.jwt.claims',$1,true)", [JSON.stringify({ role: GATEWAY_ROLE })]);
        if (role === 'authenticated') {
          // The database's own time, so the test reads no clock of its own.
          const at = Number((await db.query('select floor(extract(epoch from clock_timestamp()))::bigint s')).rows[0].s);
          await db.query("select set_config('request.jwt.claim.sub',$1,true),set_config('request.jwt.claims',$2,true)",
            [owner, JSON.stringify({ sub: owner, role: 'authenticated', session_id: 'names-fixture-native', aal: 'aal1',
              amr: [{ method: 'password', timestamp: at }] })]);
        }
        await db.query('set local role ' + role);
        const out = (await db.query(sql, values)).rows[0].v;
        await db.query('commit');
        return out;
      } catch (e) { await db.query('rollback'); throw e; }
    }
    const rpc = (name, input) => roleCall(GATEWAY_ROLE, 'select public.' + name + '($1,$2) v', [token, input]);
    const native = (name, input) => roleCall('authenticated', 'select public.' + name + '($1) v', [input]);
    const project = await rpc('whimwren_project_mutate_v2', { operation: 'create', user_confirmed: true,
      recognition: { confidence: 1, reason: 'Synthetic Owner-requested Project fixture', source: 'v2_explicit_create', source_refs: [] },
      canonical_project_id: PROJECT, project_schema_version: 2, base_version: null, idempotency_key: uid(),
      mutation: { name: 'Synthetic DatasetSplit names fixture', progress_status: 'active', aliases: [] } });
    assert.equal(project.status, 'committed', JSON.stringify(project));
    await db.query(`insert into public.whimwren_memories(id,user_id,title,content,scope,project_id,record_type,status,
      record_schema_version,lifecycle_status,canonical_scope,type_fields,relations,source_refs,authority,confidence_reason)
      values($1,$2,'Synthetic DatasetSplit names task','Ephemeral DB test only','project',$3,'task','active',1,'active',$4,
      '{"execution_bucket":"next"}','{}','{}','observed','DB fixture')`, [TASK, owner, PROJECT, scope]);

    // Same-ID synthetic anchors through the genuine M1 writer; the designation keeps the old subject name, as 46b0ff1c does.
    const oldDesignation = structuredClone(P.server.owner_final_recognizer.expected_fields);
    oldDesignation.subject.definition_id = 'clued.model-program.DatasetSplit';
    async function anchor(id, typeFields) {
      const result = await rpc('whimwren_record_mutate', { operation: 'create', id, record_type: 'decision', record_schema_version: 1,
        lifecycle_status: 'active', scope, idempotency_key: uid(), authority: 'user_explicit', user_confirmed: true,
        confidence_reason: 'Synthetic isolated DB fixture', source_refs: [], source_unavailable_reason: null,
        mutation: { title: 'Synthetic Owner anchor', content: 'No real Owner content', type_fields: typeFields, relations: {} } });
      assert.equal(result.status, 'committed', JSON.stringify(result));
      return (await db.query('select content_hash,receipt_id::text receipt from public.whimwren_memories where id=$1', [id])).rows[0];
    }
    const adoption = await anchor(ADOPTION, { rationale: 'Synthetic Owner adoption anchor' });
    const designation = await anchor(DESIGNATION, { rationale: 'Synthetic final recognizer anchor', model_final_recognizer: oldDesignation });
    const anchorText = async () => (await db.query(`select id::text, md5(to_jsonb(m)::text) md5 from public.whimwren_memories m
      where id = any($1::uuid[]) order by id`, [[ADOPTION, DESIGNATION]])).rows;
    const anchorsBefore = await anchorText();
    assert.equal(anchorsBefore.length, 2);

    // The plan this database installs, with only the fixture-tied literals swapped.
    const installed = (await db.query('select whimwren_private.model_domain_bootstrap_exact_plan_candidate() v')).rows[0].v;
    const fileText = await fs.readFile(path.join(repo, 'development/contracts/model-program/stage-admission/DatasetSplitBootstrapPlan.db8c6063.json'), 'utf8');
    assert.equal(installed.raw_utf8, fileText, 'the migration installs the db8c6063 bytes');
    assert.equal(sha256(fileText), REAL.planSha);
    assert.equal(installed.source_sha256, REAL.planSha);
    const planText = (schema, definitionId) => {
      const plan = JSON.parse(fileText);
      assert.equal(JSON.stringify(plan, null, 2) + '\n', fileText);
      plan.schema = schema; plan.subject.definition_id = definitionId;
      plan.owner_anchor_refs.owner_adoption_server_ref.content_hash = adoption.content_hash;
      plan.owner_anchor_refs.final_recognizer_server_ref.content_hash = designation.content_hash;
      return JSON.stringify(plan, null, 2) + '\n';
    };
    const functionText = async sig => (await db.query('select pg_get_functiondef($1::regprocedure) d', [sig])).rows[0].d;
    async function swap(sig, pairs) {
      let body = await functionText(sig);
      for (const [from, to, times] of pairs) {
        assert.equal(body.split(from).length - 1, times, sig + ' holds ' + from + ' ' + times + ' time(s)');
        body = body.split(from).join(to);
      }
      await db.query(body);
    }
    async function install(raw) {
      const payload = JSON.stringify({ source_resource: FIXTURE_RESOURCE, source_sha256: sha256(raw), raw_utf8: raw });
      assert(!payload.includes('$PLANJSON$'));
      const body = await functionText(SIG.plan);
      assert.equal(body.split('$PLANJSON$').length - 1, 2);
      await db.query(body.replace(/\$PLANJSON\$[\s\S]*\$PLANJSON\$/, () => '$PLANJSON$' + payload + '$PLANJSON$'));
      return sha256(raw);
    }
    const goodRaw = planText('whimwren.model-dataset-split-bootstrap-exact/1', 'whimwren.model-program.DatasetSplit');
    const goodSha = sha256(goodRaw);
    const pinned = installed.source_resource;
    await swap(SIG.commit, [[REAL.designationHash, designation.content_hash, 1], [REAL.adoptionReceipt, adoption.receipt, 1],
      [REAL.designationReceipt, designation.receipt, 1], [REAL.planSha, goodSha, 1], [pinned, FIXTURE_RESOURCE, 1]]);
    await swap(SIG.readiness, [[REAL.adoptionReceipt, adoption.receipt, 1], [REAL.designationReceipt, designation.receipt, 1],
      [REAL.planSha, goodSha, 1], [pinned, FIXTURE_RESOURCE, 1]]);
    await swap(SIG.adoption, [[REAL.adoptionHash, adoption.content_hash, 1], [REAL.adoptionReceipt, adoption.receipt, 1]]);
    await install(goodRaw);
    const swapped = await functionText(SIG.commit);
    assert(swapped.includes("plan->>'schema' is distinct from 'whimwren.model-dataset-split-bootstrap-exact/1'"));
    assert(swapped.includes("whimwren_private.storage_contract_id_v1(designation.type_fields->'model_final_recognizer'->'subject'->>'definition_id')"));
    assert(!OLD_NAME.test(swapped));

    await t.test('the widened translation pair covers the model families both ways and keeps storage as before', async () => {
      const row = (await db.query(`select
        whimwren_private.storage_contract_id_v1('clued.model-program.DatasetSplit') a,
        whimwren_private.storage_contract_id_v1('clued.model-program.DatasetSplitDomainRecognition') b,
        whimwren_private.storage_contract_id_v1('clued.model-dataset-split-bootstrap-exact/1') c,
        whimwren_private.storage_contract_id_v1('clued.model-domain-server-preparation/1') d,
        whimwren_private.storage_contract_id_legacy_v1('whimwren.model-program.DatasetSplit') e,
        whimwren_private.storage_contract_id_legacy_v1('whimwren.model-dataset-split-domain-recognition-contract-candidate/1') f,
        whimwren_private.storage_contract_id_v1('clued.storage-account-scope/3') g,
        whimwren_private.storage_contract_id_legacy_v1('whimwren.resource-center-mutation-policy/1') h,
        whimwren_private.storage_contract_id_v1('whimwren.model-program.DatasetSplit') i,
        whimwren_private.storage_contract_id_v1('whimwren.model-owner-anchor-refs/1') j,
        whimwren_private.storage_contract_id_v1('clued.independent-ci.job/3') k,
        whimwren_private.storage_contract_id_v1('clued.model-programX') l,
        whimwren_private.storage_contract_id_v1(null) m`)).rows[0];
      assert.deepEqual(row, { a: 'whimwren.model-program.DatasetSplit', b: 'whimwren.model-program.DatasetSplitDomainRecognition',
        c: 'whimwren.model-dataset-split-bootstrap-exact/1', d: 'whimwren.model-domain-server-preparation/1',
        e: 'clued.model-program.DatasetSplit', f: 'clued.model-dataset-split-domain-recognition-contract-candidate/1',
        g: 'whimwren.storage-account-scope/3', h: 'clued.resource-center-mutation-policy/1',
        i: 'whimwren.model-program.DatasetSplit', j: 'whimwren.model-owner-anchor-refs/1', k: 'clued.independent-ci.job/3',
        l: 'clued.model-programX', m: null });
    });

    const plan = JSON.parse(goodRaw);
    const input = { ...plan.targets, ...plan.owner_anchor_refs, idempotency_key: plan.idempotency_key, immutable_plan_resource: FIXTURE_RESOURCE };
    const targets = Object.values(plan.targets);
    const countTargets = async () => (await db.query('select count(*)::int n from public.whimwren_memories where id=any($1::uuid[])', [targets])).rows[0].n;
    const commit = () => rpc('whimwren_model_dataset_split_bootstrap_commit_candidate', input);

    await t.test('readiness accepts the old-name anchor through the translation', async () => {
      const ready = await rpc('whimwren_model_dataset_split_bootstrap_readiness_candidate', {});
      assert.equal(ready.status, 'FIXED_OWNER_CHAIN_AND_PLAN_READINESS_ONLY');
      assert.equal(ready.immutable_plan_resource, FIXTURE_RESOURCE);
      assert.equal(ready.plan_sha256, goodSha);
    });

    const resources = [...Object.values(plan.owner_anchor_refs).map(r => 'record:' + r.id + '@' + r.version + '#' + r.content_hash),
      ...targets.map(id => 'record:' + id), FIXTURE_RESOURCE];
    const requested = await rpc('whimwren_owner_request_v1', { scope, action: 'model.dataset_split.bootstrap', resources, task_id: TASK,
      suggested_grant: { expires_seconds: 3600, max_uses: 1 }, idempotency_key: 'names-fixture-' + uid(),
      agent_note: 'Fictional isolated PostgreSQL test; no service approval' });
    assert.equal(requested.status, 'committed', JSON.stringify(requested));
    const issued = await native('whimwren_owner_grant_confirmation_issue_v1', { request_id: requested.request.request_id,
      choice: 'grant', expires_seconds: 3600, max_uses: 1 });
    assert.equal(issued.status, 'issued', JSON.stringify(issued));
    const granted = await native('whimwren_owner_grant_v1', { confirmation_token: issued.confirmation_token, view_digest: issued.view_digest });
    assert.equal(granted.status, 'committed', JSON.stringify(granted));
    const uses = async () => (await db.query('select uses from whimwren_private.owner_grants_v1 where id=$1', [granted.grant.grant_id])).rows[0].uses;
    const claim = await rpc('whimwren_work_claim_v1', { scope, task_id: TASK, holder_label: 'Fictional DatasetSplit names fixture',
      holder_client: 'isolated Node test', holder_session_ref: 'names-' + uid(), write_set: targets.map(id => 'record:' + id),
      idempotency_key: 'names-claim-' + uid() });
    assert.equal(claim.status, 'committed', JSON.stringify(claim));

    for (const [name, raw] of [
      ['a plan with the old schema is refused', planText('clued.model-dataset-split-bootstrap-exact/1', 'whimwren.model-program.DatasetSplit')],
      ['a plan with the old subject name is refused', planText('whimwren.model-dataset-split-bootstrap-exact/1', 'clued.model-program.DatasetSplit')],
    ]) await t.test(name, async () => {
      // A self-consistent plan whose only difference is the old name, installed and pinned in a rolled-back scene.
      await db.query('begin');
      try {
        const sha = await install(raw);
        await swap(SIG.commit, [[goodSha, sha, 1]]);
        await db.query('savepoint attempt');
        await db.query("select set_config('request.jwt.claims',$1,true)", [JSON.stringify({ role: GATEWAY_ROLE })]);
        await db.query('set local role ' + GATEWAY_ROLE);
        await assert.rejects(db.query('select public.whimwren_model_dataset_split_bootstrap_commit_candidate($1,$2) v', [token, input]),
          e => /MODEL_DOMAIN_EXACT_PLAN_INPUT_ROLE_WINDOW_MISMATCH/.test(e.message));
        await db.query('rollback to savepoint attempt');
        await db.query('reset role');
      } finally { await db.query('rollback'); }
      assert.equal(await countTargets(), 0); assert.equal(await uses(), 0);
      assert.equal((await db.query('select whimwren_private.model_domain_bootstrap_exact_plan_candidate() v')).rows[0].v.source_sha256, goodSha);
    });

    await t.test('the commit writes three records that carry only the new names', async () => {
      assert.equal(await countTargets(), 0);
      const result = await commit();
      assert.equal(result.status, 'COMMITTED_NON_PRODUCTION_M1_DEFINITION_PROJECTIONS_ONLY', JSON.stringify(result));
      assert.equal(await uses(), 1);
      const rows = Object.fromEntries((await db.query('select id::text, type_fields, to_jsonb(m)::text whole from public.whimwren_memories m where id=any($1::uuid[])',
        [targets])).rows.map(r => [r.id, r]));
      const producer = rows[plan.targets.producer_record_id].type_fields, permission = rows[plan.targets.permission_record_id].type_fields;
      const recognition = rows[plan.targets.recognition_record_id].type_fields;
      assert.equal(producer.domain_producer.service, 'whimwren-cloud/supabase');
      assert.equal(permission.domain_permission.subject.definition_id, 'whimwren.model-program.DatasetSplit');
      assert.equal(recognition.domain_recognition.contract_id, 'whimwren.model-program.DatasetSplitDomainRecognition');
      assert.equal(recognition.domain_recognition.subject.definition_id, 'whimwren.model-program.DatasetSplit');
      assert.deepEqual(recognition.domain_recognition.producer, { service: 'whimwren-cloud/supabase' });
      assert.deepEqual(recognition.domain_recognition.subject, { ...P.domain.subject });
      for (const row of Object.values(rows)) assert(!OLD_NAME.test(row.whole), 'no old name in ' + row.id);
      for (const id of targets) {
        const normalized = (await db.query(`select whimwren_private.model_domain_normalize_row_successor(b,m) v
          from public.whimwren_agent_bindings b, public.whimwren_memories m where b.id=$1 and m.id=$2`, [binding, id])).rows[0].v;
        assert.equal(normalized.record_currentness, 'CURRENT');
      }
    });

    await t.test('the two Owner anchors are byte-identical after the bootstrap', async () => {
      assert.deepEqual(await anchorText(), anchorsBefore);
      const kept = (await db.query("select type_fields->'model_final_recognizer'->'subject'->>'definition_id' v from public.whimwren_memories where id=$1",
        [DESIGNATION])).rows[0].v;
      assert.equal(kept, 'clued.model-program.DatasetSplit');
    });
  } finally {
    if (db) await db.end();
    await stopCluster(server);
    if (proc) assert.ok(proc.exitCode !== null || proc.signalCode !== null, 'Own PostgreSQL child must exit');
    assert.equal((await fs.realpath(root)).toLowerCase(), root.toLowerCase());
    assert.ok((await fs.realpath(dir)).startsWith(root + path.sep));
    assert.equal((await fs.lstat(dir)).isSymbolicLink(), false);
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(dir, 'Ownership.json'), 'utf8')), ownership);
    await removeTestDirectory(dir);
    for (const [k, v] of Object.entries(oldTemp)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
});
