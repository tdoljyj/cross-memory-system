#!/usr/bin/env node
// Capacity gate before a production migration (FABLE-prod-db-shrink-v2-20261124 §8, B3).
//
//   node scripts/migration-size-gate.mjs --size-bytes <n> --files <a.sql,b.sql>
//
// The release workflow's migrate mode reads pg_database_size with the migration
// login and runs this before the encrypted backup, so a refused migration costs
// no full backup. This command reads no database; it only decides:
//   - below THRESHOLD_BYTES: pass;
//   - at or above it: refuse every file with a statement that adds storage
//     (create table, create table ... as, select ... into, create materialized
//     view, create [unique] index, alter table ... add column / add primary key,
//     unique or exclude), with file, line and statement;
//   - except a file that declares, on its own comment line before its first
//     statement, `-- whimwren-release: shrink <reason>` and adds indexes only.
// Statements are found with the migration tokenizer (scripts/ci/sql-tokens.mjs):
// top-level SQL, DO bodies and the text of a literal EXECUTE in a DO body are
// judged; function bodies are not (they run when called, not when the file is
// applied). A DO body that EXECUTEs anything but one literal is judged by every
// string literal of that body instead (§12): a literal that holds an adding
// statement at its start or after a semicolon refuses the file. A literal is read
// as a fragment: an unclosed $tag$ or /* in it is one word and the text after it is
// judged (§14.3). In such a body a literal that starts with `add` continues an
// `alter table` literal of the body, one that starts with a code word continues a
// `create` literal (§14.1, §14.2), and in text from a literal a placeholder where
// the created object's type belongs (`create %s ...`) is an addition, `create ?`,
// that no shrink declaration covers (§14.2). SELECT ... INTO counts only in the
// file's top-level SQL, never in text from a literal (§13): EXECUTE refuses it
// (0A000, tests/migration-size-gate-db.test.mjs) and in a function body it assigns
// variables. A file the tokenizer cannot read is refused at or above the
// threshold and passes with a warning below it.
// There is no option to change the threshold. Exit 0 pass, 1 refused, 2 usage.
// At or above WARNING_BYTES (80%) one ::warning:: line is printed; the exit code is unaffected.
//
// judgeRewrites (Task 204962b1) is the static check migration-size-gate.test.mjs runs on new migrations: an UPDATE
// without WHERE on a permanent table leaves a dead copy of every row, so the same file has to CLUSTER that table
// afterwards. It reads top-level SQL, DO bodies and literal EXECUTE (also the literal format of EXECUTE format).
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { sqlTokens } from '../../../scripts/ci/sql-tokens.mjs';

const LIMIT_BYTES = 500 * 1024 * 1024;
export const THRESHOLD_BYTES = Math.floor(LIMIT_BYTES * 0.85);
export const WARNING_BYTES = Math.floor(LIMIT_BYTES * 0.8);

const SHRINK_LINE = /^\s*--\s*(?:whimwren|clued)-release:\s*shrink\s+(\S.*?)\s*$/;
// The declaration counts only as a full-line comment before the first
// statement (as release-migration-compat.mjs reads `breaking`).
export function shrinkReason(text) {
  for (const line of String(text).split(/\r?\n/)) {
    const marker = SHRINK_LINE.exec(line);
    if (marker) return marker[1];
    if (line.trim() && !/^\s*--/.test(line)) return null;
  }
  return null;
}

const isCode = (token, ...values) => token?.kind === 'code' && (values.length === 0 || values.includes(token.value));
// Where a statement may start: the beginning of a text, after `;`, or inside a
// plpgsql body after the words that open a statement list.
const STATEMENT_OPENERS = [';', 'begin', 'then', 'else', 'loop'];
const atStatementStart = (tokens, index) => index === 0 || isCode(tokens[index - 1], ...STATEMENT_OPENERS);

function statementEnd(tokens, start) {
  let depth = 0;
  for (let index = start; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (!isCode(token)) continue;
    if (token.value === '(' || token.value === '[') depth += 1;
    else if (token.value === ')' || token.value === ']') depth -= 1;
    else if (token.value === ';' && depth === 0) return index;
  }
  return tokens.length;
}

// Tokens of one statement at parenthesis depth 0, with their index.
function* topLevel(tokens) {
  let depth = 0;
  for (const [index, token] of tokens.entries()) {
    if (isCode(token, ')', ']')) depth -= 1;
    if (depth === 0) yield [index, token];
    if (isCode(token, '(', '[')) depth += 1;
  }
}

function render(tokens) {
  return tokens.slice(0, 10).map((token) => (token.kind === 'code' ? token.value
    : token.kind === 'identifier' ? `"${token.value}"` : "'…'")).join(' ').replace(/ \. /g, '.');
}

function createKind(statement, fromLiteral = false) {
  let index = 1;
  if (isCode(statement[index], 'or') && isCode(statement[index + 1], 'replace')) index += 2;
  if (isCode(statement[index], 'global', 'local')) index += 1;
  if (isCode(statement[index], 'temp', 'temporary')) return null;
  if (isCode(statement[index], 'unlogged')) index += 1;
  if (isCode(statement[index], 'table')) return 'table';
  if (isCode(statement[index], 'materialized') && isCode(statement[index + 1], 'view')) return 'materialized view';
  if (isCode(statement[index], 'unique')) index += 1;
  if (isCode(statement[index], 'index')) return 'index';
  if (fromLiteral && isCode(statement[index], '%')) return 'create ?';
  return null;
}

function alterTableKinds(statement) {
  const kinds = [];
  for (const [index, token] of topLevel(statement)) {
    if (!isCode(token, 'add')) continue;
    const next = statement[index + 1];
    if (isCode(next, 'constraint')) {
      if (isCode(statement[index + 3], 'primary', 'unique', 'exclude')) kinds.push('add constraint');
    } else if (isCode(next, 'primary', 'unique', 'exclude')) kinds.push('add constraint');
    else if (!isCode(next, 'check', 'foreign', 'generated', 'not')) kinds.push('add column');
  }
  return kinds;
}

// SELECT ... INTO <table> in top-level SQL creates a table (in plpgsql it assigns
// variables; through EXECUTE PostgreSQL refuses it).
function selectIntoKind(statement) {
  const words = [...topLevel(statement)];
  const verb = statement[0].value === 'with'
    ? words.find(([index, token]) => index > 0 && isCode(token, 'select', 'insert', 'update', 'delete', 'merge'))
    : words[0];
  if (!verb || !isCode(verb[1], 'select')) return null;
  const into = words.find(([index, token]) => index > verb[0] && isCode(token, 'into'));
  if (!into) return null;
  return isCode(statement[into[0] + 1], 'temp', 'temporary') ? null : 'select into';
}

function bodyOfDo(tokens, index) {
  if (isCode(tokens[index - 1], 'do')) return true;
  return isCode(tokens[index - 2], 'language') && isCode(tokens[index - 3], 'do');
}

// Both kinds of string literal: the tokenizer marks an escape string (E'...') with
// a backslash 'escaped literal' and leaves its escapes in place.
const isLiteral = (token) => token?.kind === 'literal' || token?.kind === 'escaped literal';
// The text of a literal as PostgreSQL reads it. Escapes are undone (\', \\, octal,
// hex and Unicode escapes); an escaped or decoded line break, tab, backspace or
// form feed becomes a space, so the lines reported stay the lines of the file.
const ESCAPE = /\\(?:([0-7]{1,3})|x([0-9A-Fa-f]{1,2})|u([0-9A-Fa-f]{4})|U([0-9A-Fa-f]{8})|([\s\S]))/g;
const BLANK = { b: ' ', f: ' ', n: ' ', r: ' ', t: ' ' };
function literalText(token) {
  if (token.kind !== 'escaped literal') return token.value;
  return token.value.replace(ESCAPE, (match, octal, hex, u4, u8, other) => {
    if (other !== undefined) return BLANK[other] ?? other;
    const code = parseInt(octal ?? hex ?? u4 ?? u8, octal ? 8 : 16);
    const char = code <= 0x10ffff ? String.fromCodePoint(code) : '';
    return /[\n\r\t\b\f]/.test(char) ? ' ' : char;
  });
}

// A string literal judged as the SQL it holds, read as a fragment (§14.3); its
// tokens are returned for the continuation rule of scanDo.
function scanLiteral(token, additions) {
  const tokens = sqlTokens(literalText(token), token.line, true);
  scan(tokens, false, additions, null, true);
  return tokens;
}
const opens = (tokens, ...words) => tokens.some((token, index) => atStatementStart(tokens, index)
  && words.every((word, at) => isCode(tokens[index + at], word)));

// A DO body: its statements, and, when it executes anything but one literal, every
// string literal of the body (FABLE-prod-db-shrink-v2-20261124 §12): the statement
// it builds is written in one of them (a constant, a format or replace argument).
// A statement built from several of them is judged by continuation (§14.1, §14.2):
// when one literal opens `alter table`, a literal starting with `add`, up to its
// first semicolon, is judged as the rest of an alter table; when one opens
// `create`, a literal starting with a code word is judged as the rest of a create.
function scanDo(tokens, additions) {
  const body = { dynamic: false, judged: new Set() };
  scan(tokens, true, additions, body);
  if (!body.dynamic) return;
  const pieces = tokens.filter((token) => isLiteral(token) && !body.judged.has(token))
    .map((token) => scanLiteral(token, additions));
  const create = pieces.filter((piece) => opens(piece, 'create'));
  const alter = pieces.filter((piece) => opens(piece, 'alter', 'table'));
  for (const piece of pieces) {
    if (!isCode(piece[0])) continue;
    const head = piece.slice(0, statementEnd(piece, 0));
    const add = (kind) => additions.push({ kind, line: piece[0].line, statement: `… ${render(head)}` });
    if (create.some((other) => other !== piece)) {
      const kind = createKind([piece[0], ...head]);
      if (kind) add(kind);
    }
    if (isCode(piece[0], 'add') && alter.some((other) => other !== piece)) alterTableKinds(head).forEach(add);
  }
}

function scan(tokens, plpgsql, additions, body = null, fromLiteral = false) {
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (isLiteral(token) && bodyOfDo(tokens, index)) {
      scanDo(sqlTokens(literalText(token), token.line), additions);
      continue;
    }
    if (token.kind !== 'code' || !atStatementStart(tokens, index)) continue;
    const end = statementEnd(tokens, index);
    const statement = tokens.slice(index, end);
    const add = (kind) => additions.push({ kind, line: token.line, statement: render(statement) });
    if (token.value === 'create') {
      const kind = createKind(statement, fromLiteral);
      if (kind) add(kind);
    } else if (token.value === 'alter' && isCode(statement[1], 'table')) {
      alterTableKinds(statement).forEach(add);
    } else if (!plpgsql && !fromLiteral && (token.value === 'select' || token.value === 'with')) {
      const kind = selectIntoKind(statement);
      if (kind) add(kind);
    } else if (plpgsql && token.value === 'execute') {
      let stop = statement.findIndex((part, at) => at > 0 && isCode(part, 'using', 'into'));
      if (stop < 0) stop = statement.length;
      const argument = statement.slice(1, stop);
      if (argument.length === 1 && isLiteral(argument[0])) {
        body?.judged.add(argument[0]);
        scanLiteral(argument[0], additions);
      } else if (body) {
        body.dynamic = true;
      }
    }
  }
}

// One file: its shrink declaration, every statement that adds storage, and the
// tokenizer's error when it cannot read the file.
export function judgeMigration(text) {
  const shrink = shrinkReason(text);
  try {
    const additions = [];
    scan(sqlTokens(String(text)), false, additions);
    return { shrink, additions };
  } catch (error) {
    return { shrink, additions: [], error: error.message };
  }
}

// One part of a name. `%I`, `%s` and `%1$I` of a format literal read as `%`: the name is not in the file.
function namePart(tokens, at) {
  const token = tokens[at];
  if (isCode(token, '%')) return { name: '%', next: at + (isCode(tokens[at + 2], '$') ? 4 : 2) };
  const word = token?.kind === 'identifier' || (isCode(token) && /^[a-z_]/i.test(token.value));
  return word ? { name: token.value, next: at + 1 } : null;
}

// A table name at `index`: [only] [schema.]table. Unquoted words are already lower case.
function tableAt(tokens, index) {
  const first = namePart(tokens, isCode(tokens[index], 'only') ? index + 1 : index);
  if (!first) return null;
  const second = isCode(tokens[first.next], '.') ? namePart(tokens, first.next + 1) : null;
  return second
    ? { table: { schema: first.name, name: second.name }, next: second.next }
    : { table: { name: first.name }, next: first.next };
}

// Where a name has no schema on one side, the table names alone are compared.
const sameTable = (a, b) => a.name === b.name && (!a.schema || !b.schema || a.schema === b.schema);

// `update <table> [*] [[as] alias] set` is an UPDATE statement, wherever it stands (also inside a WITH); `for update`,
// `before update on`, `grant update` and `on conflict do update set` do not have that form.
function updateAt(tokens, index) {
  const target = tableAt(tokens, index + 1);
  if (!target || target.table.name === 'set') return null;
  let at = target.next;
  if (isCode(tokens[at], '*')) at += 1;
  if (isCode(tokens[at], 'as')) at += 2;
  else if (!isCode(tokens[at], 'set')) at += 1;
  return isCode(tokens[at], 'set') ? { table: target.table, set: at } : null;
}

// A WHERE of this statement itself, not of a subquery: up to its `;` or the parenthesis that closes a WITH query.
function hasWhere(tokens, from) {
  let depth = 0;
  for (let index = from; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (!isCode(token)) continue;
    if (token.value === '(' || token.value === '[') depth += 1;
    else if (token.value === ')' || token.value === ']') depth -= 1;
    if (depth < 0 || (depth === 0 && token.value === ';')) return false;
    if (depth === 0 && token.value === 'where') return true;
  }
  return false;
}

// In file order: `temps` collects temporary tables, `events` the unfiltered updates and the clusters.
function walkRewrites(tokens, temps, events) {
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (isLiteral(token) && bodyOfDo(tokens, index)) {
      walkRewrites(sqlTokens(literalText(token), token.line), temps, events);
      continue;
    }
    if (token.kind !== 'code') continue;
    if (token.value === 'update') {
      const update = updateAt(tokens, index);
      if (update && !hasWhere(tokens, update.set)) {
        const head = tokens.slice(index, Math.min(statementEnd(tokens, index), index + 10));
        events.push({ table: update.table, line: token.line, statement: render(head) });
      }
    } else if (token.value === 'temp' || token.value === 'temporary') {
      if (!isCode(tokens[index + 1], 'table')) continue;
      const created = tableAt(tokens, isCode(tokens[index + 2], 'if') ? index + 5 : index + 2);
      if (created) temps.add(created.table.name);
    } else if (token.value === 'cluster' && atStatementStart(tokens, index)) {
      let at = index + 1;
      if (isCode(tokens[at], '(')) {
        while (at < tokens.length && !isCode(tokens[at], ')')) at += 1;
        at += 1;
      }
      if (isCode(tokens[at], 'verbose')) at += 1;
      const target = tableAt(tokens, at);
      if (target) events.push({ table: target.table, cluster: true });
    } else if (token.value === 'execute' && atStatementStart(tokens, index)) {
      // execute '…' and execute format('…', …): the literal holds the statement.
      const at = isCode(tokens[index + 1], 'format') && isCode(tokens[index + 2], '(') ? index + 3 : index + 1;
      if (isLiteral(tokens[at])) walkRewrites(sqlTokens(literalText(tokens[at]), tokens[at].line, true), temps, events);
    }
  }
}

// Every UPDATE without WHERE on a permanent table that no later CLUSTER of the same table follows.
export function judgeRewrites(text) {
  const temps = new Set();
  const events = [];
  walkRewrites(sqlTokens(String(text)), temps, events);
  const temporary = ({ schema, name }) => schema === 'pg_temp' || (!schema && temps.has(name));
  return events.filter((event, index) => !event.cluster && !temporary(event.table)
    && !events.slice(index + 1).some((later) => later.cluster && sameTable(later.table, event.table)))
    .map(({ table, line, statement }) => ({ table: table.schema ? `${table.schema}.${table.name}` : table.name, line, statement }));
}

const USAGE ='usage: node scripts/migration-size-gate.mjs --size-bytes <n> --files <a.sql,b.sql>';

function parseArguments(argv) {
  const values = {};
  for (let index = 0; index < argv.length; index += 2) {
    const [flag, value] = [argv[index], argv[index + 1]];
    if (!['--size-bytes', '--files'].includes(flag) || value === undefined || Object.hasOwn(values, flag)) return null;
    values[flag] = value;
  }
  const size = values['--size-bytes'];
  const files = (values['--files'] ?? '').split(',').filter(Boolean);
  if (!/^\d+$/.test(size ?? '') || !Number.isSafeInteger(Number(size)) || files.length === 0) return null;
  return { size: Number(size), files };
}

export function main(argv, { log = console.log, error = console.error } = {}) {
  const parsed = parseArguments(argv);
  if (!parsed) {
    error(USAGE);
    return 2;
  }
  const { size, files } = parsed;
  const judged = [];
  for (const file of files) {
    let text;
    try {
      text = readFileSync(file, 'utf8');
    } catch (cause) {
      error(`::error::容量门：读不到迁移文件 ${file}（${cause.code ?? cause.message}）`);
      return 1;
    }
    judged.push({ file, ...judgeMigration(text) });
  }
  const at = size >= THRESHOLD_BYTES;
  const where = `库 ${size} 字节，阈值 ${THRESHOLD_BYTES} 字节（500 MB 的 85%）`;
  if (size >= WARNING_BYTES) log(`::warning title=容量门::库 ${size} 字节，已到 500 MB 的 80%（${WARNING_BYTES} 字节）`);
  const refused = [];
  for (const { file, shrink, additions, error: unreadable } of judged) {
    if (unreadable) {
      if (at) {
        refused.push(file);
        error(`${file}: ${unreadable}`);
      } else {
        log(`::warning::容量门：${file} 无法按语句识别（${unreadable}）；库在阈值以下，放行`);
      }
      continue;
    }
    if (!at || additions.length === 0) continue;
    if (shrink && additions.every((item) => item.kind === 'index')) {
      log(`容量门：${file} 声明 shrink（${shrink}），只新增索引，放行`);
      continue;
    }
    refused.push(file);
    if (shrink) error(`${file}: 声明了 whimwren-release: shrink 的迁移只能新增索引（create index）`);
    for (const item of additions) error(`${file}:${item.line}: ${item.statement}`);
  }
  if (refused.length > 0) {
    error(`::error title=容量门::${where}，拒绝新增表、索引或列的迁移：${refused.map((file) => path.basename(file)).join(', ')}。先上线清理迁移（只删改、或声明 shrink 只建索引）把库降到阈值以下。生产没有变化。`);
    return 1;
  }
  log(`容量门：${where}；${at ? '所有文件都不新增存储' : '阈值以下'}，放行`);
  return 0;
}

if (import.meta.main) {
  process.exitCode = main(process.argv.slice(2));
}
