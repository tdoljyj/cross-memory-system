// Whimwren rename B8, credential verifier v2 step 1 (20261226003000): every check, trigger, format check and comparison
// of a stored credential verifier accepts 'cv2:'||sha256('whimwren.credential-verifier.v2:'||proof) as well as the cv1
// form; nothing is written as cv2 yet (the trigger still turns a raw proof into cv1), no row is converted, the old
// bodies and constraints are backed up, and running the file again changes nothing. A row stored as cv2 works where a
// cv1 row works: the central Binding lookup, the internal proof map, and the reuse checks of Resource Center renew and
// writer issue, which must refuse a proof whose verifier is stored in either form.
import { stopCluster, EPHEMERAL_POSTGRES_FLAGS, EPHEMERAL_INITDB_FLAGS, startCluster } from './cluster-cleanup.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { newCluster } from './pg-cluster-fixture.mjs';
import { allowRawTestBindings } from './raw-binding-grants-fixture.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MIGRATION = '20261226003000_whimwren_b8_credential_verifier_dual_v1.sql';
const hex = () => crypto.randomBytes(32).toString('hex');
const sha256 = (text) => crypto.createHash('sha256').update(text, 'utf8').digest('hex');
const cv1 = (proof) => `cv1:${sha256(`clued.credential-verifier.v1:${proof}`)}`;
const cv2 = (proof) => `cv2:${sha256(`whimwren.credential-verifier.v2:${proof}`)}`;
const json = JSON.stringify;
// Functions that may still call credential_verifier_v1: itself, its forwarding shell and the three writers.
const V1_ALLOWED = new Set(['whimwren_private.credential_verifier_v1', 'clued_private.credential_verifier_v1',
  'whimwren_private.credential_request_verifiers_v1', 'whimwren_private.credential_columns_normalize_v1',
  'whimwren_private.ci_renew_binding_v1']);
const NEW_FUNCTIONS = ['credential_verifier_v2(text)', 'credential_verifiers_v2(text)', 'credential_request_matches_v2(jsonb,jsonb)'];
const USER = '10000000-0000-4000-8000-0000000000c2';
const PROJECT = '20000000-0000-4000-8000-0000000000c2';
const DECISION = '30000000-0000-4000-8000-0000000000c2';

// The patches as the file lists them: signature, anchor, replacement, times, optional.
function patchesOf(sql) {
  const re = /perform pg_temp\.b8cv2_patch\(\$p\$(.+?)\$p\$,\n\s*\$p\$(.+?)\$p\$,\n\s*\$p\$(.+?)\$p\$, (\d+)(, true)?\);/g;
  return [...sql.matchAll(re)].map((m) => ({ sig: m[1], anchor: m[2], replacement: m[3], times: Number(m[4]), optional: !!m[5] }));
}
const count = (text, part) => text.split(part).length - 1;

test('B8 credential verifier v2 step 1: cv1 and cv2 both accepted everywhere, nothing written as cv2, old bodies backed up',
  { timeout: 600000 }, async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'whimwren-b8-cv2-dual-'));
  const server = newCluster({ databaseDir: directory, user: 'postgres', password: hex(), persistent: false,
    initdbFlags: [...EPHEMERAL_INITDB_FLAGS], postgresFlags: [...EPHEMERAL_POSTGRES_FLAGS],
    onLog() {}, onError(message) { process.stderr.write(`${message}\n`); } });
  let admin;
  try {
    await startCluster(server);
    admin = server.getPgClient();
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
    const sql = await fs.readFile(path.join(root, 'supabase/migrations', MIGRATION), 'utf8');
    const rollbackSql = await fs.readFile(path.join(root, 'supabase/rollback', MIGRATION.replace(/\.sql$/, '.rollback.sql')), 'utf8');
    const patches = patchesOf(sql);
    assert.equal(patches.length, 66, 'the file lists 66 anchors');
    const signatures = [...new Set(patches.map((p) => p.sig))];
    const bodies = async () => Object.fromEntries((await admin.query(`select s, pg_get_functiondef(to_regprocedure(s)) body
      from unnest($1::text[]) s where to_regprocedure(s) is not null`, [signatures])).rows.map((r) => [r.s, r.body]));
    const checks = async () => (await admin.query(`select conrelid::regclass::text t, conname, pg_get_constraintdef(oid) d
      from pg_constraint where contype='c' and pg_get_constraintdef(oid) ~ 'cv([0-9]|\\[)' order by 1, 2`)).rows;
    const added = async () => (await admin.query(`select s from unnest($1::text[]) s where to_regprocedure('whimwren_private.'||s) is not null`,
      [NEW_FUNCTIONS])).rows.map((r) => r.s);
    const state = async () => ({ bodies: await bodies(), checks: await checks(), added: await added() });
    // atThisFile: the state right after this file, before later migrations patch the same functions.
    let before, checksBefore, atThisFile;
    // Up to this step only: step 2 (20261226015000) and later files change the writers this test checks.
    for (const name of (await fs.readdir(path.join(root, 'supabase/migrations'))).filter((n) => n.endsWith('.sql')).sort()) {
      if (name > MIGRATION) break;
      if (name === MIGRATION) { before = await bodies(); checksBefore = await checks(); }
      try { await admin.query(await fs.readFile(path.join(root, 'supabase/migrations', name), 'utf8')); }
      catch (error) { throw new Error(`Migration ${name}: ${error.message}`, { cause: error }); }
      if (name === MIGRATION) atThisFile = await state();
    }
    assert.ok(before, `${MIGRATION} must be in the migration folder`);
    await allowRawTestBindings(admin);
    const after = await bodies();
    const one = async (text, args = []) => (await admin.query(text, args)).rows[0];

    await t.test('every anchor was there before and is replaced; no single-format comparison or check remains', async () => {
      for (const p of patches) {
        if (p.optional && !(p.sig in before)) continue;
        assert.ok(p.sig in before, `${p.sig} exists before the file`);
        assert.equal(count(before[p.sig], p.anchor), p.times, `${p.sig}: ${p.anchor} before`);
        assert.equal(count(after[p.sig], p.anchor), 0, `${p.sig}: ${p.anchor} after`);
        assert.equal(count(after[p.sig], p.replacement), p.times, `${p.sig}: ${p.replacement} after`);
      }
      const functions = (await admin.query(`select n.nspname||'.'||p.proname fn, pg_get_functiondef(p.oid) def
        from pg_proc p join pg_namespace n on n.oid=p.pronamespace
        where p.prokind in ('f','p') and n.nspname in ('public','whimwren_private','clued_private')`)).rows;
      const v1Callers = functions.filter((f) => f.def.includes('credential_verifier_v1(') && !V1_ALLOWED.has(f.fn)).map((f) => f.fn);
      assert.deepEqual(v1Callers, [], 'compare through credential_verifiers_v2');
      assert.deepEqual(functions.filter((f) => f.def.includes('^cv1:')).map((f) => f.fn), [], 'no cv1-only format check');
      assert.deepEqual(functions.filter((f) => /=\s*whimwren_private\.credential_request_verifiers_v1\(/.test(f.def)).map((f) => f.fn), [],
        'no whole-request comparison with the cv1 form');
      assert.deepEqual(functions.filter((f) => f.def.includes('clued.credential-verifier.v1:')).map((f) => f.fn).sort(),
        ['whimwren_private.credential_verifier_v1', 'whimwren_private.credential_verifiers_v2'], 'cv1 is computed in two places only');
      // The heartbeat hash only borrows the cv1: prefix and is left alone.
      const heartbeat = functions.find((f) => f.fn === 'whimwren_private.ci_heartbeat_token_hash_v1');
      if (heartbeat) assert.match(heartbeat.def, /'cv1:'\|\|encode/);
      for (const sig of NEW_FUNCTIONS) {
        for (const role of ['anon', 'authenticated', 'service_role']) {
          assert.equal((await one(`select has_function_privilege($1,$2,'EXECUTE') yes`, [role, `whimwren_private.${sig}`])).yes, false,
            `${role} cannot call ${sig}`);
        }
      }
    });

    await t.test('the nine check constraints accept cv1 and cv2 only; the old ones are backed up', async () => {
      assert.equal(checksBefore.length, 9);
      for (const c of checksBefore) assert.match(c.d, /\^cv1:\[0-9a-f\]\{64\}\$/, `${c.t}.${c.conname} before`);
      const now = await checks();
      assert.deepEqual(now.map((c) => `${c.t}.${c.conname}`), checksBefore.map((c) => `${c.t}.${c.conname}`), 'same names');
      for (const c of now) assert.match(c.d, /\^cv\[12\]:\[0-9a-f\]\{64\}\$/, `${c.t}.${c.conname}`);
      const saved = (await admin.query(`select row_key, old_value from whimwren_private.b8_fn14_backup_v1
        where kind='b8cv2_constraint' order by 1`)).rows;
      assert.deepEqual(saved.map((r) => r.old_value.definition).sort(), checksBefore.map((c) => c.d).sort());
      const userId = crypto.randomUUID();
      await admin.query(`insert into auth.users(id,email,email_confirmed_at) values($1,'cv2-check@example.invalid',now())`, [userId]);
      const insert = (value) => admin.query(`insert into public.whimwren_agent_bindings
        (user_id,vendor,agent_name,token_hash,scopes,context_keys) values($1,'test','Check',$2,array['context:read'],array['*'])`,
      [userId, value]);
      // With triggers off only the constraint stands between the value and the column.
      await admin.query('begin');
      try {
        await admin.query('set local session_replication_role = replica');
        await insert(cv1(hex()));
        await insert(cv2(hex()));
        for (const bad of [`cv3:${hex()}`, `cv2:${hex().slice(1)}`, `cv2:${hex().toUpperCase()}`, 'cv0:', hex()]) {
          await admin.query('savepoint s');
          await assert.rejects(insert(bad), (error) => error.code === '23514', bad);
          await admin.query('rollback to savepoint s');
        }
      } finally { await admin.query('rollback'); }
    });

    await t.test('the old definitions are saved before the change, and a second run changes nothing', async () => {
      const saved = (await admin.query(`select row_key, old_value->>'definition' definition
        from whimwren_private.b8_fn14_backup_v1 where kind='b8cv2_function'`)).rows;
      assert.equal(saved.length, Object.keys(before).length);
      for (const { row_key, definition } of saved) {
        const sig = (await one(`select s from unnest($1::text[]) s where to_regprocedure(s)=to_regprocedure($2)`, [signatures, row_key]))?.s;
        assert.ok(sig, `${row_key} is one of the patched functions`);
        assert.equal(definition, before[sig], `${sig} backup is the definition from before the migration`);
      }
      const snapshot = async () => ({ bodies: await bodies(), checks: await checks(),
        added: (await admin.query(`select s, pg_get_functiondef(to_regprocedure('whimwren_private.'||s)) d from unnest($1::text[]) s`,
          [NEW_FUNCTIONS])).rows,
        backups: (await admin.query(`select count(*)::int n from whimwren_private.b8_fn14_backup_v1 where kind like 'b8cv2_%'`)).rows[0].n });
      const first = await snapshot();
      await admin.query(sql);
      assert.deepEqual(await snapshot(), first, 'running the file again leaves every body, constraint and backup as it was');
    });

    await t.test('the rollback file restores the old bodies and constraints, and the migration applies again after it', async () => {
      await admin.query(rollbackSql);
      const rolledBack = await state();
      assert.deepEqual(rolledBack.bodies, before, 'every patched function is back to its definition from before');
      assert.deepEqual(rolledBack.checks, checksBefore, 'the nine cv1-only constraints are back under their names');
      assert.deepEqual(rolledBack.added, [], 'the three new functions are gone');
      await admin.query(sql);
      assert.deepEqual(await state(), atThisFile, 'the migration applies again to the same result');
    });

    await t.test('credential_verifiers_v2: not a proof -> cv0, a proof -> [cv2, cv1], an internal proof -> its stored value', async () => {
      const proof = hex();
      const list = async (value) => (await one('select whimwren_private.credential_verifiers_v2($1) v', [value])).v;
      for (const bad of [null, '', 'x', proof.toUpperCase(), proof.slice(1), cv1(proof), cv2(proof)]) {
        assert.deepEqual(await list(bad), ['cv0:'], json(bad));
      }
      assert.deepEqual(await list(proof), [cv2(proof), cv1(proof)]);
      assert.equal((await one('select whimwren_private.credential_verifier_v2($1) v', [proof])).v, cv2(proof));
      assert.equal((await one('select whimwren_private.credential_verifier_v2($1) v', ['x'])).v, 'cv0:');
      assert.equal((await one('select whimwren_private.credential_verifier_v1($1) v', [proof])).v, cv1(proof), 'v1 unchanged');
      for (const stored of [cv1(proof), cv2(proof)]) {
        await admin.query('begin');
        try {
          const internal = (await one('select whimwren_private.credential_internal_proof_v1($1) p', [stored])).p;
          assert.match(internal, /^[0-9a-f]{64}$/);
          assert.deepEqual(await list(internal), [stored], `an internal proof of ${stored.slice(0, 4)} maps to it only`);
          assert.equal((await one('select whimwren_private.credential_verifier_v1($1) v', [internal])).v, stored);
        } finally { await admin.query('commit'); }
      }
    });

    await t.test('the normalize trigger turns a raw proof into cv1 and leaves cv1 and cv2 alone', async () => {
      const userId = crypto.randomUUID();
      await admin.query(`insert into auth.users(id,email,email_confirmed_at) values($1,'cv2-trigger@example.invalid',now())`, [userId]);
      const stored = async (value) => (await one(`insert into public.whimwren_agent_bindings
        (user_id,vendor,agent_name,token_hash,scopes,context_keys) values($1,'test','Trigger',$2,array['context:read'],array['*'])
        returning token_hash`, [userId, value])).token_hash;
      const raw = hex(), one1 = hex(), two = hex();
      assert.equal(await stored(raw), cv1(raw), 'a raw proof is still written as cv1');
      assert.equal(await stored(cv1(one1)), cv1(one1));
      assert.equal(await stored(cv2(two)), cv2(two));
      const request = (await one(`select whimwren_private.credential_request_verifiers_v1($1::jsonb) r`,
        [json({ action: 'rotate', reader_hash: raw, writer_hash: cv2(two), renewal_hash: cv1(one1) })])).r;
      assert.deepEqual(request, { action: 'rotate', reader_hash: cv1(raw), writer_hash: cv2(two), renewal_hash: cv1(one1) });
    });

    await t.test('credential_request_matches_v2 accepts a stored request in either form and nothing else', async () => {
      const q = { action: 'rotate', request_id: crypto.randomUUID(), generation: 0, reader_hash: hex(), writer_hash: hex(), renewal_hash: hex() };
      const matches = async (stored, request) => (await one('select whimwren_private.credential_request_matches_v2($1::jsonb,$2::jsonb) m',
        [stored === null ? null : json(stored), json(request)])).m;
      const asCv1 = { ...q, reader_hash: cv1(q.reader_hash), writer_hash: cv1(q.writer_hash), renewal_hash: cv1(q.renewal_hash) };
      assert.equal(await matches(asCv1, q), true, 'stored cv1');
      assert.equal(await matches({ ...asCv1, reader_hash: cv2(q.reader_hash), renewal_hash: cv2(q.renewal_hash) }, q), true, 'stored cv1/cv2 mix');
      assert.equal(await matches(asCv1, { ...q, writer_hash: hex() }), false, 'another proof');
      assert.equal(await matches(asCv1, { ...q, generation: 1 }), false, 'another field');
      const { renewal_hash: _gone, ...short } = q;
      assert.equal(await matches(asCv1, short), false, 'a missing key');
      assert.equal(await matches(asCv1, { ...q, reader_hash: cv2(q.reader_hash) }), false, 'a verifier is no proof');
      assert.equal(await matches(null, q), false, 'nothing stored');
    });

    await t.test('an agent Binding stored as cv2 resolves like cv1; a wrong proof is refused', async () => {
      const userId = crypto.randomUUID();
      await admin.query(`insert into auth.users(id,email,email_confirmed_at) values($1,'cv2-binding@example.invalid',now())`, [userId]);
      const proof = hex();
      const id = (await one(`insert into public.whimwren_agent_bindings
        (user_id,vendor,agent_name,token_hash,scopes,context_keys) values($1,'test','Dual',$2,array['context:read'],array['*'])
        returning id`, [userId, proof])).id;
      const resolve = (value) => admin.query(`select (whimwren_private.resolve_binding($1,'context:read','global')).id`, [value]);
      const refused = (error) => error.code === '28000' || error.code === '42501';
      assert.equal((await one('select token_hash from public.whimwren_agent_bindings where id=$1', [id])).token_hash, cv1(proof));
      assert.equal((await resolve(proof)).rows[0].id, id, 'cv1 row');
      await admin.query('update public.whimwren_agent_bindings set token_hash=$2 where id=$1', [id, cv2(proof)]);
      assert.equal((await one('select token_hash from public.whimwren_agent_bindings where id=$1', [id])).token_hash, cv2(proof),
        'the trigger leaves a cv2 value alone');
      assert.equal((await resolve(proof)).rows[0].id, id, 'cv2 row');
      await assert.rejects(resolve(hex()), refused, 'a wrong proof');
      await assert.rejects(resolve(cv2(proof)), refused, 'the stored verifier is no proof');
      await assert.rejects(resolve(cv2(proof).slice(4)), refused, 'nor is its digest');
      await admin.query('begin');
      try {
        const internal = (await one('select whimwren_private.credential_internal_proof_v1($1) p', [cv2(proof)])).p;
        assert.equal((await resolve(internal)).rows[0].id, id, 'an internal proof of a cv2 row resolves inside its transaction');
      } finally { await admin.query('commit'); }
    });

    await t.test('Resource Center writer issue and renew refuse a reused proof whether it is stored as cv1 or cv2', async () => {
      await admin.query(`insert into auth.users(id,email) values($1,'cv2-rc@example.invalid')`, [USER]);
      await admin.query(`insert into public.whimwren_projects(id,user_id,name,normalized_name,context_key,certainty_status,confirmed_at)
        values($1,$2,'Resource Center','resource center',$3,'confirmed',now())`, [PROJECT, USER, `project:${PROJECT}`]);
      await admin.query(`insert into public.whimwren_memories(id,user_id,title,content,scope,project_id,record_type,status,
        record_schema_version,lifecycle_status,canonical_scope,type_fields,relations,source_refs,authority,confidence_reason)
        values($1,$2,'Owner approval','Temporary test objects only','project',$3,'decision','active',1,'active',
        $4,'{"rationale":"Test registration"}','{}','{}','user_explicit','Owner confirmed')`,
      [DECISION, USER, PROJECT, `project:${PROJECT}`]);
      const call = async (fn, a, b) => (await admin.query(`select public.${fn}($1,$2::jsonb) value`, [a, json(b)])).rows[0].value;
      const adminCall = (input) => call('whimwren_resource_center_admin_v1', USER,
        { idempotency_key: crypto.randomUUID(), source_decision_id: DECISION, ...input });
      const registered = await adminCall({ action: 'profile_register', project_id: PROJECT, profile_version: 'cv2/1',
        managed_root: '/test/Whimwren_资料中心', root_folder_id: 'cv2-root', root_parent_id: 'cv2-parent', root_folder_version: '1' });
      const profile = registered.target_refs.find((r) => r.role === 'primary').id;
      const readerProof = sha256('cv2-reader'), writerProof = sha256('cv2-writer'), renewalProof = sha256('cv2-renewal');
      // Expiry comes from the database clock, not the test's, so the verdict doesn't depend on the host.
      const { readerExpiry, writerExpiry } = (await admin.query(`select to_json(now() + interval '1 hour') "readerExpiry",
        to_json(now() + interval '3500 seconds') "writerExpiry"`)).rows[0];
      const read = await adminCall({ action: 'binding_issue', profile_id: profile, token_hash: readerProof,
        expires_at: readerExpiry });
      const reader = read.target_refs.find((r) => r.role === 'primary').id;
      const writerIssue = (token) => call('whimwren_resource_center_writer_admin_v1', USER, { action: 'issue',
        authority_binding_id: reader, token_hash: token, source_decision_id: DECISION,
        expires_at: writerExpiry, idempotency_key: crypto.randomUUID() });
      const invalid = (error) => error.code === '22023' && /resource_center_writer_binding_invalid/.test(error.message);
      await assert.rejects(writerIssue(readerProof), invalid, 'writer reuses the reader proof (reader stored as cv1)');
      const write = await writerIssue(writerProof);
      const writer = write.target_refs.find((r) => r.role === 'primary').id;
      const enroll = await call('whimwren_resource_center_renewal_admin_v1', USER, { action: 'enroll', profile_id: profile,
        reader_id: reader, writer_id: writer, token_hash: renewalProof, source_decision_id: DECISION, idempotency_key: crypto.randomUUID() });
      assert.equal(enroll.status, 'committed');
      const renew = (h, input) => call('whimwren_resource_center_renew_v1', h, input);
      const rotate = (fields = {}) => ({ action: 'rotate', request_id: crypto.randomUUID(), generation: 0,
        reader_hash: hex(), writer_hash: hex(), renewal_hash: hex(), ...fields });
      const reuseDenied = async (label) => {
        for (const old of [readerProof, writerProof, renewalProof]) {
          for (const key of ['reader_hash', 'writer_hash', 'renewal_hash']) {
            assert.equal((await renew(renewalProof, rotate({ [key]: old }))).status, 'denied', `${label}: ${key} reuses a stored proof`);
          }
        }
      };
      await reuseDenied('stored as cv1');

      // Store the three current credentials as cv2, as step 2 will (triggers off: this is a fixture write, not a flow).
      await admin.query('begin');
      try {
        await admin.query('set local session_replication_role = replica');
        await admin.query('update whimwren_private.resource_center_bindings_v1 set token_hash=$2 where id=$1', [reader, cv2(readerProof)]);
        await admin.query('update whimwren_private.resource_center_writer_bindings_v1 set token_hash=$2 where id=$1', [writer, cv2(writerProof)]);
        await admin.query('update whimwren_private.resource_center_renewals_v1 set token_hash=$2 where id=$1', [enroll.grant_id, cv2(renewalProof)]);
        await admin.query('commit');
      } catch (error) { await admin.query('rollback'); throw error; }
      assert.equal((await renew(renewalProof, { action: 'status', request_id: crypto.randomUUID() })).status, 'active',
        'a renewal grant stored as cv2 is found');
      assert.equal((await renew(hex(), { action: 'status', request_id: crypto.randomUUID() })).status, 'denied', 'a wrong proof');
      await assert.rejects(writerIssue(readerProof), invalid, 'writer reuses the reader proof (reader stored as cv2)');
      await reuseDenied('stored as cv2');

      const request = rotate();
      const result = await renew(renewalProof, request);
      assert.equal(result.status, 'rotated', json(result));
      assert.deepEqual(await renew(renewalProof, request), result, 'an exact replay finds the rotation through the cv2 copy');
      assert.equal((await renew(renewalProof, { ...request, writer_hash: hex() })).status, 'denied', 'an altered replay');
      const rotation = await one(`select left(old_token_hash,4) t, left(old_reader_hash,4) r, left(old_writer_hash,4) w,
        left(request->>'reader_hash',4) q from whimwren_private.resource_center_rotations_v1 where grant_id=$1`, [enroll.grant_id]);
      assert.deepEqual(rotation, { t: 'cv2:', r: 'cv2:', w: 'cv2:', q: 'cv1:' }, 'history keeps the copied cv2 values; new ones are cv1');
      assert.equal((await renew(request.renewal_hash, { action: 'status', request_id: crypto.randomUUID() })).generation, 1);
    });

    await t.test('the rollback file refuses once a cv2 value is stored', async () => {
      await assert.rejects(admin.query(rollbackSql), /whimwren_b8cv2_rollback_refused/);
      await admin.query('rollback').catch(() => {});
      assert.ok(await one(`select to_regprocedure('whimwren_private.credential_verifiers_v2(text)') is not null yes`).then((r) => r.yes),
        'nothing was rolled back');
    });
  } finally {
    await admin?.end().catch(() => {});
    await stopCluster(server);
    await fs.rm(directory, { recursive: true, force: true });
  }
});
