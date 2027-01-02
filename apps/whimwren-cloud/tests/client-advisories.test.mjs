// Client advisories batch 1: the pure classification logic (proposal v2
// §1.4-§1.7, §2.1-§2.3, §3). No database, no network.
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

const tool = (name, scopes = ['context:read'], readOnly = true) => ({ name, scopes, readOnly });
const EXPECTED = [
  tool('whimwren_agent_bootstrap', []),
  tool('whimwren_session_resume'),
  tool('whimwren_session_checkpoint', ['context:write'], false),
  tool('whimwren_record_list'),
  tool('whimwren_record_mutate', ['context:write'], false),
  tool('whimwren_owner_request', ['context:write'], false),
  tool('whimwren_search_context'),
  tool('whimwren_audit_receipts', ['audit:read'], false),
  tool('whimwren_agent_inbox'),
  tool('whimwren_storage_submit', ['context:write'], false),
];
const ALL = EXPECTED.map(t => t.name);
const NOW = new Date('2027-01-02T00:00:00Z');

function compute(report, extra = {}) {
  return plain(ca.computeCandidates({
    parsed: ca.parseClientReport(report),
    expected: EXPECTED,
    bindingScopes: ['context:read', 'context:write'],
    latestVersions: { whimwren: '1.0.39', 'plugin.claude-code': '1.0.18' },
    skillReleasedAt: '2026-12-01T00:00:00Z',
    manifestHash: 'a'.repeat(64),
    now: NOW,
    ...extra,
  }));
}
const full = (overrides = {}) => ({
  installation_id: 'install-1234', host_kind: 'claude-code', source: 'observed',
  skill: [{ id: 'whimwren', version: '1.0.39', origin: 'standalone' }],
  tools: { discovered_names: ALL, visible_names: ALL },
  ...overrides,
});
const kinds = list => list.map(item => item.kind + ':' + item.classification);

test('a current observed report raises nothing', () => {
  assert.deepEqual(compute(full()), []);
});

test('no report raises nothing in the Worker (the database owns stopped-reporting)', () => {
  assert.deepEqual(compute(undefined), []);
  assert.deepEqual(plain(ca.parseClientReport(undefined)), { present: false, malformed: false, report: null });
});

test('discovered but not visible is allowlist, always low, never a fault', () => {
  const visible = ALL.filter(name => name !== 'whimwren_record_mutate' && name !== 'whimwren_search_context');
  const [advisory] = compute(full({ tools: { discovered_names: ALL, visible_names: visible, filter: { kind: 'allowlist', version: 'v3' } } }));
  assert.equal(advisory.kind, 'mcp_tools_missing');
  assert.equal(advisory.classification, 'allowlist');
  assert.equal(advisory.severity, 'low');
  assert.equal(advisory.action, 'review_allowlist');
  assert.deepEqual(advisory.details.missing_tools, ['whimwren_record_mutate', 'whimwren_search_context']);
  assert.equal(advisory.details.tool_risk.whimwren_record_mutate, 'high');
  assert.match(advisory.owner_message, /allowlist/);
});

test('missing from discovered with the scope granted is a stale host cache; required means high', () => {
  const names = ALL.filter(name => name !== 'whimwren_record_mutate' && name !== 'whimwren_search_context');
  const [advisory] = compute(full({ tools: { discovered_names: names, visible_names: names } }));
  assert.equal(advisory.classification, 'stale_cache');
  assert.equal(advisory.severity, 'high');
  assert.equal(advisory.action, 'reconnect');
  assert.deepEqual(advisory.details.required_missing, ['whimwren_record_mutate']);
});

test('optional-only stale cache is normal severity', () => {
  const names = ALL.filter(name => name !== 'whimwren_search_context');
  const [advisory] = compute(full({ tools: { discovered_names: names, visible_names: names } }));
  assert.equal(advisory.classification, 'stale_cache');
  assert.equal(advisory.severity, 'normal');
});

test('one layer only cannot be told apart: verify by reconnecting first', () => {
  const names = ALL.filter(name => name !== 'whimwren_search_context');
  const [advisory] = compute(full({ tools: { visible_names: names } }));
  assert.equal(advisory.classification, 'undetermined');
  assert.equal(advisory.action, 'verify_reconnect');
});

test('ungranted scope tools are not expected, and only a needed one advises request_scope', () => {
  const names = ALL.filter(name => name !== 'whimwren_audit_receipts');
  assert.deepEqual(compute(full({ tools: { discovered_names: names, visible_names: names } })), []);
  const [advisory] = compute(full({
    tools: { discovered_names: names, visible_names: names, needed_names: ['whimwren_audit_receipts'] },
  }));
  assert.equal(advisory.classification, 'scope_missing');
  assert.equal(advisory.action, 'request_scope');
  assert.equal(advisory.severity, 'normal');
});

test('batch 1 suppresses inbox/storage absence (old contract rules own that cause)', () => {
  const names = ALL.filter(name => name !== 'whimwren_agent_inbox' && name !== 'whimwren_storage_submit');
  assert.deepEqual(compute(full({ tools: { discovered_names: names, visible_names: names } })), []);
});

test('host prefixes normalize; unrecognized names never drive a missing verdict', () => {
  const prefixed = ALL.map(name => 'mcp__whimwren__' + name);
  assert.deepEqual(compute(full({
    tools: { discovered_names: [...prefixed, 'some_other_tool'], visible_names: prefixed },
  })), []);
  assert.equal(ca.normalizeToolName('mcp__my-server__whimwren_record_list'), 'whimwren_record_list');
  assert.equal(ca.normalizeToolName('functions.whimwren_record_list'), 'whimwren_record_list');
  assert.equal(ca.normalizeToolName('Bash'), null);
});

test('removed/renamed tools advise reconnect, separately from missing', () => {
  const names = [...ALL, 'whimwren_old_thing'];
  const [advisory] = compute(full({ tools: { discovered_names: names, visible_names: names } }));
  assert.equal(advisory.kind, 'mcp_tools_removed');
  assert.deepEqual(advisory.details.removed_tools, ['whimwren_old_thing']);
});

test('schema-only drift is its own advisory, only with a spec-1 manifest hash', () => {
  const report = full({ tools: { discovered_names: ALL, visible_names: ALL, manifest_hash: 'b'.repeat(64), manifest_spec: 1 } });
  const [advisory] = compute(report);
  assert.equal(advisory.kind, 'mcp_schema_stale');
  assert.equal(advisory.action, 'reconnect');
  const matching = full({ tools: { discovered_names: ALL, visible_names: ALL, manifest_hash: 'a'.repeat(64), manifest_spec: 1 } });
  assert.deepEqual(compute(matching), []);
  const oldSpec = full({ tools: { discovered_names: ALL, visible_names: ALL, manifest_hash: 'b'.repeat(64), manifest_spec: 0 } });
  assert.deepEqual(compute(oldSpec), []);
});

test('skill behind latest advises with origin update mode; ahead and grace do not', () => {
  const behind = full({ skill: [{ id: 'whimwren', version: '1.0.37', origin: 'plugin' }] });
  const [advisory] = compute(behind);
  assert.equal(advisory.kind, 'skill_update');
  assert.equal(advisory.action, 'update_plugin');
  assert.equal(advisory.details.installed, '1.0.37');
  assert.equal(advisory.details.latest, '1.0.39');
  assert.equal(advisory.details.requires_owner_confirmation, true);
  assert.match(advisory.owner_message, /1\.0\.39/);
  const ahead = full({ skill: [{ id: 'whimwren', version: '1.0.40', origin: 'standalone' }] });
  assert.deepEqual(compute(ahead), []);
  // 2h channel grace from first served: 1h in stays silent, 3h in advises.
  assert.deepEqual(compute(behind, { skillReleasedAt: '2027-01-01T23:00:00Z' }), []);
  assert.equal(compute(behind, { skillReleasedAt: '2027-01-01T21:00:00Z' })[0].kind, 'skill_update');
  // Plugin version is compared separately from the Skill version.
  const plugin = full({ skill: [
    { id: 'whimwren', version: '1.0.39', origin: 'plugin' },
    { id: 'plugin.claude-code', version: '1.0.17', origin: 'plugin' },
  ] });
  assert.deepEqual(kinds(compute(plugin)), ['skill_update:plugin']);
});

test('partial reports raise a low unknown for the unreported part only', () => {
  const skillOnly = compute({ installation_id: 'install-1234', source: 'observed',
    skill: [{ id: 'whimwren', version: '1.0.39', origin: 'standalone' }] });
  assert.deepEqual(kinds(skillOnly), ['client_report_unknown:partial']);
  assert.deepEqual(skillOnly[0].details.missing_parts, ['tools']);
  assert.equal(skillOnly[0].severity, 'low');
});

test('malformed reports degrade to unknown and never throw (fail-open)', () => {
  for (const raw of ['nope', 42, [], { tools: { discovered_names: 'all' } },
    { skill: [{ id: 'whimwren', version: 'not-a-version' }] },
    { tools: { visible_names: Array(300).fill('whimwren_x') } }]) {
    const list = compute(raw);
    assert.ok(list.length >= 1, JSON.stringify(raw));
    assert.ok(list.every(item => item.severity === 'low' || item.kind === 'client_report_unknown'));
  }
  const parsed = ca.parseClientReport({ installation_id: 'x', source: 'observed', future_field: 1 });
  assert.equal(parsed.report.installationId, 'unknown');
  assert.equal(parsed.malformed, true);
});

test('agent_asserted is downgraded in wording and resolves nothing', () => {
  const report = full({ source: 'agent_asserted',
    skill: [{ id: 'whimwren', version: '1.0.37', origin: 'standalone' }] });
  const [advisory] = compute(report);
  assert.match(advisory.owner_message, /据 agent 上报/);
  assert.deepEqual(plain(ca.coveredKinds(ca.parseClientReport(report))), []);
  assert.deepEqual(plain(ca.coveredKinds(ca.parseClientReport(full()))).sort(),
    ['client_report_unknown', 'mcp_schema_stale', 'mcp_tools_missing', 'mcp_tools_removed', 'skill_update']);
  // An unrecognized source value is treated as agent_asserted, never observed.
  assert.equal(ca.parseClientReport(full({ source: 'trust-me' })).report.source, 'agent_asserted');
});

test('advisory id changes with classification and target, not with wording', () => {
  const a = compute(full({ skill: [{ id: 'whimwren', version: '1.0.37', origin: 'standalone' }] }))[0];
  const b = compute(full({ skill: [{ id: 'whimwren', version: '1.0.36', origin: 'standalone' }] }))[0];
  const c = compute(full({ skill: [{ id: 'whimwren', version: '1.0.37', origin: 'plugin' }] }))[0];
  assert.equal(a.id, b.id); // same target version: same key, no re-notify churn
  assert.notEqual(a.id, c.id); // classification (origin) changed
});

test('manifest hash is order-independent and schema-sensitive (spec v1)', async () => {
  const tools = [
    { name: 'whimwren_b', inputSchema: { type: 'object', properties: { x: { type: 'string' } } } },
    { name: 'whimwren_a', inputSchema: { properties: {}, type: 'object' } },
  ];
  const first = await ca.manifestHash(tools);
  assert.match(first, /^[0-9a-f]{64}$/);
  assert.equal(await ca.manifestHash([...tools].reverse()), first);
  const changed = [{ ...tools[0], inputSchema: { type: 'object', properties: { x: { type: 'integer' } } } }, tools[1]];
  assert.notEqual(await ca.manifestHash(changed), first);
  assert.equal(ca.canonicalJson({ b: 1, a: [2, { d: 4, c: 3 }] }), '{"a":[2,{"c":3,"d":4}],"b":1}');
});

test('ack parsing caps and filters; advisory inputs are stripped before the resume RPC', () => {
  assert.deepEqual(plain(ca.parseAdvisoryAck(['a', 1, '', 'b'.repeat(200)])), ['a']);
  assert.deepEqual(plain(ca.parseAdvisoryAck('a')), []);
  assert.deepEqual(plain(ca.stripAdvisoryInputs({ context_key: 'global', client_report: {}, advisory_ack: [] })),
    { context_key: 'global' });
  const untouched = { context_key: 'global' };
  assert.equal(ca.stripAdvisoryInputs(untouched), untouched);
});

test('a long missing list keeps target within the database 512 cap', () => {
  // Regression: target was the joined missing names; past ~21 tools it
  // crossed the sync RPC's 512-char cap, the database rejected the whole
  // sync, and the Worker failed open to [] — the stalest clients (the
  // ones most needing the reminder) silently got none.
  const many = Array.from({ length: 40 }, (_, i) => tool(`whimwren_extra_tool_${String(i).padStart(2, '0')}`));
  const list = compute(full({ tools: { visible_names: ['whimwren_session_resume'] } }),
    { expected: [...EXPECTED, ...many] });
  const missing = list.find(item => item.kind === 'mcp_tools_missing');
  assert.ok(missing, 'missing advisory raised');
  assert.ok(missing.target.length <= 512, `target ${missing.target.length} <= 512`);
  assert.ok(missing.details.missing_tools.length >= 40);
  // Same set again: same id, no re-notify churn from the cap.
  const again = compute(full({ tools: { visible_names: ['whimwren_session_resume'] } }),
    { expected: [...EXPECTED, ...many] });
  assert.equal(again.find(item => item.kind === 'mcp_tools_missing').id, missing.id);
});

test('whimwren_account_profile in an accurate report is not a removed tool', () => {
  const list = compute(full({
    tools: { discovered_names: [...ALL, 'whimwren_account_profile'], visible_names: [...ALL, 'whimwren_account_profile'] },
  }));
  assert.deepEqual(list, []);
});
