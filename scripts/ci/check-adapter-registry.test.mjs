import test from 'node:test';
import assert from 'node:assert/strict';
import {
  checkRegistry, deriveLevel, isTriggerPath, registryContentHash,
} from './check-adapter-registry.mjs';

function host(overrides = {}) {
  return {
    adapter_id: 'adapter.example',
    adapter_implemented: {
      auto_call_mcp: false, block_local_memory_write: false,
      block_write_outside_write_set: false, deny_tool: false,
      inject_context: false, local_helper_present: false,
      normalized_events: [], observe_tool_calls: false,
      read_session_record: false, rewrite_tool_input: false,
    },
    adapter_path: 'integrations/example/whimwren',
    connected: true,
    core_id: 'whimwren.core.server',
    core_interface_version: 1,
    declared_level: 'L1',
    degradation_notice: 'MCP and Skill only; safety floor not achieved.',
    evidence: [{ field: 'connected', host_version: null, kind: 'repository', ref: 'integrations/example/whimwren/README.md' }],
    gaps: [],
    host_capabilities: {
      auto_call_mcp: false, block_local_memory_write: false,
      block_write_outside_write_set: false, deny_tool: false,
      inject_context: false, local_helper_present: false,
      normalized_events: [], observe_tool_calls: false,
      read_session_record: false, rewrite_tool_input: false,
    },
    host_kind: 'example',
    install_and_trust: 'plugin install',
    interface_upgrade_deadline: null,
    local_memory_locations: [],
    package_name: 'whimwren',
    plugin_name: 'whimwren',
    registration_status: 'capability_only',
    safety_floor: { auto_disable_possible: false, known_gaps: ['no hooks'], status: 'not_achieved' },
    shared_core: null,
    update_channel: 'plugin update',
    version_source: 'integrations/example/whimwren/.example-plugin/plugin.json',
    write_file_tool_forms: ['shell'],
    ...overrides,
  };
}

function registry(overrides = {}) {
  const reg = {
    approvals: [],
    canonical_plugin_name: 'whimwren',
    config_key_allowlist: ['host_kind', 'adapter_path'],
    cores: [{ bootstrap: null, core_id: 'whimwren.core.server', deployment: 'server', interface_version: 1, status: 'existing' }],
    exceptions: [],
    hosts: [host()],
    mirror: { authoritative: false, content_sha256: null, generated_from_registry_version: 2 },
    registry_version: 2,
    schema: 'whimwren.adapter-registry/1',
    semantic_ownership: [{ description: 'state', migration_state: 'in_owner_core', owner_core_id: 'whimwren.core.server', semantic_id: 'state-transitions' }],
    status: 'effective',
    warn_observations: [],
    ...overrides,
  };
  reg.mirror = { ...reg.mirror, content_sha256: registryContentHash(reg) };
  return reg;
}

const FILES = [
  'integrations/example/whimwren/README.md',
  'integrations/example/whimwren/.example-plugin/plugin.json',
  'config/adapter-registry.json',
];
const ctx = (overrides = {}) => ({ today: '2027-01-02', files: FILES, ...overrides });

test('a registered L1 host with a consistent mirror passes', () => {
  const { errors, warnings } = checkRegistry(registry(), ctx());
  assert.deepEqual(errors, []);
  assert.deepEqual(warnings, []);
});

test('level derivation tiers match the registry table', () => {
  assert.equal(deriveLevel(host()), 'L1');
  assert.equal(deriveLevel(host({ connected: false })), 'L0');
  const l2 = host();
  l2.adapter_implemented.normalized_events = ['session_start'];
  assert.equal(deriveLevel(l2), 'L2');
  const l3 = host();
  for (const f of ['inject_context', 'deny_tool', 'auto_call_mcp', 'read_session_record',
    'block_write_outside_write_set', 'block_local_memory_write']) l3.adapter_implemented[f] = true;
  l3.adapter_implemented.normalized_events = ['session_start', 'user_prompt', 'pre_tool', 'stop'];
  assert.equal(deriveLevel(l3), 'L3');
});

test('declared level above the derived level is rejected as a downgrade', () => {
  const reg = registry({ hosts: [host({ declared_level: 'L3' })] });
  reg.mirror.content_sha256 = registryContentHash(reg);
  const { errors } = checkRegistry(reg, ctx());
  assert.ok(errors.some((e) => e.startsWith('ADAPTER_LEVEL_MISMATCH')));
});

test('an unregistered integrations host cannot merge', () => {
  const { errors } = checkRegistry(registry(), ctx({
    files: [...FILES, 'integrations/newhost/whimwren/README.md'],
  }));
  assert.ok(errors.some((e) => e.startsWith('ADAPTER_HOST_UNREGISTERED')));
});

test('plugin name mismatch needs a time-boxed gap and the manifest must match registration', () => {
  const reg = registry({ hosts: [host({ plugin_name: 'dev-123' })] });
  reg.mirror.content_sha256 = registryContentHash(reg);
  assert.ok(checkRegistry(reg, ctx()).errors.some((e) => e.startsWith('ADAPTER_PLUGIN_NAME')));
  const withGap = registry({
    hosts: [host({
      plugin_name: 'dev-123',
      gaps: [{ deadline: '2027-01-16', description: 'rename pending', exception_id: null, kind: 'plugin_name_mismatch', task_ref: null }],
    })],
  });
  withGap.mirror.content_sha256 = registryContentHash(withGap);
  assert.deepEqual(checkRegistry(withGap, ctx()).errors, []);
  const manifest = checkRegistry(registry(), ctx({
    manifests: [{ path: 'integrations/example/whimwren/.example-plugin/plugin.json', name: 'other' }],
  }));
  assert.ok(manifest.errors.some((e) => e.startsWith('ADAPTER_MANIFEST_NAME')));
});

test('mirror version, hash and canonical mismatches fail; missing hash only warns', () => {
  const stale = registry();
  stale.mirror.generated_from_registry_version = 1;
  stale.mirror.content_sha256 = registryContentHash(stale);
  assert.ok(checkRegistry(stale, ctx()).errors.some((e) => e.startsWith('ADAPTER_MIRROR_VERSION')));
  const tampered = registry();
  tampered.hosts[0].degradation_notice = 'changed after generation';
  assert.ok(checkRegistry(tampered, ctx()).errors.some((e) => e.startsWith('ADAPTER_MIRROR_HASH')));
  const noHash = registry();
  noHash.mirror.content_sha256 = null;
  const result = checkRegistry(noHash, ctx());
  assert.deepEqual(result.errors, []);
  assert.ok(result.warnings.some((w) => w.startsWith('ADAPTER_MIRROR_HASH_MISSING')));
  assert.ok(checkRegistry(registry(), ctx({ canonicalVersion: '3' }))
    .errors.some((e) => e.startsWith('ADAPTER_CANONICAL_VERSION')));
  // Warn observations do not change the content hash.
  const observed = registry();
  observed.warn_observations = [{ pattern: 'x' }];
  assert.equal(registryContentHash(observed), registryContentHash(registry()));
});

test('unknown host fields and out-of-allowlist config keys are rejected', () => {
  const reg = registry({ hosts: [host({ example_only_flag: true })] });
  reg.mirror.content_sha256 = registryContentHash(reg);
  assert.ok(checkRegistry(reg, ctx()).errors.some((e) => e.startsWith('ADAPTER_HOST_FIELD_UNKNOWN')));
  const config = checkRegistry(registry(), ctx({
    adapterConfigs: [{ path: 'integrations/example/whimwren/config.json', keys: ['host_kind', 'retention_days'] }],
  }));
  assert.ok(config.errors.some((e) => e.startsWith('ADAPTER_CONFIG_KEY')));
});

test('core per-host branches and adapter paths are rejected, enum mentions are not', () => {
  const branch = checkRegistry(registry(), ctx({
    coreFiles: [{ path: 'kernel/policy/x.mjs', text: "if (hostKind === 'example') deny();\n" }],
  }));
  assert.ok(branch.errors.some((e) => e.startsWith('ADAPTER_CORE_PER_HOST_BRANCH')));
  const pathRef = checkRegistry(registry(), ctx({
    coreFiles: [{ path: 'kernel/policy/x.mjs', text: "const p = 'integrations/example/whimwren/hooks';\n" }],
  }));
  assert.ok(pathRef.errors.some((e) => e.startsWith('ADAPTER_CORE_ADAPTER_PATH')));
  const enumMention = checkRegistry(registry(), ctx({
    coreFiles: [{ path: 'kernel/policy/x.mjs', text: 'const kinds = ["example", "other"];\nconst route = `/v1/integrations/requests/${id}/confirm`;\n' }],
  }));
  assert.deepEqual(enumMention.errors, []);
  const outside = checkRegistry(registry(), ctx({
    manifests: [{ path: 'plugins/whimwren/.codex-plugin/plugin.json', name: 'dev-1' }],
  }));
  assert.deepEqual(outside.errors, []);
  assert.ok(outside.warnings.some((w) => w.startsWith('ADAPTER_MANIFEST_OUTSIDE_ADAPTER')));
});

test('exceptions: expiry past grace, renewal cap and comment binding', () => {
  const exception = {
    exception_id: 'exception.example', host_kind: 'example', scope: 'one behaviour',
    why_core_cannot_express: 'no event yet', avoids_second_semantics: 'translation only',
    removal_plan: 'delete when core covers it', approved_by: 'independent reviewer',
    approved_at: '2027-01-01T00:00:00+08:00', expires_at: '2027-01-20', renewals: 0,
    core_completion_task_ref: null,
  };
  const reg = registry({ exceptions: [exception] });
  reg.mirror.content_sha256 = registryContentHash(reg);
  assert.deepEqual(checkRegistry(reg, ctx({ exceptionComments: ['exception.example'] })).errors, []);
  assert.ok(checkRegistry(reg, ctx({ exceptionComments: [] }))
    .errors.some((e) => e.startsWith('ADAPTER_EXCEPTION_COMMENT_MISSING')));
  assert.ok(checkRegistry(registry(), ctx({ exceptionComments: ['exception.ghost'] }))
    .errors.some((e) => e.startsWith('ADAPTER_EXCEPTION_COMMENT_UNREGISTERED')));
  const expired = checkRegistry(reg, ctx({ today: '2027-03-01', exceptionComments: ['exception.example'] }));
  assert.ok(expired.errors.some((e) => e.startsWith('ADAPTER_EXCEPTION_EXPIRED')));
  const grace = checkRegistry(reg, ctx({ today: '2027-01-25', exceptionComments: ['exception.example'] }));
  assert.deepEqual(grace.errors, []);
  assert.ok(grace.warnings.some((w) => w.startsWith('ADAPTER_EXCEPTION_GRACE')));
  const renewed = registry({ exceptions: [{ ...exception, renewals: 3, core_completion_task_ref: 'task-1' }] });
  renewed.mirror.content_sha256 = registryContentHash(renewed);
  assert.ok(checkRegistry(renewed, ctx({ exceptionComments: ['exception.example'] }))
    .errors.some((e) => e.startsWith('ADAPTER_EXCEPTION_RENEWALS')));
});

test('overdue gaps and missing evidence refs fail', () => {
  const reg = registry({
    hosts: [host({
      gaps: [{ deadline: '2027-01-01', description: 'late', exception_id: null, kind: 'other', task_ref: null }],
    })],
  });
  reg.mirror.content_sha256 = registryContentHash(reg);
  assert.ok(checkRegistry(reg, ctx()).errors.some((e) => e.startsWith('ADAPTER_GAP_OVERDUE')));
  const missing = checkRegistry(registry(), ctx({ files: ['config/adapter-registry.json'] }));
  assert.ok(missing.errors.some((e) => e.startsWith('ADAPTER_EVIDENCE_REF_MISSING')));
});

test('duplicated core lines in an adapter warn and never reject', () => {
  const lines = Array.from({ length: 6 }, (_, i) => `const settlementRule${i} = decideRetentionWindow(input, policy);`).join('\n');
  const { errors, warnings } = checkRegistry(registry(), ctx({
    coreFiles: [{ path: 'kernel/policy/core.mjs', text: lines }],
    adapterFiles: [{ path: 'integrations/example/whimwren/hook.mjs', text: lines }],
  }));
  assert.deepEqual(errors, []);
  assert.ok(warnings.some((w) => w.startsWith('ADAPTER_DUPLICATED_CORE_LINES')));
});

test('declaration and review binding reconcile against the diff when supplied', () => {
  const changed = ['integrations/example/whimwren/hook.mjs'];
  assert.ok(isTriggerPath(changed[0]));
  assert.ok(!isTriggerPath('docs/readme.md'));
  const missing = checkRegistry(registry(), ctx({ changedFiles: changed }));
  assert.deepEqual(missing.errors, []);
  assert.ok(missing.warnings.some((w) => w.startsWith('ADAPTER_DECLARATION_NOT_SUPPLIED')));
  const good = checkRegistry(registry(), ctx({
    changedFiles: changed,
    declaration: {
      adapter_id: 'adapter.example', core_id: 'whimwren.core.server',
      core_interface_version: 1, capability_level: 'L1', paths: ['integrations/example'],
    },
    reviewHead: 'abc', headSha: 'abc', canonicalVersion: '2',
  }));
  assert.deepEqual(good.errors, []);
  const bad = checkRegistry(registry(), ctx({
    changedFiles: changed,
    declaration: {
      adapter_id: 'adapter.example', core_id: 'whimwren.core.invented',
      core_interface_version: 9, capability_level: 'L3', paths: ['integrations/other'],
    },
    reviewHead: 'old', headSha: 'new', reviewRegistrySha256: 'stale',
  }));
  for (const code of ['ADAPTER_DECLARATION_CORE', 'ADAPTER_DECLARATION_CORE_VERSION',
    'ADAPTER_DECLARATION_LEVEL', 'ADAPTER_DECLARATION_PATH_SCOPE',
    'ADAPTER_REVIEW_HEAD_STALE', 'ADAPTER_REVIEW_REGISTRY_STALE']) {
    assert.ok(bad.errors.some((e) => e.startsWith(code)), code);
  }
});
