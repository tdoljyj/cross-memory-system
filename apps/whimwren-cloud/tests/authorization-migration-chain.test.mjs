import { stopCluster, startCluster, EPHEMERAL_POSTGRES_FLAGS, EPHEMERAL_INITDB_FLAGS } from './cluster-cleanup.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import test from 'node:test';
import { newCluster } from './pg-cluster-fixture.mjs';

// Production's authenticator preloads safeupdate: through PostgREST an UPDATE or DELETE without WHERE is refused with
// "UPDATE requires a WHERE clause" (hosted train run 46597984120, Task cd7bb659). The test cluster does not load it, so
// every function body in public and clued_private is read here instead: comments and literals out (the function body
// itself kept, quoted literals inside it out), then each update ... set / delete from statement up to its ';' or its
// enclosing ')' must carry a top-level WHERE. "on conflict ... do update set" and "for update" are not statements.
function sqlCode(def) {
  let out = '', i = 0, bodyTag = null, bodyDone = false;
  while (i < def.length) {
    const c = def[i], n = def[i + 1];
    if (c === '-' && n === '-') { const e = def.indexOf('\n', i); i = e < 0 ? def.length : e; continue; }
    if (c === '/' && n === '*') {
      let depth = 1; i += 2;
      while (i < def.length && depth) {
        if (def.startsWith('/*', i)) { depth++; i += 2; } else if (def.startsWith('*/', i)) { depth--; i += 2; } else i++;
      }
      out += ' '; continue;
    }
    if (c === "'") {
      const escaped = /(^|[^\w$])[eE]$/.test(out);
      i++;
      while (i < def.length) {
        if (escaped && def[i] === '\\') { i += 2; continue; }
        if (def[i] === "'") { if (def[i + 1] === "'") { i += 2; continue; } i++; break; }
        i++;
      }
      out += "''"; continue;
    }
    if (c === '"') { const e = def.indexOf('"', i + 1); const end = e < 0 ? def.length : e + 1; out += def.slice(i, end); i = end; continue; }
    if (c === '$' && !/[\w$]/.test(def[i - 1] ?? '')) {
      const tag = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(def.slice(i, i + 64))?.[0];
      if (tag) {
        if (bodyTag === null && !bodyDone) { bodyTag = tag; i += tag.length; out += ' '; continue; }
        if (tag === bodyTag) { bodyTag = null; bodyDone = true; i += tag.length; out += ' '; continue; }
        const e = def.indexOf(tag, i + tag.length);
        i = e < 0 ? def.length : e + tag.length; out += "''"; continue;
      }
    }
    out += c; i++;
  }
  return out;
}
function writesWithoutWhere(def) {
  const code = sqlCode(def).toLowerCase(), found = [];
  const start = /\b(?:update\s+(?:only\s+)?[\w."]+(?:\s+(?:as\s+)?(?!set\b)[\w"]+)?\s+set\b|delete\s+from\b)/g;
  for (let m; (m = start.exec(code));) {
    if (/\bdo\s*$/.test(code.slice(Math.max(0, m.index - 16), m.index))) continue;
    let depth = 0, top = '', j = m.index;
    for (; j < code.length; j++) {
      const ch = code[j];
      if (ch === '(') depth++;
      else if (ch === ')') { if (depth === 0) break; depth--; }
      else if (ch === ';' && depth === 0) break;
      top += depth === 0 ? ch : ' ';
    }
    if (!/\bwhere\b/.test(top)) found.push(code.slice(m.index, j).replace(/\s+/g, ' ').trim().slice(0, 80));
  }
  return found;
}

// Compatibility of the complete committed migration order, separate from the
// authorization suite's deliberately small M1 fixture. Never targets a service.
for (const profile of ['complete-repository', 'production-installed-shape']) test(profile + ': retired baseline upgrades to successor without reviving old surfaces', { timeout: 180000 }, async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'whimwren-migration-chain-'));
  const server = newCluster({ databaseDir: directory, user: 'postgres', password: crypto.randomBytes(32).toString('hex'), persistent: false, initdbFlags: [...EPHEMERAL_INITDB_FLAGS], postgresFlags: [...EPHEMERAL_POSTGRES_FLAGS], onLog() {}, onError(message) { process.stderr.write(message + '\n'); } });
  let db;
  try {
    await startCluster(server); db = server.getPgClient(); await db.connect();
    await db.query(`create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls; create role authenticator nologin noinherit;
      create schema auth; create schema extensions; create extension pgcrypto with schema extensions;
      create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz);
      create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
      create function auth.jwt() returns jsonb language sql stable as $$select coalesce(nullif(current_setting('request.jwt.claims',true),''),'{}')::jsonb$$;
      grant usage on schema auth,extensions to anon,authenticated,service_role;
      grant execute on function auth.uid(),auth.jwt() to anon,authenticated,service_role;`);
    const names = (await fs.readdir('supabase/migrations')).filter(n => n.endsWith('.sql') && (profile === 'complete-repository' || !n.includes('p5_'))).sort();
    for (const name of names) {
      try { await db.query(await fs.readFile(path.join('supabase/migrations', name), 'utf8')); }
      catch (error) { throw new Error(`Migration ${name}: ${error.message}`, { cause: error }); }
    }
    assert.ok(names.includes('20260907173031_clued_connection_authorization_v12.sql'));
    assert.ok(names.indexOf('20260907172309_retire_context_ownership_publication_v11.sql') < names.indexOf('20260907173030_clued_development_context_runtime_v14.sql'));
    const shape = (await db.query(`select
      to_regclass('clued_private.context_spaces_v11') is null old_absent,
      to_regclass('clued_private.context_publications_v11') is null publication_absent,
      to_regclass('whimwren_private.development_spaces_v14') is not null successor_present,
      to_regprocedure('public.whimwren_context_owner(jsonb)') is null old_owner_absent,
      to_regprocedure('public.whimwren_development_owner_v14(jsonb)') is not null successor_owner_present`)).rows[0];
    for (const [name, valid] of Object.entries(shape)) assert.equal(valid, true, name);
    assert.ok((await db.query("select to_regprocedure('public.whimwren_authorization_status_v12(text)') is not null ready")).rows[0].ready);
    await t.test('no function updates or deletes without WHERE (production safeupdate)', async () => {
      const functions = (await db.query(`select p.oid::regprocedure::text as name, pg_get_functiondef(p.oid) as def
        from pg_proc p join pg_namespace n on n.oid = p.pronamespace join pg_language l on l.oid = p.prolang
        where n.nspname in ('public', 'clued_private') and l.lanname in ('plpgsql', 'sql') and p.prokind in ('f', 'p')
        order by 1`)).rows;
      assert.ok(functions.length > 0);
      const hits = functions.flatMap(({ name, def }) => writesWithoutWhere(def).map(statement => `${name}: ${statement}`));
      assert.deepEqual(hits, [], `refused under safeupdate (${hits.length}):
${hits.join('\n')}`);
    });
  } finally {
    if (db) await db.end();
    await stopCluster(server);
  }
});
