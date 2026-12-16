// B5b: tests are written with the new whimwren_* names. A test that builds its database only up to
// a migration before the rename (`through`, or a check in the middle of the chain) still has the old
// clued_* names there. getPgClient (pg-cluster-fixture.mjs) wraps every client: while the database has
// no whimwren_private schema, what goes in is translated to the old names and what comes back to the new
// ones; roles, identity sequences, indexes and the rest that keep their old names are left alone. Once the
// rename migration has run, nothing is translated. The rename migration itself is never translated.
import { createHash } from 'node:crypto';
import tokenList from './legacy-name-tokens.json' with { type: 'json' };
const tokens = new Set(tokenList);
// The single place that names the rename migration: a test that replays history only builds up to just before it.
export const EXPAND_MIGRATION = '20261217000000_whimwren_db_rename_expand_v1.sql';
// The approved review hash of a function body does not change with the rename: a body read before the expand
// (already translated back to new names) and the rewritten body read after it both reduce to the original text.
export const legacyDigest = text => createHash('sha256').update(toLegacy(text)).digest('hex');
export const toLegacy = s => s.replace(/\bwhimwren_[a-z0-9_]+\b/g, m => 'clued_' + m.slice(9));
export const fromLegacy = s => s.replace(/\bclued_(private|storage_source|watchdog)\b/g, 'whimwren_$1')
  .replace(/\bclued_[a-z0-9_]+\b/g, m => tokens.has(m) ? 'whimwren_' + m.slice(6) : m);
const mapDeep = (v, f) => typeof v === 'string' ? f(v) : Array.isArray(v) ? v.map(x => mapDeep(x, f))
  : v && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype ? Object.fromEntries(Object.entries(v).map(([k, x]) => [f(k), mapDeep(x, f)])) : v;
// A jsonb snapshot read before the expand keeps the old names in its keys and strings; the rename branch tests are
// written with the new names, so translate a whole decoded payload the same way a row string is translated.
export const fromLegacyDeep = v => mapDeep(v, fromLegacy);
export const toLegacyDeep = v => mapDeep(v, toLegacy);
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
    if (expanded || sql.includes('$expand$')) return query(q, args);
    const text = toLegacy(sql);
    let r;
    try { r = await query(typeof q === 'string' ? text : { ...q, text }, args && mapDeep(args, toLegacy)); }
    catch (error) {
      // an error names the old objects the same way: a test that matches the message expects the new names
      for (const k of ['message', 'detail', 'hint', 'where', 'schema', 'table', 'constraint']) if (typeof error?.[k] === 'string') error[k] = fromLegacy(error[k]);
      throw error;
    }
    for (const x of Array.isArray(r) ? r : [r]) if (x.rows) x.rows = x.rows.map(row => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, typeof v === 'string' ? fromLegacy(v) : Array.isArray(v) ? v.map(e => typeof e === 'string' ? fromLegacy(e) : e) : v]))); // top-level names only: json payloads the Worker reads stay as the database wrote them
    return r;
  };
  return client;
}
