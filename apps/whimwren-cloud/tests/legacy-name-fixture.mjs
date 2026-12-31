// B5b: tests are written with the new whimwren_* names. A test that builds its database only up to
// a migration before the rename (`through`, or a check in the middle of the chain) still has the old
// clued_* names there. getPgClient (pg-cluster-fixture.mjs) wraps every client: while the database has
// no whimwren_private schema, what goes in is translated to the old names and what comes back to the new
// ones; roles, identity sequences, indexes and the rest that keep their old names are left alone. Once the
// rename migration has run, nothing is translated. The rename migration itself is never translated.
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import tokenList from './legacy-name-tokens.json' with { type: 'json' };
const tokens = new Set(tokenList);
// The single place that names the rename migration: a test that replays history only builds up to just before it.
export const EXPAND_MIGRATION = '20261217000000_whimwren_db_rename_expand_v1.sql';
// Migrations after the rename that leave a database without whimwren_private alone (they test for it as 'whim' || 'wren_private',
// so the old-name translation cannot touch the test): a replay on the old names skips them, so a test that runs the
// expand afterwards runs these too, in order, to reach the current shape.
export async function legacySkippedMigrations(migrationDir) {
  const names = (await fs.readdir(migrationDir)).filter(name => name.endsWith('.sql') && name > EXPAND_MIGRATION).sort();
  const skipped = [];
  for (const name of names) if ((await fs.readFile(path.join(migrationDir, name), 'utf8')).includes("'whim' || 'wren_private'")) skipped.push(name);
  return skipped;
}
// The strings only the database writes (proof prefixes, labels) are whimwren once 20261227080000 is in the chain; a
// suite that is still on the old names has not run it. The pattern is split so that toLegacy leaves it alone.
export async function internalStringBrand(admin) {
  return (await admin.query(`select exists(select 1 from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'whimwren_private' and strpos(p.prosrc, '''whim' || 'wren_srp_''') > 0) v`)).rows[0].v ? 'whimwren' : 'clued';
}
// The approved review hash of a function body does not change with the rename: a body read before the expand
// (already translated back to new names) and the rewritten body read after it both reduce to the original text.
export const legacyDigest = text => createHash('sha256').update(toLegacy(text)).digest('hex');
export const toLegacy = s => s.replace(/\bwhimwren_[a-z0-9_]+\b/g, m => 'clued_' + m.slice(9))
  .replace(/\b(ii_(?:pub|priv))_whimwren_/g, '$1_clued_');
export const fromLegacy = s => s.replace(/\b(ii_(?:pub|priv))_clued_/g, '$1_whimwren_').replace(/\bclued_(private|storage_source|watchdog)\b/g, 'whimwren_$1')
  .replace(/\bclued_[a-z0-9_]+\b/g, m => tokens.has(m) ? 'whimwren_' + m.slice(6) : m);
const mapDeep = (v, f) => typeof v === 'string' ? f(v) : Array.isArray(v) ? v.map(x => mapDeep(x, f))
  : v && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype ? Object.fromEntries(Object.entries(v).map(([k, x]) => [f(k), mapDeep(x, f)])) : v;
// A jsonb snapshot read before the expand keeps the old names in its keys and strings; the rename branch tests are
// written with the new names, so translate a whole decoded payload the same way a row string is translated.
export const fromLegacyDeep = v => mapDeep(v, fromLegacy);
export const toLegacyDeep = v => mapDeep(v, toLegacy);
// Stored values that were renamed, not objects: an old-name database only knows the old value, which means the same.
// Going in, toLegacy already turns the new value into the old one. Coming back, a json payload carries the old value;
// once this test process has sent the new value as a query argument (its callers have switched), the old one is read back as the new one.
// Until then the callers still send the old value and read it back unchanged.
const LEGACY_VALUES = new Map([['clued_resource', 'whimwren_resource']]);
const sentNewValues = new Set();
const noteNewValues = v => { if (typeof v === 'string') { for (const value of LEGACY_VALUES.values()) if (new RegExp(`\\b${value}\\b`).test(v)) sentNewValues.add(value); }
  else if (Array.isArray(v)) v.forEach(noteNewValues);
  else if (v && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype) Object.values(v).forEach(noteNewValues); };
const legacyValues = v => typeof v === 'string' ? (sentNewValues.has(LEGACY_VALUES.get(v)) ? LEGACY_VALUES.get(v) : v) : Array.isArray(v) ? v.map(legacyValues)
  : v && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, legacyValues(x)])) : v;
// The four database roles are renamed apart from the schema: the whimwren_ ones arrive with the role successor
// migrations, after the expand, and the clued_ ones are dropped by 20261231233000. A database stopped between the
// two only has clued_ roles, and a suite that replays an old migration on the full chain only has whimwren_ ones.
// So a statement that fails only because one spelling does not exist is run again with the other.
const ROLE_NAMES = 'worker_gateway|release_turing|storage_source_reader_v2|storage_source_runtime_v2';
const missingRole = new RegExp(`^role "(clued|whimwren)_(?:${ROLE_NAMES})" does not exist$`);
const mentionsRole = new RegExp(`\\b(?:clued|whimwren)_(?:${ROLE_NAMES})\\b`);
async function otherRoleSpelling(run, q, args) {
  const sql = typeof q === 'string' ? q : q.text;
  if (!mentionsRole.test(sql) && !mentionsRole.test(JSON.stringify(args ?? null))) return run(q, args);
  // Inside a transaction the failed statement must be undone before the retry; outside one the savepoint is refused and nothing needs it.
  const saved = await run('savepoint role_spelling').then(() => true, () => false);
  const done = () => saved ? run('release savepoint role_spelling').catch(() => {}) : undefined;
  try { const r = await run(q, args); await done(); return r; }
  catch (error) {
    // 22023 is what SET ROLE raises for a missing role, 42704 everything else.
    const from = (error?.code === '42704' || error?.code === '22023') && missingRole.exec(error.message)?.[1];
    if (!from) throw error;
    if (saved) await run('rollback to savepoint role_spelling');
    const to = from === 'clued' ? 'whimwren' : 'clued';
    const swap = v => v.replace(new RegExp(`\\b${from}_(${ROLE_NAMES})\\b`, 'g'), `${to}_$1`);
    const r = await run(typeof q === 'string' ? swap(q) : { ...q, text: swap(q.text) }, args && mapDeep(args, swap));
    await done();
    return r;
  }
}
export function legacyNameClient(client) {
  const query = client.query.bind(client);
  let expanded = false;
  client.legacyNames = () => !expanded;
  client.query = async (q, args) => {
    const sql = typeof q === 'string' ? q : q?.text;
    // A pg Query subclass (COPY and other streaming queries) must pass through untouched: spreading it
    // into a plain object would drop its protocol handlers. Only plain config objects can be translated.
    const plain = typeof q === 'string' || (q && typeof q === 'object' && Object.getPrototypeOf(q) === Object.prototype);
    if (typeof sql !== 'string' || typeof args === 'function' || !plain) return query(q, args);
    if (!expanded) {
      try { expanded = (await query('select to_regnamespace($1) is not null e', ['whimwren_private'])).rows[0].e; } catch { /* aborted transaction: keep the last answer */ }
    }
    if (sql.includes('$expand$')) return query(q, args);
    if (expanded) return otherRoleSpelling(query, q, args);
    noteNewValues(args);
    const text = toLegacy(sql);
    let r;
    try { r = await query(typeof q === 'string' ? text : { ...q, text }, args && mapDeep(args, toLegacy)); }
    catch (error) {
      // an error names the old objects the same way: a test that matches the message expects the new names
      for (const k of ['message', 'detail', 'hint', 'where', 'schema', 'table', 'constraint']) if (typeof error?.[k] === 'string') error[k] = fromLegacy(error[k]);
      throw error;
    }
    for (const x of Array.isArray(r) ? r : [r]) if (x.rows) x.rows = x.rows.map(row => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, typeof v === 'string' ? fromLegacy(v) : Array.isArray(v) ? v.map(e => typeof e === 'string' ? fromLegacy(e) : legacyValues(e)) : legacyValues(v)]))); // top-level names only: json payloads the Worker reads stay as the database wrote them, apart from the stored values in LEGACY_VALUES
    return r;
  };
  return client;
}
