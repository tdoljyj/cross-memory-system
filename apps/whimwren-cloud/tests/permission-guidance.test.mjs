import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { build, stop } from 'esbuild';

const directory = await mkdtemp(path.join(os.tmpdir(), 'whimwren-permission-guidance-'));
await build({ entryPoints: ['worker/permission-guidance.ts'], outdir: directory, bundle: true,
  platform: 'node', format: 'esm', outExtension: { '.js': '.mjs' } });
stop();
const { permissionDenial } = await import(pathToFileURL(path.join(directory, 'permission-guidance.mjs')));
const project = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
const resources = (...args) => permissionDenial('insufficient_scope', ...args).error.suggested_request?.resources;

test('the missing context follows the arguments the database checks', () => {
  assert.deepEqual(resources('whimwren_record_mutate', { scope: `project:${project}` }, ['context:write']), [`permission:project:${project}/write`]);
  assert.deepEqual(resources('whimwren_session_resume', { context_key: 'profile' }, ['context:read']), ['permission:profile/read']);
  assert.deepEqual(resources('whimwren_append_event', { event_scope: `project:${project}` }, ['context:write']), [`permission:project:${project}/write`]);
  assert.deepEqual(resources('whimwren_decision_supersede', { replacement: { scope: `project:${project}` } }, ['context:write']), [`permission:project:${project}/write`]);
  assert.deepEqual(resources('whimwren_record_list', { level: 'project', project_id: project }, ['context:read']), [`permission:project:${project}/read`]);
  assert.deepEqual(resources('whimwren_board_read', { project_id: project, filter: 'todo' }, ['context:read']), [`permission:project:${project}/read`]);
  assert.deepEqual(resources('whimwren_board_write', { project_id: project }, ['context:write']), [`permission:project:${project}/write`]);
  assert.deepEqual(resources('whimwren_record_list', { level: 'profile' }, ['context:read']), ['permission:profile/read']);
  assert.deepEqual(resources('whimwren_search_context', {}, ['context:read']), ['permission:global/read']);
  // Search's scope is the search mode, not a context: context_key names it.
  assert.deepEqual(resources('whimwren_search_context', { scope: 'context', context_key: `project:${project}` }, ['context:read']),
    [`permission:project:${project}/read`]);
  assert.deepEqual(resources('whimwren_search_context', { scope: 'all' }, ['context:read']), ['permission:global/read']);
  assert.deepEqual(resources('whimwren_audit_receipts', {}, ['audit:read']), ['permission:global/audit']);
});

test('close and restore are their own actions', () => {
  assert.deepEqual(resources('whimwren_record_mutate', { operation: 'close', scope: 'global' }, ['context:write']), ['permission:global/close']);
  assert.deepEqual(resources('whimwren_record_mutate', { operation: 'restore', scope: 'global' }, ['context:write']), ['permission:global/restore']);
});

test('no suggestion is guessed when the context or action cannot be told', () => {
  for (const [name, args, scopes] of [
    ['whimwren_context', { op: 'record_put' }, ['context:write']],
    // Work review names a repository and PR, no project_id: never guessed global.
    ['whimwren_work_review_submit', { repository: 'fixture/pr-task', pr_number: 7 }, ['context:write']],
    ['whimwren_work_review_read', { repository: 'fixture/pr-task', pr_number: 7 }, ['context:read']],
    ['whimwren_record_list', { project_id: project }, ['context:read']],
    ['whimwren_record_mutate', { scope: 'project:not-a-uuid' }, ['context:write']],
    ['whimwren_unknown', {}, null],
  ]) {
    const { error } = permissionDenial('insufficient_scope', name, args, scopes);
    assert.equal(error.category, 'permission');
    assert.equal('suggested_request' in error, false, name);
    assert.equal('missing' in error, false, name);
    assert.match(error.message, /reconnect/);
  }
});

// Transport tests prove that ambiguous binding denials reach this formatter
// only after the connection has been checked live.
test('a live connection suggestion is valid and grants nothing by itself', () => {
  const { error } = permissionDenial('binding_not_authorized', 'whimwren_record_mutate', { scope: 'global' }, ['context:write']);
  assert.deepEqual(Object.keys(error.suggested_request).sort(), ['action', 'idempotency_key', 'resources']);
  assert.match(error.suggested_request.resources[0], /^permission:(global|profile|project:[0-9a-f-]{36})\/(read|write|close|restore|audit)$/);
  assert.ok(error.suggested_request.idempotency_key.length <= 160);
  assert.match(error.message, /confirm_url/);
  assert.match(error.message, /same connection/);
});

test('a project refusal also names the smallest preset role (PermissionSimplification §3.1)', () => {
  const role = (...args) => permissionDenial('insufficient_scope', ...args).error.suggested_role;
  assert.deepEqual(role('whimwren_record_mutate', { scope: `project:${project}` }, ['context:write']),
    { role: 'developer', title: '项目开发者', resources: [`permission:project:${project}/developer`] });
  assert.deepEqual(role('whimwren_record_list', { level: 'project', project_id: project }, ['context:read']),
    { role: 'reader', title: '只读', resources: [`permission:project:${project}/reader`] });
  assert.equal(role('whimwren_record_mutate', { scope: 'global' }, ['context:write']), undefined, 'no role for Global');
});

const declared = { operation: 'create', user_confirmed: true,
  recognition: { source: 'v2_explicit_create', reason: 'Please create a project for the sample' } };
function projectMessage(args, code = 'binding_not_authorized') {
  const { error } = permissionDenial(code, 'whimwren_project_mutate', args, ['context:write']);
  assert.equal(error.code, code);
  assert.equal(error.category, 'permission');
  assert.deepEqual(Object.keys(error).sort(), ['category', 'code', 'message'], 'nothing to request is guessed');
  assert.doesNotMatch(error.message, /reconnect|tick/i);
  return error.message;
}

// An undeclared create never gets this far: the database answers it with project_create_requires_owner_request.
test('a refused create asks the Owner where to allow writing', () => {
  for (const [args, code] of [
    [declared, 'binding_not_authorized'],
    [declared, 'resource_action_not_authorized'],
    [declared, 'insufficient_scope'],
    [{ operation: 'create' }, 'insufficient_scope'],
  ]) {
    const message = projectMessage(args, code);
    assert.match(message, /no write permission anywhere/);
    assert.match(message, /_owner_request/);
    assert.match(message, /Projects page/);
    assert.doesNotMatch(message, /user_confirmed|permission:global/);
  }
});

test('the other Project operations name who can do them', () => {
  for (const operation of ['update', 'complete', 'archive', 'restore']) {
    const message = projectMessage({ ...declared, operation });
    assert.match(message, /no write access \(read only, revoked or expired\); ask the Owner to do it on the Projects page/);
  }
  for (const operation of ['delete', 'merge']) {
    const message = projectMessage({ ...declared, operation });
    assert.match(message, /no button for it yet/);
    assert.match(message, /tell the Owner/);
  }
});
