// Client advisories batch 1, transport shape: what resume accepts, what the
// Worker sends the database, and what folds back into the resume result.
// The continuity source is read as text for the wiring that only exists
// there (schema fields, stripping before the RPC, fail-open fold-in).
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { test } from 'node:test';
import ts from 'typescript';

const source = readFileSync(new URL('../worker/client-advisories.ts', import.meta.url), 'utf8');
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const exports = {};
vm.runInNewContext(compiled, { exports, Set, Map, Object, Array, Number, String, Date, JSON, Math, Promise, crypto: webcrypto, TextEncoder });
const ca = exports;
const plain = value => JSON.parse(JSON.stringify(value));
const continuity = readFileSync(new URL('../worker/continuity.ts', import.meta.url), 'utf8');
const baseline = JSON.parse(readFileSync(new URL('../evals/public-mcp/tools-list.baseline.json', import.meta.url), 'utf8'));

test('resume schema declares optional client_report and advisory_ack, in code and baseline', () => {
  for (const field of ['client_report', 'advisory_ack', 'installation_id', 'discovered_names', 'visible_names', 'needed_names', 'manifest_hash']) {
    assert.ok(continuity.includes(field + ':'), field + ' in continuity schema');
  }
  const resume = baseline.tools.find(tool => tool.name === 'whimwren_session_resume');
  assert.ok(resume, 'resume in baseline');
  const properties = resume.inputSchema.properties;
  assert.ok(properties.client_report, 'client_report in baseline schema');
  assert.ok(properties.advisory_ack, 'advisory_ack in baseline schema');
  assert.equal(resume.inputSchema.additionalProperties, false);
  assert.ok(!('required' in resume.inputSchema) || !resume.inputSchema.required.includes('client_report'),
    'client_report stays optional for older clients');
});

test('continuity strips advisory inputs before the resume RPC and folds advisories back fail-open', () => {
  assert.match(continuity, /stripAdvisoryInputs/);
  assert.match(continuity, /withClientAdvisories/);
  assert.match(continuity, /CLIENT_ADVISORIES_RPC/);
  assert.match(continuity, /CLIENT_ADVISORIES_OAUTH_TOOL/);
  // The fold-in must not be able to fail the resume it rides on.
  const fold = continuity.slice(continuity.indexOf('async function withClientAdvisories'));
  assert.match(fold.slice(0, 4000), /catch \{/);
});

test('sync input carries candidates, ack, coverage and report provenance', () => {
  const parsed = ca.parseClientReport({
    installation_id: 'install-1234', host_kind: 'codex', source: 'observed',
    skill: [{ id: 'whimwren', version: '1.0.37', origin: 'standalone' }],
    tools: { discovered_names: ['whimwren_session_resume'], visible_names: ['whimwren_session_resume'] },
  });
  const input = plain(ca.buildSyncInput({
    parsed, ack: ['skill_update:standalone:abc'], candidates: [], latestSkillVersion: '1.0.39',
  }));
  assert.equal(input.action, 'sync');
  assert.equal(input.installation_id, 'install-1234');
  assert.equal(input.host_kind, 'codex');
  assert.equal(input.report_present, true);
  assert.deepEqual(input.ack, ['skill_update:standalone:abc']);
  assert.ok(input.covered_kinds.includes('skill_update'));
  assert.equal(input.latest_skill_version, '1.0.39');
});

test('a resume without a report still syncs (ack and stopped-reporting live server-side)', () => {
  const input = plain(ca.buildSyncInput({
    parsed: ca.parseClientReport(undefined), ack: [], candidates: [], latestSkillVersion: '1.0.39',
  }));
  assert.equal(input.report_present, false);
  assert.equal(input.installation_id, 'unknown');
  assert.deepEqual(input.covered_kinds, []);
});

test('fold-in adds client_advisories and mcp_tools, and leaves errors untouched', () => {
  const mcpTools = { manifest_hash: 'a'.repeat(64), tool_count: 66, manifest_spec: 1 };
  const folded = plain(ca.withClientAdvisoriesResult(
    { status: 'restored' },
    { status: 'ok', advisories: [{ id: 'x', notify: true }] },
    mcpTools));
  assert.deepEqual(folded.client_advisories, [{ id: 'x', notify: true }]);
  assert.deepEqual(folded.mcp_tools, mcpTools);
  // Sync failure shape: advisories degrade to an empty list, resume stands.
  const degraded = plain(ca.withClientAdvisoriesResult({ status: 'restored' }, null, mcpTools));
  assert.deepEqual(degraded.client_advisories, []);
  const errored = { error: 'nope' };
  assert.equal(ca.withClientAdvisoriesResult(errored, { advisories: [] }, mcpTools), errored);
});
