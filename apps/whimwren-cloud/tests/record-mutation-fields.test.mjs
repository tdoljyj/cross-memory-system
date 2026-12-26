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
    const response = await handle(new Request('https://clued.example/mcp', {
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
  scope: 'project:00000000-0000-4000-8000-0000000000aa', idempotency_key: 'fixture-close-1' };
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
  assert.equal((await refused({ ...close, operation: 'constructor' })).expected_request, undefined);
});

test('undeclared field names are counted, never repeated', async () => {
  const error = await refused({ ...omit(close, 'id'), 'PRIVATE name': 1, mutation: { closure_summary, PRIVATE: 1 } });
  assert.equal(error.undeclared_field_count, 2);
  assert.ok(error.received_fields.includes('mutation.closure_summary'));
});

test('the published tool shows what a close needs, as frozen in the baseline', async () => {
  const response = await handle(new Request('https://clued.example/mcp', { method: 'POST', headers: { 'content-type': 'application/json' },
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
