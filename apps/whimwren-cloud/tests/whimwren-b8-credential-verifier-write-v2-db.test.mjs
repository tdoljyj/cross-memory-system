// Whimwren rename B8, credential verifier v2 step 2 (20261226015000): new credentials are written as cv2 (a raw proof
// through the normalize trigger, Resource Center rotation requests, CI self-renewal), an internal proof is still
// written as the stored value it maps to, and an agent Binding stored as cv1 is converted to cv2 when its holder's
// transaction that presented the proof to a central lookup commits. The conversion is skipped for an internal proof,
// a read-only or rolled-back transaction, a revoked Binding and a row another transaction holds; it never fails the
// request. The old bodies are backed up, a second run changes nothing, and the rollback file restores them.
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
const MIGRATION = '20261226015000_whimwren_b8_credential_verifier_write_v2_v1.sql';
const DROP_SHELLS = '20261227020000_whimwren_b8_drop_old_shells_v1.sql';
// This migration ends the conversion that is tested here, so the chain stops before it (whimwren-cv1-stop-db covers it).
const CV1_STOP = '20261231060000_whimwren_cv1_stop_v1.sql';
const hex = () => crypto.randomBytes(32).toString('hex');
const sha256 = (text) => crypto.createHash('sha256').update(text, 'utf8').digest('hex');
const cv1 = (proof) => `cv1:${sha256(`clued.credential-verifier.v1:${proof}`)}`;
const cv2 = (proof) => `cv2:${sha256(`whimwren.credential-verifier.v2:${proof}`)}`;
const json = JSON.stringify;
const NEW_FUNCTIONS = ['credential_verifier_write_v2(text)', 'credential_upgrade_binding_v2(text)', 'credential_upgrade_apply_v2()'];
const LOOKUPS = ['whimwren_private.resolve_binding(text,text,text)', 'whimwren_private.resolve_binding_action_v12(text,text,text,text)',
  'public.whimwren_resolve_binding(text,text)', 'whimwren_private.integration_auth_binding_v1(text,uuid[],boolean)',
  'whimwren_private.storage_binding_v1(text,uuid,text)'];

// The patches as the file lists them: signature, anchor, replacement, times.
function patchesOf(sql) {
  const re = /perform pg_temp\.b8cv3_patch\(\s*\$p\$(.+?)\$p\$,\n\s*\$p\$([\s\S]+?)\$p\$,\n\s*\$p\$([\s\S]+?)\$p\$, (\d+)\);/g;
  return [...sql.matchAll(re)].map((m) => ({ sig: m[1], anchor: m[2], replacement: m[3], times: Number(m[4]) }));
}
const count = (text, part) => text.split(part).length - 1;

test('B8 credential verifier v2 step 2: new credentials written as cv2, agent Bindings converted on use',
  { timeout: 600000 }, async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'whimwren-b8-cv2-write-'));
  const server = newCluster({ databaseDir: directory, user: 'postgres', password: hex(), persistent: false,
    initdbFlags: [...EPHEMERAL_INITDB_FLAGS], postgresFlags: [...EPHEMERAL_POSTGRES_FLAGS],
    onLog() {}, onError(message) { process.stderr.write(`${message}\n`); } });
  let admin;
  let other;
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
    assert.equal(patches.length, 8, 'the file lists 8 anchors');
    const signatures = [...new Set(patches.map((p) => p.sig))];
    assert.deepEqual([...signatures].sort(), [...new Set([...LOOKUPS, 'whimwren_private.credential_columns_normalize_v1()',
      'whimwren_private.credential_request_verifiers_v1(jsonb)',
      'whimwren_private.ci_renew_binding_v1(public.whimwren_agent_bindings,whimwren_private.authorizations_v12,text,timestamp with time zone)'])].sort());
    const bodies = async () => Object.fromEntries((await admin.query(`select s, pg_get_functiondef(to_regprocedure(s)) body
      from unnest($1::text[]) s where to_regprocedure(s) is not null`, [signatures])).rows.map((r) => [r.s, r.body]));
    // B8's later drop of the old-name shells renames two settings inside these function bodies, so running this file
    // again after it would put the old names back. The replay cases run on the chain as it stood before that drop;
    // the rest of the chain is applied afterwards and every other case runs on the full chain.
    const names = (await fs.readdir(path.join(root, 'supabase/migrations'))).filter((n) => n.endsWith('.sql')).sort();
    const cut = names.indexOf(DROP_SHELLS);
    assert.ok(names.includes(MIGRATION), `${MIGRATION} must be in the migration folder`);
    assert.ok(cut > names.indexOf(MIGRATION), `${DROP_SHELLS} sorts after ${MIGRATION}`);
    const apply = async (name) => {
      try { await admin.query(await fs.readFile(path.join(root, 'supabase/migrations', name), 'utf8')); }
      catch (error) { throw new Error(`Migration ${name}: ${error.message}`, { cause: error }); }
    };
    let before;
    for (const name of names.slice(0, cut)) {
      if (name === MIGRATION) before = await bodies();
      await apply(name);
    }
    await allowRawTestBindings(admin);
    const one = async (text, args = []) => (await admin.query(text, args)).rows[0];
    const userId = crypto.randomUUID();
    await admin.query(`insert into auth.users(id,email,email_confirmed_at) values($1,'cv2-write@example.invalid',now())`, [userId]);
    // Stores the value as given; the normalize trigger turns a raw proof into the written form and leaves cv1/cv2 alone.
    const bind = async (value) => (await one(`insert into public.whimwren_agent_bindings
      (user_id,vendor,agent_name,token_hash,scopes,context_keys) values($1,'test','Write',$2,array['context:read'],array['*'])
      returning id, token_hash`, [userId, value]));
    const stored = async (id) => (await one('select token_hash from public.whimwren_agent_bindings where id=$1', [id])).token_hash;
    const queued = async () => (await one('select count(*)::int n from whimwren_private.credential_upgrades_v2')).n;
    const resolve = (value, client = admin) =>
      client.query(`select (whimwren_private.resolve_binding($1,'context:read','global')).id`, [value]);

    await t.test('the old definitions are saved before the change, and a second run changes nothing', async () => {
      const saved = (await admin.query(`select row_key, old_value->>'definition' definition
        from whimwren_private.b8_fn14_backup_v1 where kind='b8cv3_function'`)).rows;
      assert.equal(saved.length, signatures.length);
      for (const { row_key, definition } of saved) {
        const sig = (await one(`select s from unnest($1::text[]) s where to_regprocedure(s)=to_regprocedure($2)`, [signatures, row_key]))?.s;
        assert.ok(sig, `${row_key} is one of the patched functions`);
        assert.equal(definition, before[sig], `${sig} backup is the definition from before the migration`);
      }
      const snapshot = async () => ({ bodies: await bodies(),
        added: (await admin.query(`select s, pg_get_functiondef(to_regprocedure('whimwren_private.'||s)) d from unnest($1::text[]) s`,
          [NEW_FUNCTIONS])).rows,
        triggers: (await admin.query(`select tgname from pg_trigger where tgrelid='whimwren_private.credential_upgrades_v2'::regclass
          and not tgisinternal`)).rows,
        backups: (await one(`select count(*)::int n from whimwren_private.b8_fn14_backup_v1 where kind='b8cv3_function'`)).n });
      const first = await snapshot();
      await admin.query(sql);
      assert.deepEqual(await snapshot(), first, 'running the file again leaves every body and backup as it was');
    });

    await t.test('the rollback file restores the old bodies, keeps cv2 rows working, and the migration applies again', async () => {
      const proof = hex();
      const { id } = await bind(proof);
      assert.equal(await stored(id), cv2(proof));
      const applied = await bodies();
      await admin.query(rollbackSql);
      assert.deepEqual(await bodies(), before, 'every patched function is back to its definition from before');
      assert.equal((await one(`select to_regclass('whimwren_private.credential_upgrades_v2') is null gone`)).gone, true);
      for (const sig of NEW_FUNCTIONS) {
        assert.equal((await one(`select to_regprocedure($1) is null gone`, [`whimwren_private.${sig}`])).gone, true, `${sig} dropped`);
      }
      assert.equal((await resolve(proof)).rows[0].id, id, 'a cv2 Binding still resolves');
      const raw = hex();
      assert.equal((await bind(raw)).token_hash, cv1(raw), 'new ones are cv1 again');
      await admin.query(sql);
      assert.deepEqual(await bodies(), applied, 'the migration applies again to the same result');
    });

    assert.ok(names.includes(CV1_STOP), `${CV1_STOP} must be in the migration folder`);
    for (const name of names.slice(cut, names.indexOf(CV1_STOP))) await apply(name);
    await allowRawTestBindings(admin);
    const after = await bodies();

    await t.test('every anchor was there before and is replaced; nothing but credential_verifier_v1 computes cv1 for a write', async () => {
      for (const p of patches) {
        assert.ok(p.sig in before, `${p.sig} exists before the file`);
        assert.equal(count(before[p.sig], p.anchor), p.times, `${p.sig}: anchor before`);
        assert.equal(count(after[p.sig], p.replacement), p.times, `${p.sig}: replacement after`);
      }
      for (const sig of LOOKUPS) assert.equal(count(after[sig], 'credential_upgrade_binding_v2('), 1, `${sig} converts`);
      const functions = (await admin.query(`select n.nspname||'.'||p.proname fn, pg_get_functiondef(p.oid) def
        from pg_proc p join pg_namespace n on n.oid=p.pronamespace
        where p.prokind in ('f','p') and n.nspname in ('public','whimwren_private','clued_private')`)).rows;
      assert.deepEqual(functions.filter((f) => f.def.includes('credential_verifier_v1(')).map((f) => f.fn)
        .filter((fn) => !['whimwren_private.credential_verifier_v1', 'clued_private.credential_verifier_v1'].includes(fn)), [],
      'no writer calls credential_verifier_v1');
      for (const sig of NEW_FUNCTIONS) {
        for (const role of ['anon', 'authenticated', 'service_role']) {
          assert.equal((await one(`select has_function_privilege($1,$2,'EXECUTE') yes`, [role, `whimwren_private.${sig}`])).yes, false,
            `${role} cannot call ${sig}`);
        }
      }
      for (const role of ['anon', 'authenticated', 'service_role']) {
        assert.equal((await one(`select has_table_privilege($1,'whimwren_private.credential_upgrades_v2','SELECT,INSERT,UPDATE,DELETE') yes`,
          [role])).yes, false, `${role} has no access to the queue`);
      }
      assert.equal(await queued(), 0);
    });

    await t.test('the guard stops the file while another function still calls credential_verifier_v1', async () => {
      await admin.query('begin');
      try {
        await admin.query(`create function whimwren_private.b8cv3_probe(p text) returns text language sql stable
          as $$select whimwren_private.credential_verifier_v1(p)$$`);
        await assert.rejects(admin.query(sql), /whimwren_b8cv3_cv1_writer: whimwren_private\.b8cv3_probe/);
      } finally { await admin.query('rollback'); }
    });

    await t.test('writers: a raw proof is written as cv2, cv1 and cv2 values stay, an internal proof keeps its stored value', async () => {
      const raw = hex(), old = hex(), fresh = hex();
      assert.equal((await bind(raw)).token_hash, cv2(raw), 'a raw proof is written as cv2');
      assert.equal((await bind(cv1(old))).token_hash, cv1(old), 'a cv1 value stays');
      assert.equal((await bind(cv2(fresh))).token_hash, cv2(fresh), 'a cv2 value stays');
      assert.equal((await one('select whimwren_private.credential_verifier_write_v2($1) v', ['x'])).v, 'cv0:');
      const request = (await one(`select whimwren_private.credential_request_verifiers_v1($1::jsonb) r`,
        [json({ action: 'rotate', reader_hash: raw, writer_hash: cv2(fresh), renewal_hash: cv1(old) })])).r;
      assert.deepEqual(request, { action: 'rotate', reader_hash: cv2(raw), writer_hash: cv2(fresh), renewal_hash: cv1(old) });
      for (const value of [cv1(hex()), cv2(hex())]) { // values copied from elsewhere, not yet stored here
        await admin.query('begin');
        try {
          const internal = (await one('select whimwren_private.credential_internal_proof_v1($1) p', [value])).p;
          assert.equal((await one('select whimwren_private.credential_verifier_write_v2($1) v', [internal])).v, value);
          assert.equal((await bind(internal)).token_hash, value, `an internal proof of ${value.slice(0, 4)} is written as it`);
        } finally { await admin.query('rollback'); }
      }
    });

    await t.test('a cv1 Binding becomes cv2 when the transaction that resolved it commits, and still resolves', async () => {
      const proof = hex();
      const { id } = await bind(cv1(proof));
      await admin.query('begin');
      try {
        assert.equal((await resolve(proof)).rows[0].id, id);
        assert.equal(await stored(id), cv1(proof), 'unchanged while the request runs');
        assert.equal(await queued(), 1, 'queued for the commit');
        await admin.query('commit');
      } catch (error) { await admin.query('rollback'); throw error; }
      assert.equal(await stored(id), cv2(proof), 'converted at commit');
      assert.equal(await queued(), 0, 'the queue is empty again');
      assert.equal((await resolve(proof)).rows[0].id, id, 'resolves after the conversion');
      await assert.rejects(resolve(hex()), (error) => error.code === '28000' || error.code === '42501', 'a wrong proof');
      const second = await bind(cv1(hex()));
      assert.equal(await stored(second.id), second.token_hash, 'another Binding is not touched');
    });

    await t.test('public.whimwren_resolve_binding converts too', async () => {
      const proof = hex();
      const { id } = await bind(cv1(proof));
      assert.equal((await one(`select binding_id from public.whimwren_resolve_binding($1,'context:read')`, [proof])).binding_id, id);
      assert.equal(await stored(id), cv2(proof));
    });

    await t.test('no conversion on rollback, for an internal proof, in a read-only transaction or for a revoked Binding', async () => {
      const proof = hex();
      const { id } = await bind(cv1(proof));
      await admin.query('begin');
      await resolve(proof);
      await admin.query('rollback');
      assert.equal(await stored(id), cv1(proof), 'rolled back');

      await admin.query('begin');
      try {
        const internal = (await one('select whimwren_private.credential_internal_proof_v1($1) p', [cv1(proof)])).p;
        assert.equal((await resolve(internal)).rows[0].id, id);
        assert.equal(await queued(), 0, 'an internal proof is not queued');
        await admin.query('commit');
      } catch (error) { await admin.query('rollback'); throw error; }
      assert.equal(await stored(id), cv1(proof), 'internal proof');

      await admin.query('begin read only');
      try {
        await admin.query('select whimwren_private.credential_upgrade_binding_v2($1)', [proof]);
        await admin.query('commit');
      } catch (error) { await admin.query('rollback'); throw error; }
      assert.equal(await stored(id), cv1(proof), 'read only');

      for (const bad of [null, '', cv1(proof), proof.toUpperCase()]) {
        await admin.query('select whimwren_private.credential_upgrade_binding_v2($1)', [bad]);
      }
      assert.equal(await stored(id), cv1(proof), 'not a proof');

      await admin.query('update public.whimwren_agent_bindings set revoked_at=now() where id=$1', [id]);
      await admin.query('select whimwren_private.credential_upgrade_binding_v2($1)', [proof]);
      assert.equal(await stored(id), cv1(proof), 'revoked');
    });

    await t.test('a row another transaction holds is left as cv1 without waiting or failing, and converted on a later use', async () => {
      const proof = hex();
      const { id } = await bind(cv1(proof));
      other = server.getPgClient();
      await other.connect();
      await other.query('begin');
      await other.query('select id from public.whimwren_agent_bindings where id=$1 for share', [id]);
      await admin.query(`set lock_timeout = '2s'`);
      try {
        assert.equal((await resolve(proof)).rows[0].id, id, 'the request succeeds');
        assert.equal(await stored(id), cv1(proof), 'left for later');
        assert.equal(await queued(), 0);
      } finally { await admin.query('reset lock_timeout'); await other.query('commit'); }
      assert.equal((await resolve(proof)).rows[0].id, id);
      assert.equal(await stored(id), cv2(proof), 'converted on the next use');
    });
  } finally {
    await other?.end().catch(() => {});
    await admin?.end().catch(() => {});
    await stopCluster(server);
    await fs.rm(directory, { recursive: true, force: true });
  }
});
