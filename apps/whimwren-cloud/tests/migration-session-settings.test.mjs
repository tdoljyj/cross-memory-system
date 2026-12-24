import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { SESSION_SETTING_ALLOWED, sessionSettingStatements } from '../scripts/migration-session-settings.mjs';

const migrations = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../supabase/migrations');

test('a top-level session-level timeout is found', () => {
  assert.deepEqual(sessionSettingStatements("set statement_timeout = '30s'; create table t(x int);"),
    ["set statement_timeout = ''"]);
  assert.deepEqual(sessionSettingStatements("SET lock_timeout TO '5s';\nset session idle_in_transaction_session_timeout = 0;"),
    ["set lock_timeout to ''", 'set session idle_in_transaction_session_timeout = 0']);
});

test('a scoped limit, a function setting, a comment or a literal is not', () => {
  assert.deepEqual(sessionSettingStatements(`begin; set local statement_timeout = '30s'; set local lock_timeout = '5s';
    create function f() returns int language sql set statement_timeout = '3s' as $$ set statement_timeout = '1s'; select 1 $$;
    -- set statement_timeout = '30s';
    /* set lock_timeout = '5s'; */
    select 'set statement_timeout = 1'; alter role r set statement_timeout = '9s'; commit;`), []);
});

test('no migration but the allowed one sets a session-level timeout', () => {
  const found = readdirSync(migrations).filter((name) => name.endsWith('.sql')).sort()
    .map((name) => ({ name, statements: sessionSettingStatements(readFileSync(path.join(migrations, name), 'utf8')) }))
    .filter(({ statements }) => statements.length > 0);
  const refused = found.filter(({ name }) => !SESSION_SETTING_ALLOWED.has(name));
  assert.deepEqual(refused, [], 'use `set local` inside the migration\'s transaction or `set` on the function instead');
  // The exception stays only while the file does what it is excepted for.
  assert.deepEqual(found.map(({ name }) => name), [...SESSION_SETTING_ALLOWED]);
});
