#!/usr/bin/env node
// Deterministic CI checks for the adapter registry (generic-adapter rule, batch 2b;
// proposal v7 section 4). Enforces what a repository tree can decide on its own:
// every integrations/* host is registered with a capability level, the declared
// level equals the level derived from adapter_implemented, plugin manifests match
// the registered plugin_name (canonical, or a time-boxed registered gap), the
// registry mirror is non-authoritative and version/hash consistent, evidence refs
// exist, exceptions are in term and commented both ways, and core code carries no
// per-host branch or adapter path. Declaration-vs-diff and review-head binding are
// enforced when admission supplies them through the environment
// (ADAPTER_REUSE_DECLARATION, ADAPTER_REVIEW_HEAD, ADAPTER_REVIEW_REGISTRY_SHA256,
// ADAPTER_REGISTRY_CANONICAL_VERSION / _SHA256); until admission wires those in, a
// triggering diff without them warns instead of failing every adapter PR.
// Duplicated core-semantics lines in an adapter only warn (warn-observation phase:
// similarity never rejects on its own).
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

export const SAFETY_FIELDS = ['block_write_outside_write_set', 'block_local_memory_write'];
const L3_FIELDS = ['inject_context', 'deny_tool', 'auto_call_mcp', 'read_session_record', ...SAFETY_FIELDS];
const L3_EVENTS = ['session_start', 'user_prompt', 'pre_tool', 'stop'];
const LOCAL_FIELDS = ['inject_context', 'deny_tool', 'rewrite_tool_input', 'observe_tool_calls', 'local_helper_present'];
// Host fields the registry schema knows; anything else is a capability invented
// for one host instead of a core-interface evolution.
export const KNOWN_HOST_FIELDS = new Set([
  'adapter_id', 'adapter_implemented', 'adapter_path', 'connected', 'core_id', 'core_interface_version',
  'declared_level', 'degradation_notice', 'evidence', 'gaps', 'host_capabilities', 'host_kind',
  'install_and_trust', 'interface_upgrade_deadline', 'local_memory_locations', 'package_name',
  'plugin_name', 'registration_status', 'safety_floor', 'shared_core', 'update_channel',
  'version_source', 'write_file_tool_forms',
]);
const MANIFEST_KEYS = new Set(['name', 'version', 'description', 'author', 'repository', 'keywords',
  'displayName', 'apps', 'interface', 'skills', 'hooks', 'mcpServers', '$schema']);

export function deriveLevel(host) {
  if (!host.connected) return 'L0';
  const impl = host.adapter_implemented ?? {};
  const events = new Set(impl.normalized_events ?? []);
  if (L3_FIELDS.every((f) => impl[f]) && L3_EVENTS.every((e) => events.has(e))) return 'L3';
  if (events.size || LOCAL_FIELDS.some((f) => impl[f])) return 'L2';
  return 'L1';
}

function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((k) => [k, stable(value[k])]));
  }
  return value;
}

// Content hash of the mirror: warn observations are independent of the canonical
// version/hash by design, and the hash field itself cannot hash itself.
export function registryContentHash(registry) {
  const copy = JSON.parse(JSON.stringify(registry));
  delete copy.warn_observations;
  if (copy.mirror) delete copy.mirror.content_sha256;
  return createHash('sha256').update(JSON.stringify(stable(copy))).digest('hex');
}

const dayMs = 86_400_000;
const parseDay = (s) => {
  const t = Date.parse(`${String(s).slice(0, 10)}T00:00:00Z`);
  return Number.isNaN(t) ? null : t;
};

export function isTriggerPath(file) {
  return file.startsWith('integrations/')
    || file === 'config/adapter-registry.json'
    || file === 'config/adapter-registry.schema.json'
    || /(^|\/)\.(claude|codex)-plugin\/plugin\.json$/.test(file)
    || file === 'scripts/ci/check-adapter-registry.mjs';
}

export function duplicatedLines(adapterText, coreLineSet) {
  const seen = new Set();
  for (const raw of String(adapterText).split('\n')) {
    const line = raw.trim().replace(/\s+/g, ' ');
    if (line.length < 40 || line.startsWith('//') || line.startsWith('#')
      || /^(import|from|export|require)\b/.test(line)) continue;
    if (coreLineSet.has(line)) seen.add(line);
  }
  return seen.size;
}

export function coreLineSet(coreFiles) {
  const set = new Set();
  for (const { text } of coreFiles) {
    for (const raw of String(text).split('\n')) {
      const line = raw.trim().replace(/\s+/g, ' ');
      if (line.length >= 40) set.add(line);
    }
  }
  return set;
}

export function checkRegistry(registry, ctx = {}) {
  const errors = [];
  const warnings = [];
  const err = (code, msg) => errors.push(`${code}: ${msg} (next_step: fix config/adapter-registry.json or the adapter, then re-run node scripts/ci/check-adapter-registry.mjs)`);
  const warn = (code, msg) => warnings.push(`${code}: ${msg}`);
  const today = ctx.today ? parseDay(ctx.today) : null;
  const files = ctx.files ? new Set(ctx.files) : null;
  const hosts = registry.hosts ?? [];
  const cores = registry.cores ?? [];
  const coreIds = new Set(cores.map((c) => c.core_id));

  if (coreIds.size !== cores.length) err('ADAPTER_CORE_DUPLICATE', 'duplicate core_id in cores');
  for (const entry of registry.semantic_ownership ?? []) {
    if (!coreIds.has(entry.owner_core_id)) {
      err('ADAPTER_SEMANTIC_OWNER_UNKNOWN', `semantic ${entry.semantic_id} owned by unknown core ${entry.owner_core_id}`);
    }
  }
  const semanticIds = (registry.semantic_ownership ?? []).map((e) => e.semantic_id);
  if (new Set(semanticIds).size !== semanticIds.length) {
    err('ADAPTER_SEMANTIC_DUPLICATE', 'a semantic is owned more than once in semantic_ownership');
  }

  // Mirror: non-authoritative, same version as the registry it mirrors, hash
  // consistent when recorded, and equal to the canonical record when admission
  // supplies its version/hash.
  const mirror = registry.mirror ?? {};
  if (mirror.authoritative !== false) err('ADAPTER_MIRROR_AUTHORITATIVE', 'mirror.authoritative must be false; the Whimwren record is the only canonical registry');
  if (mirror.generated_from_registry_version !== registry.registry_version) {
    err('ADAPTER_MIRROR_VERSION', `mirror generated from registry_version ${mirror.generated_from_registry_version} but registry_version is ${registry.registry_version}; regenerate the mirror`);
  }
  const contentHash = registryContentHash(registry);
  if (mirror.content_sha256 == null) {
    warn('ADAPTER_MIRROR_HASH_MISSING', 'mirror.content_sha256 is not recorded yet; canonical hash comparison is warn-only until the generator writes it');
  } else if (mirror.content_sha256 !== contentHash) {
    err('ADAPTER_MIRROR_HASH', 'mirror.content_sha256 does not match the mirror content; regenerate the mirror from the canonical record');
  }
  if (ctx.canonicalVersion != null && Number(ctx.canonicalVersion) !== registry.registry_version) {
    err('ADAPTER_CANONICAL_VERSION', `mirror registry_version ${registry.registry_version} != canonical version ${ctx.canonicalVersion}`);
  }
  if (ctx.canonicalSha256 && mirror.content_sha256 && ctx.canonicalSha256 !== mirror.content_sha256) {
    err('ADAPTER_CANONICAL_HASH', 'mirror content hash does not match the canonical record hash supplied by admission');
  }

  for (const key of registry.config_key_allowlist ?? []) {
    if (!KNOWN_HOST_FIELDS.has(key)) err('ADAPTER_ALLOWLIST_UNKNOWN_KEY', `config_key_allowlist entry ${key} is not a known host field`);
  }

  const hostKinds = new Set();
  const adapterIds = new Set();
  for (const host of hosts) {
    const kind = host.host_kind;
    if (hostKinds.has(kind)) err('ADAPTER_HOST_DUPLICATE', `duplicate host_kind ${kind}`);
    hostKinds.add(kind);
    if (adapterIds.has(host.adapter_id)) err('ADAPTER_ID_DUPLICATE', `duplicate adapter_id ${host.adapter_id}`);
    adapterIds.add(host.adapter_id);
    for (const key of Object.keys(host)) {
      if (!KNOWN_HOST_FIELDS.has(key)) {
        err('ADAPTER_HOST_FIELD_UNKNOWN', `${kind}: field ${key} is not in the registry schema; new capabilities go through core-interface evolution, not a per-host field`);
      }
    }
    if (!coreIds.has(host.core_id)) {
      err('ADAPTER_CORE_UNKNOWN', `${kind}: core_id ${host.core_id} is not in the registry; a new core_id needs the architecture-exception path`);
    }
    const derived = deriveLevel(host);
    if (host.declared_level !== derived) {
      err('ADAPTER_LEVEL_MISMATCH', `${kind}: declared_level ${host.declared_level} != derived ${derived}; the level is downgraded to the derived one until the fields support the claim`);
    }
    if (!host.declared_level) err('ADAPTER_LEVEL_MISSING', `${kind}: no declared_level; an unregistered level cannot merge`);
    if (host.plugin_name !== registry.canonical_plugin_name
      && !(host.gaps ?? []).some((g) => g.kind === 'plugin_name_mismatch' && g.deadline)) {
      err('ADAPTER_PLUGIN_NAME', `${kind}: plugin_name ${host.plugin_name} != canonical ${registry.canonical_plugin_name} without a time-boxed plugin_name_mismatch gap`);
    }
    if (files && host.adapter_path && ![...files].some((f) => f.startsWith(`${host.adapter_path}/`))) {
      err('ADAPTER_PATH_MISSING', `${kind}: adapter_path ${host.adapter_path} has no tracked files`);
    }
    if (files && host.version_source && !files.has(host.version_source)) {
      err('ADAPTER_VERSION_SOURCE_MISSING', `${kind}: version_source ${host.version_source} is not a tracked file`);
    }
    const probe = new Map((host.evidence ?? []).filter((e) => e.kind === 'probe').map((e) => [e.field, e]));
    for (const field of SAFETY_FIELDS) {
      if (host.adapter_implemented?.[field]) {
        const evidence = probe.get(field);
        if (!evidence) err('ADAPTER_PROBE_MISSING', `${kind}: ${field} claimed without probe evidence`);
        else if (!evidence.tested_write_forms?.length) err('ADAPTER_PROBE_FORMS', `${kind}: ${field} probe does not name tested write forms`);
        else if (!evidence.host_version) warn('ADAPTER_PROBE_HOST_VERSION', `${kind}: ${field} probe is not bound to a host version; re-probe against a named host version`);
      }
      if (host.host_capabilities?.[field] && !host.adapter_implemented?.[field]
        && !(host.gaps ?? []).some((g) => g.kind === 'safety_not_implemented' && g.deadline)) {
        err('ADAPTER_SAFETY_GAP_UNREGISTERED', `${kind}: host can ${field} but the adapter has not implemented it and no time-boxed gap is registered`);
      }
    }
    if (host.safety_floor?.status === 'achieved'
      && !SAFETY_FIELDS.every((f) => host.adapter_implemented?.[f])) {
      err('ADAPTER_SAFETY_FLOOR_CLAIM', `${kind}: safety floor claimed achieved without both blocks implemented`);
    }
    for (const gap of host.gaps ?? []) {
      if (!gap.deadline && registry.status === 'effective') {
        err('ADAPTER_GAP_NO_DEADLINE', `${kind}: gap ${gap.kind} has no deadline`);
      } else if (today != null && gap.deadline && parseDay(gap.deadline) < today) {
        err('ADAPTER_GAP_OVERDUE', `${kind}: gap ${gap.kind} deadline ${gap.deadline} has passed`);
      }
    }
    if (today != null && host.interface_upgrade_deadline
      && parseDay(host.interface_upgrade_deadline) < today) {
      err('ADAPTER_INTERFACE_UPGRADE_OVERDUE', `${kind}: interface upgrade deadline ${host.interface_upgrade_deadline} has passed`);
    }
  }

  // Every integrations/<host> directory must be a registered host.
  if (files) {
    const dirs = new Set();
    for (const f of files) {
      const m = f.match(/^integrations\/([^/]+)\//);
      if (m && m[1] !== '_template') dirs.add(m[1]);
    }
    for (const dir of dirs) {
      const registered = hosts.some((h) => h.host_kind === dir
        || (h.adapter_path ?? '').startsWith(`integrations/${dir}/`));
      if (!registered) {
        err('ADAPTER_HOST_UNREGISTERED', `integrations/${dir} is not registered in config/adapter-registry.json; register its capability entry (level included) in the same change`);
      }
    }
  }

  // Plugin manifests must carry the registered plugin name verbatim.
  for (const manifest of ctx.manifests ?? []) {
    const host = hosts.find((h) => manifest.path.startsWith(`${h.adapter_path}/`));
    if (!host && manifest.path.startsWith('integrations/')) {
      err('ADAPTER_MANIFEST_UNREGISTERED', `${manifest.path} is a plugin manifest outside every registered adapter_path`);
    } else if (!host) {
      // A plugin package outside integrations/ (today plugins/whimwren, a second
      // Codex package under another dev name) is not in the registry yet; warn
      // until it is registered or folded into an adapter_path.
      warn('ADAPTER_MANIFEST_OUTSIDE_ADAPTER', `${manifest.path} (name ${manifest.name}) is a plugin package outside every registered adapter_path; register it or fold it into an adapter`);
    } else if (manifest.name !== host.plugin_name) {
      err('ADAPTER_MANIFEST_NAME', `${manifest.path}: plugin name ${manifest.name} != registered plugin_name ${host.plugin_name} for ${host.host_kind}`);
    }
  }
  for (const config of ctx.adapterConfigs ?? []) {
    for (const key of config.keys) {
      if (!MANIFEST_KEYS.has(key) && !(registry.config_key_allowlist ?? []).includes(key)) {
        err('ADAPTER_CONFIG_KEY', `${config.path}: config key ${key} is outside the allowlist schema`);
      }
    }
  }

  // Evidence refs must point at tracked files.
  if (files) {
    for (const host of hosts) {
      for (const item of host.evidence ?? []) {
        if (item.ref && !files.has(item.ref)) {
          err('ADAPTER_EVIDENCE_REF_MISSING', `${host.host_kind}: evidence ref ${item.ref} is not a tracked file`);
        }
      }
    }
  }

  // Exceptions: term, renewal cap, expiry with the 14-day grace, and the
  // comment <-> registration binding in both directions.
  const exceptionIds = new Set();
  for (const ex of registry.exceptions ?? []) {
    exceptionIds.add(ex.exception_id);
    if (!hostKinds.has(ex.host_kind)) err('ADAPTER_EXCEPTION_HOST', `exception ${ex.exception_id}: unknown host ${ex.host_kind}`);
    const approved = parseDay(ex.approved_at);
    const expires = parseDay(ex.expires_at);
    if (approved != null && expires != null && expires - approved > 30 * dayMs) {
      err('ADAPTER_EXCEPTION_TERM', `exception ${ex.exception_id}: term exceeds 30 days`);
    }
    if (ex.renewals > 2 && !/owner/i.test(ex.approved_by ?? '')) {
      err('ADAPTER_EXCEPTION_RENEWALS', `exception ${ex.exception_id}: renewed more than twice without the Owner's approval`);
    }
    if (ex.renewals > 0 && !ex.core_completion_task_ref) {
      err('ADAPTER_EXCEPTION_RENEWAL_TASK', `exception ${ex.exception_id}: renewal without a core-completion task`);
    }
    if (today != null && expires != null && today > expires + 14 * dayMs) {
      err('ADAPTER_EXCEPTION_EXPIRED', `exception ${ex.exception_id} expired ${ex.expires_at} and the 14-day grace is over; remove the behaviour or convert it to a core interface change`);
    } else if (today != null && expires != null && today > expires) {
      warn('ADAPTER_EXCEPTION_GRACE', `exception ${ex.exception_id} expired ${ex.expires_at}; inside the 14-day grace only removal or core completion may land for ${ex.host_kind}`);
    }
  }
  if (ctx.exceptionComments) {
    for (const id of ctx.exceptionComments) {
      if (!exceptionIds.has(id)) err('ADAPTER_EXCEPTION_COMMENT_UNREGISTERED', `code comment adapter-exception: ${id} has no registered exception entry`);
    }
    for (const id of exceptionIds) {
      if (!ctx.exceptionComments.includes(id)) {
        err('ADAPTER_EXCEPTION_COMMENT_MISSING', `exception ${id} is registered but no code comment adapter-exception: ${id} points back to it`);
      }
    }
  }

  // Core code: no per-host branch, no adapter path. Enum/list mentions of a
  // host_kind are data, not a branch, and stay allowed.
  const hostLiterals = [...hostKinds].map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  if (hostLiterals) {
    const branch = new RegExp(`(===|!==|==|!=)\\s*['"\`](${hostLiterals})['"\`]|['"\`](${hostLiterals})['"\`]\\s*(===|!==|==|!=)|case\\s+['"\`](${hostLiterals})['"\`]\\s*:`);
    for (const { path: file, text } of ctx.coreFiles ?? []) {
      text.split('\n').forEach((line, i) => {
        if (branch.test(line)) err('ADAPTER_CORE_PER_HOST_BRANCH', `${file}:${i + 1}: core branches on a host identity; express the difference through normalized events/capabilities`);
        if (new RegExp(`(^|[^\\w/.-])integrations/(${hostLiterals})/`).test(line) && !line.trim().startsWith('//')) {
          err('ADAPTER_CORE_ADAPTER_PATH', `${file}:${i + 1}: core references an adapter path; the core must not depend on a host`);
        }
      });
    }
  }

  // Warn only: an adapter carrying many lines verbatim from the core looks like
  // copied state-machine/policy semantics. Similarity never rejects.
  if (ctx.adapterFiles && ctx.coreFiles) {
    const lines = coreLineSet(ctx.coreFiles);
    for (const { path: file, text } of ctx.adapterFiles) {
      const count = duplicatedLines(text, lines);
      if (count >= 5) {
        warn('ADAPTER_DUPLICATED_CORE_LINES', `${file}: ${count} long lines duplicate core code; independent review must say whether this is translation or copied product semantics (warn-observation phase)`);
      }
    }
  }

  // Declaration vs diff, and review/approval binding to the final head and the
  // registry change hash. Enforced when admission supplies the values.
  const changed = ctx.changedFiles ?? [];
  const triggers = changed.filter(isTriggerPath);
  if (triggers.length) {
    if (!ctx.declaration) {
      warn('ADAPTER_DECLARATION_NOT_SUPPLIED', `diff touches adapter paths (${triggers.slice(0, 3).join(', ')}) but admission supplied no reuse declaration to reconcile; warn-only until admission passes ADAPTER_REUSE_DECLARATION`);
    } else {
      const d = ctx.declaration;
      const host = hosts.find((h) => h.adapter_id === d.adapter_id);
      if (!host) err('ADAPTER_DECLARATION_ADAPTER', `declared adapter_id ${d.adapter_id} is not registered (or pending-approved) in the registry`);
      if (!coreIds.has(d.core_id)) err('ADAPTER_DECLARATION_CORE', `declared core_id ${d.core_id} is not in the registry; declaring a new core is itself a violation outside the exception path`);
      if (host && d.core_interface_version != null && d.core_interface_version !== host.core_interface_version) {
        err('ADAPTER_DECLARATION_CORE_VERSION', `declared core_interface_version ${d.core_interface_version} != registered ${host.core_interface_version} for ${host.host_kind}`);
      }
      if (host && d.capability_level && d.capability_level !== host.declared_level) {
        err('ADAPTER_DECLARATION_LEVEL', `declared capability_level ${d.capability_level} != registered declared_level ${host.declared_level} for ${host.host_kind}`);
      }
      if (Array.isArray(d.paths) && d.paths.length) {
        for (const file of triggers) {
          if (!d.paths.some((p) => file === p || file.startsWith(p.endsWith('/') ? p : `${p}/`))) {
            err('ADAPTER_DECLARATION_PATH_SCOPE', `${file} is outside the declared path scope (${d.paths.join(', ')})`);
          }
        }
      }
    }
    if (!ctx.reviewHead) {
      warn('ADAPTER_REVIEW_NOT_SUPPLIED', 'diff triggers adapter reconciliation but admission supplied no independent-review head binding; warn-only until admission passes ADAPTER_REVIEW_HEAD');
    } else if (ctx.headSha && ctx.reviewHead !== ctx.headSha) {
      err('ADAPTER_REVIEW_HEAD_STALE', `independent review was bound to head ${ctx.reviewHead} but the current head is ${ctx.headSha}; re-review the final head`);
    }
    if (ctx.reviewRegistrySha256 && ctx.reviewRegistrySha256 !== contentHash) {
      err('ADAPTER_REVIEW_REGISTRY_STALE', 'registry content changed after the review/approval binding; re-approve the changed values');
    }
    if (ctx.canonicalVersion == null && ctx.canonicalSha256 == null) {
      warn('ADAPTER_CANONICAL_NOT_SUPPLIED', 'admission supplied no canonical registry version/hash to compare the mirror against; warn-only until admission passes ADAPTER_REGISTRY_CANONICAL_VERSION/_SHA256');
    }
  }

  return { errors, warnings };
}

function git(args) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

function readFiles(paths) {
  return paths.filter((p) => fs.existsSync(p)).map((p) => ({ path: p, text: fs.readFileSync(p, 'utf8') }));
}

export function collectContext(argv = process.argv.slice(2), env = process.env) {
  const baseIdx = argv.indexOf('--base');
  const base = baseIdx >= 0 ? argv[baseIdx + 1] : env.CI_BASE_SHA;
  const todayIdx = argv.indexOf('--today');
  const files = git(['ls-files', '-z']).split('\0').filter(Boolean);
  const manifests = files
    .filter((f) => /(^|\/)\.(claude|codex)-plugin\/plugin\.json$/.test(f))
    .map((f) => ({ path: f, name: JSON.parse(fs.readFileSync(f, 'utf8')).name }));
  const adapterConfigs = files
    .filter((f) => f.startsWith('integrations/') && !f.startsWith('integrations/_template/')
      && /(^|\/)[^/]*config[^/]*\.json$/.test(f))
    .map((f) => ({ path: f, keys: Object.keys(JSON.parse(fs.readFileSync(f, 'utf8'))) }));
  const coreFiles = readFiles(files.filter((f) => (f.startsWith('kernel/')
    || f.startsWith('apps/whimwren-cloud/worker/'))
    && /\.(mjs|js|ts|py)$/.test(f) && !f.includes('/generated/') && !/\.test\./.test(f)));
  const adapterFiles = readFiles(files.filter((f) => f.startsWith('integrations/')
    && !f.startsWith('integrations/_template/') && /\.(mjs|js|ts|py)$/.test(f)
    && !/\.test\./.test(f)));
  const exceptionComments = [];
  for (const { text } of [...adapterFiles, ...coreFiles]) {
    for (const m of text.matchAll(/adapter-exception:\s*([\w.-]+)/g)) exceptionComments.push(m[1]);
  }
  let changedFiles = [];
  if (base) {
    try {
      changedFiles = git(['diff', '--name-only', `${base}...HEAD`]).split('\n').filter(Boolean);
    } catch { changedFiles = []; }
  }
  let declaration = null;
  if (env.ADAPTER_REUSE_DECLARATION) {
    try { declaration = JSON.parse(env.ADAPTER_REUSE_DECLARATION); } catch { declaration = null; }
  }
  let headSha = env.ADAPTER_HEAD_SHA ?? null;
  if (!headSha) { try { headSha = git(['rev-parse', 'HEAD']).trim(); } catch { headSha = null; } }
  return {
    today: todayIdx >= 0 ? argv[todayIdx + 1] : (env.ADAPTER_REGISTRY_TODAY ?? new Date().toISOString().slice(0, 10)),
    files, manifests, adapterConfigs, coreFiles, adapterFiles, exceptionComments, changedFiles,
    declaration,
    canonicalVersion: env.ADAPTER_REGISTRY_CANONICAL_VERSION ?? null,
    canonicalSha256: env.ADAPTER_REGISTRY_CANONICAL_SHA256 ?? null,
    reviewHead: env.ADAPTER_REVIEW_HEAD ?? null,
    reviewRegistrySha256: env.ADAPTER_REVIEW_REGISTRY_SHA256 ?? null,
    headSha,
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
  const registry = JSON.parse(fs.readFileSync('config/adapter-registry.json', 'utf8'));
  const { errors, warnings } = checkRegistry(registry, collectContext());
  for (const w of warnings) console.log(`adapter-registry WARN ${w}`);
  if (errors.length) {
    console.error(`adapter-registry: ${errors.length} deterministic check(s) failed\n${errors.join('\n')}`);
    process.exit(1);
  }
  console.log(`adapter-registry: ok (${registry.hosts.length} hosts, ${registry.cores.length} cores, status ${registry.status}, ${warnings.length} warning(s))`);
}
