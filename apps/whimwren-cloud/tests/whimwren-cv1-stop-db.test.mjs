// Whimwren rename, credential verifiers (20261231060000): a cv1 credential is no longer accepted. The file stops while an
// issuer in use is cv1; it changes no row; afterwards only cv2 matches, the conversion parts are gone, and the rollback
// brings the old definitions back.
// issuer-credentials: cv1 and cv2 rows are written directly, because the stored form is what is tested.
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
const MIGRATION = '20261231060000_whimwren_cv1_stop_v1.sql';
const hex = () => crypto.randomBytes(32).toString('hex');
const sha256 = (text) => crypto.createHash('sha256').update(text, 'utf8').digest('hex');
const cv1 = (proof) => `cv1:${sha256(`clued.credential-verifier.v1:${proof}`)}`;
const cv2 = (proof) => `cv2:${sha256(`whimwren.credential-verifier.v2:${proof}`)}`;
const refused = (error) => error.code === '28000' || error.code === '42501';

test('cv1 stop: only cv2 credentials are accepted afterwards, no row changes, and the rollback restores the old form', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'whimwren-cv1-stop-'));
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
    const names = (await fs.readdir(path.join(root, 'supabase/migrations'))).filter((n) => n.endsWith('.sql')).sort();
    const cut = names.indexOf(MIGRATION);
    assert.ok(cut > 0, `${MIGRATION} must be in the migration folder`);
    const read = (name) => fs.readFile(path.join(root, 'supabase/migrations', name), 'utf8');
    for (const name of names.slice(0, cut)) {
      try { await admin.query(await read(name)); }
      catch (error) { throw new Error(`Migration ${name}: ${error.message}`, { cause: error }); }
    }
    await allowRawTestBindings(admin);
    const sql = await read(MIGRATION);
    const rollbackSql = await fs.readFile(path.join(root, 'supabase/rollback', MIGRATION.replace(/\.sql$/, '.rollback.sql')), 'utf8');
    const one = async (text, args = []) => (await admin.query(text, args)).rows[0];

    const owner = crypto.randomUUID();
    await admin.query(`insert into auth.users(id,email,email_confirmed_at) values($1,'cv1-stop@example.invalid',now())`, [owner]);
    const bind = async (value) => (await one(`insert into public.whimwren_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys)
      values($1,'test','Stop',$2,array['context:read'],array['*']) returning id, token_hash`, [owner, value]));
    const issuer = async (verifier, state = 'active', expiredFor = null) => {
      const key = hex();
      await admin.query(`insert into whimwren_private.authorization_issuers_v12(token_hash,resource,name) values($1,$2,'t')`,
        [key, `https://${key.slice(0, 12)}.example.invalid/mcp`]);
      const { id } = await one(`select id from whimwren_private.issuer_identities_v1 where kind='authorization' and legacy_key=$1`, [key]);
      await admin.query(`insert into whimwren_private.issuer_credentials_v1(issuer_id,generation,verifier,state,created_at,activated_at,retired_at,valid_until)
        values($1,1,$2,$3,now() - interval '2 days',now() - interval '2 days',case when $3='retired' then now() end,now() - $4::interval)`, [id, verifier, state, expiredFor]);
      return { id, key };
    };
    const resolve = (proof) => admin.query(`select (whimwren_private.resolve_binding($1,'context:read','global')).id`, [proof]);
    const present = (proof) => admin.query(`select whimwren_private.issuer_resolve_identity_v1($1,'authorization') r`, [proof]);
    const functions = async () => Object.fromEntries((await admin.query(`select p.oid::regprocedure::text sig, pg_get_functiondef(p.oid) def,
        array(select r.rolname from pg_roles r where r.rolname in ('anon','authenticated','service_role','clued_worker_gateway','whimwren_worker_gateway')
          and has_function_privilege(r.oid,p.oid,'EXECUTE') order by 1) callers
      from pg_proc p where p.pronamespace in ('public'::regnamespace,'whimwren_private'::regnamespace) and p.prokind='f'`))
      .rows.map((r) => [r.sig, { def: r.def, callers: r.callers }]));
    const rows = async () => ({
      bindings: (await admin.query('select * from public.whimwren_agent_bindings order by id')).rows,
      issuers: (await admin.query('select * from whimwren_private.issuer_credentials_v1 order by issuer_id, generation')).rows,
    });

    const proofs = { old: hex(), current: hex(), live: hex(), expired: hex(), retired: hex(), withdrawn: hex() };
    const old = await bind(cv1(proofs.old));
    const current = await bind(proofs.current);
    assert.deepEqual([old.token_hash, current.token_hash], [cv1(proofs.old), cv2(proofs.current)]);
    await issuer(cv1(proofs.expired), 'active', '1 day');
    await issuer(cv1(proofs.retired), 'retired');
    const withdrawn = await issuer(cv1(proofs.withdrawn));
    await admin.query('update whimwren_private.authorization_issuers_v12 set revoked_at=now() where token_hash=$1', [withdrawn.key]);
    const live = await issuer(cv1(proofs.live));

    await t.test('the file stops while an issuer in use is stored as cv1, and names only that one', async () => {
      const before = [await functions(), await rows()];
      await assert.rejects(admin.query(sql), (error) => {
        assert.equal(error.message, `whimwren_cv1_stop_live_issuer: ${live.id} generation 1`);
        return true;
      });
      assert.deepEqual([await functions(), await rows()], before, 'nothing changed');
    });

    await present(proofs.live);
    assert.equal((await one('select verifier from whimwren_private.issuer_credentials_v1 where issuer_id=$1', [live.id])).verifier, cv2(proofs.live),
      'presented once, the issuer is cv2');
    const before = { functions: await functions(), rows: await rows() };
    let after;

    await t.test('afterwards cv2 credentials work, cv1 ones are refused, and no row changed', async () => {
      await admin.query(sql);
      after = await functions();
      assert.deepEqual(await rows(), before.rows);
      const list = async (value) => (await one('select whimwren_private.credential_verifiers_v2($1) v', [value])).v;
      const proof = hex();
      assert.deepEqual(await list(proof), [cv2(proof)]);
      assert.deepEqual(await list('x'), ['cv0:']);
      assert.equal((await resolve(proofs.current)).rows[0].id, current.id);
      await present(proofs.live);
      await assert.rejects(resolve(proofs.old), refused);
      for (const name of ['expired', 'retired', 'withdrawn']) await assert.rejects(present(proofs[name]), `${name} issuer`);
      assert.deepEqual(await rows(), before.rows, 'presenting converts nothing any more');
      assert.equal((await bind(proof)).token_hash, cv2(proof), 'new credentials are cv2 as before');
    });

    await t.test('an internal proof still stands for a stored cv1 value inside its transaction', async () => {
      await admin.query('begin');
      try {
        const internal = (await one('select whimwren_private.credential_internal_proof_v1($1) p', [cv1(proofs.old)])).p;
        assert.equal((await resolve(internal)).rows[0].id, old.id, 'a revocation or a list can still name the old row');
      } finally { await admin.query('rollback'); }
    });

    await t.test('the conversion parts are gone and every other function is unchanged apart from its call to them', async () => {
      const gone = Object.keys(before.functions).filter((sig) => !(sig in after));
      assert.deepEqual(gone.map((sig) => sig.replace(/^public\./, '')).sort(), ['whimwren_issuer_present_v1(text,text)', 'whimwren_private.credential_upgrade_apply_v2()',
        'whimwren_private.credential_upgrade_binding_v2(text)', 'whimwren_private.credential_verifier_v1(text)',
        'whimwren_private.issuer_credential_upgrade_apply_v2()', 'whimwren_private.issuer_credential_upgrade_v2(uuid,bigint,text,text)']
        .filter((sig) => sig in before.functions).sort());
      const changed = Object.keys(after).filter((sig) => after[sig].def !== before.functions[sig]?.def);
      assert.equal(changed.length, 10, changed.join(', '));
      for (const sig of changed) {
        assert.deepEqual(after[sig].callers, before.functions[sig].callers, `${sig}: same callers`);
        assert.doesNotMatch(after[sig].def, /credential_upgrade|clued\.credential-verifier|\^cv1:/, sig);
      }
      assert.equal((await one(`select count(*)::int n from pg_class where relnamespace='whimwren_private'::regnamespace and relname like '%credential_upgrades_v2'`)).n, 0);
      await assert.rejects(admin.query('update whimwren_private.issuer_credentials_v1 set verifier=$2 where issuer_id=$1', [live.id, cv2(hex())]),
        /issuer_credential_history_immutable/);
    });

    await t.test('the rollback brings the old definitions back, a cv1 credential works and converts again, and the file applies again', async () => {
      await admin.query(rollbackSql);
      const restored = await functions();
      const expected = Object.fromEntries(Object.entries(before.functions).filter(([sig]) => !sig.includes('issuer_present')));
      assert.deepEqual(restored, expected);
      for (const role of ['anon', 'authenticated', 'service_role']) {
        assert.equal((await one(`select has_table_privilege($1,'whimwren_private.credential_upgrades_v2','SELECT,INSERT,UPDATE,DELETE')
          or has_table_privilege($1,'whimwren_private.issuer_credential_upgrades_v2','SELECT,INSERT,UPDATE,DELETE') yes`, [role])).yes, false, role);
      }
      assert.equal((await resolve(proofs.old)).rows[0].id, old.id);
      assert.equal((await one('select token_hash from public.whimwren_agent_bindings where id=$1', [old.id])).token_hash, cv2(proofs.old));
      await admin.query(sql);
      assert.deepEqual(await functions(), after);
    });
  } finally {
    await admin?.end().catch(() => {});
    await stopCluster(server);
    await fs.rm(directory, { recursive: true, force: true });
  }
});
