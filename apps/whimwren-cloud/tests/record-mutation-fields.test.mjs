import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { build, stop } from 'esbuild';

// Task f0be28e2. The nine requests below are the ones refused on 2026-12-26 while an Agent
// closed two Tasks, field for field; only their text is shortened. Before the fix each answer
// named one fault, so six tries were needed to close one Task.
const directory = await mkdtemp(path.join(os.tmpdir(), 'whimwren-record-fields-'));
await build({ entryPoints: ['worker/continuity.ts'], outdir: directory, bundle: true,
  platform: 'node', format: 'esm', outExtension: { '.js': '.mjs' } });
stop();
const { handleContinuityRequest: handle } = await import(pathToFileURL(path.join(directory, 'continuity.mjs')));
const env = { SUPABASE_URL: 'https://storage.invalid', SUPABASE_PUBLISHABLE_KEY: 'fixture-public-key',
  PROJECT_VIEWS_V2: 'true', WHIMWREN_DB_GATEWAY_TOKEN: 'fixture-worker-gateway' };

async function send(input, answer = { status: 'committed' }) {
  const original = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (_url, init) => { sent.push(JSON.parse(init.body).p_input); return Response.json(answer); };
  try {
    const response = await handle(new Request('https://whimwren.example/mcp', {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer whimwren_bnd_${'f'.repeat(43)}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'whimwren_record_mutate', arguments: input } }),
    }), env);
    assert.equal(response.status, 200);
    return { result: (await response.json()).result, sent };
  } finally { globalThis.fetch = original; }
}
async function refused(input) {
  const { result, sent } = await send(input);
  assert.equal(result.isError, true, 'the request must be refused');
  assert.equal(sent.length, 0, 'a refused request must not reach the database');
  assert.equal(result.structuredContent.error.code, 'INVALID_RECORD_FIELDS');
  assert.equal(JSON.stringify(result).includes('PRIVATE'), false, 'no request text is echoed');
  return result.structuredContent.error;
}
const names = (error) => error.invalid_fields.map(({ field, error: code }) => `${field}:${code}`).sort();
const omit = (input, ...fields) => Object.fromEntries(Object.entries(input).filter(([key]) => !fields.includes(key)));

const id = '00000000-0000-4000-8000-000000000001';
const base = { operation: 'close', record_type: 'task', record_schema_version: 1, lifecycle_status: 'completed',
  scope: 'project:00000000-0000-4000-8000-0000000000aa', idempotency_key: 'fixture-close' };
const closure_summary = 'PRIVATE summary', confidence_reason = 'PRIVATE reason';
const close = { ...base, id, base_version: 1, authority: 'observed', confidence_reason, mutation: { closure_summary } };
const misplaced = 'closure_summary:belongs_inside_mutation';
const forbidden = (field) => `${field}:not_allowed_for_close_or_restore`;

const refusedOn20261226 = [
  ['#1', { ...base, id, authority: 'observed', closure_summary }, ['base_version', 'confidence_reason'], [misplaced]],
  ['#2', { ...base, id, authority: 'observed', confidence_reason, confidence: 0.9, closure_summary },
    ['base_version'], [misplaced, forbidden('confidence')]],
  ['#3', { ...base, id, authority: 'observed', confidence_reason, mutation: { closure_summary, closed_reason: 'PRIVATE' } },
    ['base_version'], []],
  ['#4', { ...base, base_version: 1, authority: 'observed', confidence_reason, closure_summary, source_refs: [id] },
    ['id'], [misplaced, forbidden('source_refs')]],
  ['#5', { ...base, base_version: 1, mutation: { closure_summary } }, ['authority', 'confidence_reason', 'id'], []],
  ['#6', { ...base, base_version: 1, mutation: { closure_summary }, observed_at: '2026-12-26T09:47:41Z' },
    ['authority', 'confidence_reason', 'id'], [forbidden('observed_at')]],
  ['#7', { ...base, base_version: 1, confidence_reason, mutation: { closure_summary } }, ['authority', 'id'], []],
  ['#8', { ...base, base_version: 1, authority: 'observed', closure_summary }, ['confidence_reason', 'id'], [misplaced]],
  ['#9', { ...base, base_version: 1, authority: 'observed', confidence_reason, mutation: { closure_summary } }, ['id'], []],
];
for (const [label, input, missing, invalid] of refusedOn20261226) {
  test(`${label} lists every fault in one answer`, async () => {
    const error = await refused(input);
    assert.deepEqual([...error.missing_fields].sort(), missing);
    assert.deepEqual(names(error), [...invalid].sort());
    assert.equal(error.expected_request.operation, 'close');
    assert.equal(error.received_fields.includes('authority'), 'authority' in input);
  });
}

test('a valid request for each operation reaches the database unchanged', async () => {
  const owner = { authority: 'user_explicit', user_confirmed: true };
  for (const input of [
    close,
    { ...close, ...owner },
    { ...close, mutation: undefined },
    // The database takes these too: spaces in a reason, and tabs, which btrim() keeps.
    { ...close, confidence_reason: ' ' }, { ...close, idempotency_key: '\t'.repeat(8) }, { ...close, base_version: '0x1' },
    { ...close, authority: 'inferred', confidence: 0.4 }, { ...close, field_mode: 'merge' },
    { ...close, base_version: '1' },
    omit({ ...close, operation: 'update', mutation: { type_fields: { execution_bucket: 'next' } } }, 'lifecycle_status'),
    { ...close, operation: 'update', lifecycle_status: 'active', source_refs: [], authority: 'inferred', confidence: 0.4 },
    { ...close, ...owner, operation: 'restore', lifecycle_status: 'active', reopen_reason: 'r', terminal_receipt_id: id, mutation: {} },
    { ...close, operation: 'reclassify_scope', lifecycle_status: 'active', scope: 'global', reclassification_reason: 'r' },
  ]) {
    const { result, sent } = await send(input);
    assert.equal(result.isError, false, JSON.stringify(result.structuredContent));
    assert.deepEqual(sent, [JSON.parse(JSON.stringify(input))]);
  }
});

test('a close whose only fault is a content field is left to the database, which knows the grant', async () => {
  const { sent } = await send({ ...close, source_refs: [] });
  assert.equal(sent.length, 1);
});

test('not sent and sent wrong are different answers', async () => {
  assert.deepEqual((await refused(omit(close, 'authority'))).invalid_fields, []);
  const wrong = await refused({ ...close, authority: 'PRIVATE', id: 'dff52a85', base_version: 0, lifecycle_status: 'active' });
  assert.deepEqual(wrong.missing_fields, []);
  assert.deepEqual(wrong.invalid_fields.map(({ field }) => field).sort(), ['authority', 'base_version', 'id', 'lifecycle_status']);
});

test('each operation names its own extra requirements', async () => {
  const restore = await refused({ ...close, operation: 'restore', mutation: {} });
  assert.deepEqual(restore.missing_fields, ['reopen_reason', 'terminal_receipt_id']);
  assert.deepEqual(names(restore), ['authority:restore_needs_user_explicit']);
  assert.deepEqual((await refused({ ...close, operation: 'reclassify_scope' })).missing_fields, ['reclassification_reason']);
  assert.deepEqual((await refused({ ...close, operation: 'update', authority: 'inferred' })).missing_fields, ['confidence']);
  assert.deepEqual(names(await refused({ ...close, authority: 'inferred' })),
    ['authority:inferred_needs_confidence_which_close_and_restore_do_not_accept']);
  const unconfirmed = await refused({ ...close, authority: 'user_explicit' });
  assert.deepEqual(names(unconfirmed), ['user_confirmed:authority_escalation_forbidden']);
  assert.match(unconfirmed.hint, /do not ask the Owner again/);
});

test('create and an unknown operation also get the whole list', async () => {
  const create = await refused({ operation: 'create', title: 'PRIVATE' });
  for (const field of ['authority', 'confidence_reason', 'idempotency_key', 'mutation', 'record_type', 'scope', 'source_refs']) {
    assert.ok(create.missing_fields.includes(field), field);
  }
  assert.deepEqual(names(create), ['title:belongs_inside_mutation']);
  assert.ok((await refused(omit(close, 'operation'))).missing_fields.includes('operation'));
  assert.equal(create.expected_request.operation, 'create');
  assert.equal((await refused({ ...close, operation: 'constructor' })).expected_request, undefined);
  const wrong = await refused({ ...omit(close, 'id', 'mutation'), operation: 'create', authority: 'inferred', base_version: 3 });
  assert.ok(wrong.missing_fields.includes('mutation') && wrong.missing_fields.includes('confidence'));
  assert.deepEqual(names(wrong), ['base_version:must_be_omitted_for_create', 'lifecycle_status:create_needs_active']);
});

test('wrong formats are listed with the missing field, not one per retry', async () => {
  const error = await refused({ ...omit(close, 'id'), scope: 'bogus', record_schema_version: 2, idempotency_key: 'x', field_mode: 'bogus',
    source_refs: 'x', confidence: 'x' });
  assert.deepEqual(error.missing_fields, ['id']);
  assert.deepEqual([...new Set(error.invalid_fields.map(({ field }) => field))].sort(),
    ['confidence', 'field_mode', 'idempotency_key', 'record_schema_version', 'scope', 'source_refs']);
  const inferred = await refused({ ...omit(close, 'id'), authority: 'inferred', confidence: 0.9 });
  assert.deepEqual(inferred.invalid_fields.map(({ field }) => field).sort(), ['authority', 'confidence']);
  const restore = await refused({ ...close, operation: 'restore', authority: 'user_explicit', user_confirmed: true,
    reopen_reason: 'r'.repeat(1001), terminal_receipt_id: '985c3c5e' });
  assert.deepEqual(restore.invalid_fields.map(({ field }) => field).sort(), ['reopen_reason', 'terminal_receipt_id']);
});

test('a mutation that is not an object is refused, since the database would commit and drop its text', async () => {
  for (const mutation of [[], 'x', JSON.stringify({ closure_summary }), 5, false]) {
    assert.deepEqual(names(await refused({ ...close, mutation })), ['mutation:must_be_object']);
  }
});

test('a restore without the Owner is never told how to confirm itself', async () => {
  const observed = await refused({ ...close, operation: 'restore', mutation: {} });
  assert.match(observed.expected_request.authority, /only when the Owner asked/);
  assert.notEqual(observed.expected_request.user_confirmed, true);
  assert.match((await refused({ ...close, operation: 'restore', authority: 'user_explicit' })).hint, /do not restore/);
});

test('an upstream 422 cannot put its own text or codes into the answer', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ error_code: 'INVALID_RECORD_FIELDS', missing_fields: ['id'], operation: 'close',
    received: { secret: 'PRIVATE', code: 'OVERRIDE', message: 'PRIVATE', missing_fields: ['PRIVATE'],
      received_fields: ['id', 'PRIVATE'], empty_fields: 'PRIVATE', undeclared_field_count: 'PRIVATE' } }, { status: 422 });
  try {
    const response = await handle(new Request('https://whimwren.example/mcp', { method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer whimwren_bnd_${'f'.repeat(43)}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'whimwren_record_mutate', arguments: close } }) }), env);
    const text = await response.text();
    assert.equal(text.includes('PRIVATE') || text.includes('OVERRIDE'), false);
    const { error } = JSON.parse(text).result.structuredContent;
    assert.deepEqual([error.missing_fields, error.received_fields, error.empty_fields, error.undeclared_field_count], [['id'], ['id'], [], 0]);
  } finally { globalThis.fetch = original; }
});

test('empty and host-added fields are not reported as sent by the Agent', async () => {
  const error = await refused({ ...close, authority: '', base_version: null, _meta: { host: 1 } });
  assert.deepEqual(error.missing_fields, ['authority', 'base_version']);
  assert.deepEqual([...error.empty_fields].sort(), ['authority', 'base_version']);
  assert.equal(error.received_fields.includes('authority'), false);
  assert.equal(error.undeclared_field_count, 0);
});

test('undeclared field names are counted, never repeated', async () => {
  const error = await refused({ ...omit(close, 'id'), 'PRIVATE name': 1, mutation: { closure_summary, PRIVATE: 1 } });
  assert.equal(error.undeclared_field_count, 2);
  assert.ok(error.received_fields.includes('mutation.closure_summary'));
});

test('the published tool shows what a close needs, as frozen in the baseline', async () => {
  const response = await handle(new Request('https://whimwren.example/mcp', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) }), env);
  const tool = (await response.json()).result.tools.find(({ name }) => name === 'whimwren_record_mutate');
  const example = JSON.parse(/Close example: (\{.*?\}\})/.exec(tool.description)?.[1] ?? 'null');
  const { sent } = await send(example);
  assert.equal(sent.length, 1, 'the published example must pass this check');
  assert.match(tool.inputSchema.properties.id.description, /Required for update, close, restore and reclassify_scope/);
  assert.match(tool.inputSchema.properties.base_version.description, /Required for update, close, restore and reclassify_scope/);
  const { readFile } = await import('node:fs/promises');
  const baseline = JSON.parse(await readFile(new URL('../evals/public-mcp/tools-list.baseline.json', import.meta.url), 'utf8'));
  const frozen = baseline.tools.find(({ name }) => name === 'whimwren_record_mutate');
  assert.equal(tool.description, frozen.description);
  assert.deepEqual(tool.inputSchema, frozen.inputSchema);
});

test('answers to new decisions reach the database unchanged, on the calls that may carry them', async () => {
  const decision_answers = [{ decisions: [`${id}@3`], answer: 'later', note: 'PRIVATE', left_to: 'PRIVATE' }];
  for (const input of [{ ...close, decision_answers }, { ...close, owner_decision: id }, { ...close, owner_decision: 'not_a_decision' }]) {
    const { result, sent } = await send(input);
    assert.notEqual(result.isError, true);
    assert.deepEqual(sent, [input]);
  }
  for (const wrong of [{ decision_answers: 'PRIVATE' }, { owner_decision: 'PRIVATE' }, { wording_only: 'PRIVATE' }]) {
    const { result } = await send({ ...close, ...wrong });
    assert.equal(JSON.stringify(result).includes('PRIVATE'), false);
  }
});

test('a resume states the new decisions before anything else', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ status: 'ok', checkpoint: null, new_decisions: { status: 'listed', count: 1, items: [] } });
  try {
    const response = await handle(new Request('https://whimwren.example/mcp', { method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer whimwren_bnd_${'f'.repeat(43)}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'whimwren_session_resume', arguments: { context_key: 'global' } } }) }), env);
    const { result } = await response.json();
    assert.equal(Object.keys(result.structuredContent)[0], 'new_decisions');
    assert.ok(result.content[0].text.startsWith('{"new_decisions"'));
  } finally { globalThis.fetch = original; }
});
