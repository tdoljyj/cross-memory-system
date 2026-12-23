// Session-level timeouts in a migration (Task d6886c61).
//
// The release migrate mode applies each migration file in its own psql session
// (whimwren-cloud-production-release.yml), so a top-level `set statement_timeout`
// ends with the file there. The database tests apply the whole chain on one
// connection and then seed fixtures on it, so the same `set` stays on that
// connection and caps statements no migration owns (two production-schema
// fixtures were cancelled at 30s on a slow runner, 57014). A migration that
// needs a limit scopes it: `set local` inside its transaction, or `set` on the
// function. This finds the top-level session-level ones.
import { stripSql } from './release-migration-compat.mjs';

const SESSION_SETTING = /^set\s+(?:session\s+)?(statement_timeout|lock_timeout|idle_in_transaction_session_timeout)\b/;

// The top-level statements of `text` that set one of those timeouts for the
// session, in order, as stripped lower-case SQL (literals become '').
// Comments, literals and function bodies are removed first, so a function's
// own `set` clause or a body that mentions one never counts.
export function sessionSettingStatements(text) {
  return stripSql(text).split(';').map((statement) => statement.trim())
    .filter((statement) => SESSION_SETTING.test(statement));
}

// Applied in production before this rule; the release compares each applied
// migration's statements by md5, so the file cannot change.
export const SESSION_SETTING_ALLOWED = new Set(['20260907172309_retire_context_ownership_publication_v11.sql']);
