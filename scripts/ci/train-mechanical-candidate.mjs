#!/usr/bin/env node
// The candidate tree of one batch step that needs more than a plain merge (ComponentVersioning v0.5 §2 item 6).
//   build   runs scripts of the pull request: only in a job with no secrets and no write permission. Its output is data.
//   verify  runs in the train tick on main's code; it runs nothing from the candidate, only git reads of its objects.
// Policy, manifest and release command are always read from the previous step commit (main's line), never from the PR.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { POLICY, parseMechanicalPolicy, isMechanicalPath, isMarkerPath, markerPatterns, markerOnlyDiff }
  from './component-version-integration-policy.mjs';
import { POLICY_PATH as ADMISSION, loadPolicy, layerOf } from './merge-admission-policy.mjs';
import { encodeCandidateLog, mechanicalNotice } from '../../work/actions-hosted-migration/independent-ci-v1/src/independent-control-checks-v2/train-mechanical.mjs';

const MANIFEST = 'config/whimwren-components.json';
const SHA = /^[0-9a-f]{40}$/;
const MODES = ['100644', '100755'];
const LINKS = ['120000', '160000'];
const MAX_ENTRIES = 3000, MAX_BYTES = 8 * 1024 * 1024, MAX_TOTAL = 32 * 1024 * 1024;

class Refused extends Error {
  constructor(reason, files = []) { super(reason); this.reason = reason; this.files = files; }
}
const refuse = (reason, files) => { throw new Refused(reason, files); };

function git(root, args, { input, env, ok = [0] } = {}) {
  const done = spawnSync('git', ['-c', 'core.quotepath=false', '-c', 'core.autocrlf=false', ...args],
    { cwd: root, input, env: env ? { ...process.env, ...env } : process.env, maxBuffer: 256 * 1024 * 1024 });
  if (!ok.includes(done.status)) throw new Error(`git ${args[0]} failed: ${done.stderr?.toString().slice(-500)}`);
  return { status: done.status, stdout: done.stdout };
}
const text = (root, args) => git(root, args).stdout.toString('utf8').trim();

// path -> { mode, oid } of one tree.
function treeMap(root, tree) {
  const out = new Map();
  for (const row of git(root, ['ls-tree', '-r', '-z', '--full-tree', tree]).stdout.toString('utf8').split('\0')) {
    const match = /^(\d+) \S+ ([0-9a-f]{40})\t([\s\S]+)$/.exec(row);
    if (match) out.set(match[3], { mode: match[1], oid: match[2] });
  }
  return out;
}
const blob = (root, entry) => entry ? git(root, ['cat-file', 'blob', entry.oid]).stdout.toString('utf8') : null;
const same = (a, b) => a?.oid === b?.oid && a?.mode === b?.mode;
const differing = (a, b) => [...new Set([...a.keys(), ...b.keys()])].filter(p => !same(a.get(p), b.get(p))).sort();

// Plain git merge of head into previous: the tree (with conflict markers where it conflicts) and the conflicted paths.
function plainMerge(root, previous, head) {
  const done = git(root, ['merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', previous, head], { ok: [0, 1] });
  const [tree, ...files] = done.stdout.toString('utf8').split('\0').filter(Boolean);
  return { tree, conflicted: done.status === 1 ? [...new Set(files)].sort() : [] };
}

export function compareVersions(left, right) {
  const parts = v => /^\d+(\.\d+)*$/.test(v ?? '') ? v.split('.').map(Number) : refuse('version_unreadable');
  const a = parts(left), b = parts(right);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d) return Math.sign(d);
  }
  return 0;
}

function components(root, map) {
  try {
    const data = JSON.parse(blob(root, map.get(MANIFEST)));
    return new Map(data.components.map(c => [c.id, c]));
  } catch { return refuse('manifest_unreadable', [MANIFEST]); }
}
const underRoot = (component, file) => file.startsWith(`${component.root}/`);
const released = map => [...map.values()].filter(c => c.main_release_command);

// The plugin changed by this PR would reach main under the number main already has (or a lower one).
// Unreadable throws: it is not the same answer as "no collision".
export function needsNumber(root, { previous, head }) {
  const base = text(root, ['merge-base', previous, head]);
  const before = treeMap(root, previous), merged = plainMerge(root, previous, head);
  if (merged.conflicted.length) return false;
  const after = treeMap(root, merged.tree), own = differing(treeMap(root, base), treeMap(root, head));
  const now = components(root, after);
  return released(components(root, before)).some(c => own.some(p => underRoot(c, p))
    && differing(before, after).some(p => underRoot(c, p))
    && compareVersions(now.get(c.id)?.version, c.version) <= 0);
}

// The lines of a marker file that the generators own, replaced by one fixed text: what is left is hand written.
function mask(file, content, patterns) {
  if (content === null) return null;
  return content.replace(/\r\n/g, '\n').split('\n').map(line => {
    if (file === MANIFEST) return line.replace(/("(?:version|content_sha256)": ")[0-9a-f.]+(")/, '$1<version>$2');
    for (const p of patterns) if (p.re.test(line)) return p.line;
    if (file.endsWith('.mjs') && /^export const COMPONENT_VERSION[ \t]*=/.test(line)) return '<component-version>';
    return line.replace(/\b[0-9a-f]{40}(?:[0-9a-f]{24})?\b/g, '<digest>');
  }).join('\n');
}

function merge3(dir, ours, base, theirs) {
  const files = [ours, base, theirs].map((content, i) => {
    const file = path.join(dir, `m${i}`);
    fs.writeFileSync(file, content);
    return file;
  });
  const done = spawnSync('git', ['merge-file', '-p', '-q', ...files], { maxBuffer: MAX_TOTAL });
  return done.status === 0 ? done.stdout.toString('utf8') : null;
}

function resultTree(root, dir, previous, entries) {
  if (!Array.isArray(entries) || entries.length > MAX_ENTRIES) refuse('result_invalid');
  const env = { GIT_INDEX_FILE: path.join(dir, 'index') };
  git(root, ['read-tree', previous], { env });
  let total = 0;
  const seen = new Set(), lines = [];
  for (const e of entries) {
    if (typeof e?.path !== 'string' || seen.has(e.path) || e.path.includes('\0') || e.path.startsWith('/')
      || e.path.includes('\\') || e.path.split('/').some(s => !s || s === '.' || s === '..' || s.toLowerCase() === '.git')) refuse('result_invalid');
    seen.add(e.path);
    if (e.deleted === true) { lines.push(`0 ${'0'.repeat(40)}\t${e.path}`); continue; }
    if (!MODES.includes(e.mode) || typeof e.content_base64 !== 'string') refuse('result_invalid', [e.path]);
    const content = Buffer.from(e.content_base64, 'base64');
    total += content.length;
    if (content.length > MAX_BYTES || total > MAX_TOTAL) refuse('result_too_large', [e.path]);
    const oid = git(root, ['hash-object', '-w', '--no-filters', '--stdin'], { input: content }).stdout.toString().trim();
    lines.push(`${e.mode} ${oid}\t${e.path}`);
  }
  // Removals first, so a file may replace a directory of the same name.
  git(root, ['update-index', '-z', '--index-info'], { env, input: lines.sort((a, b) => Number(!a.startsWith('0 ')) - Number(!b.startsWith('0 '))).map(l => `${l}\0`).join('') });
  return git(root, ['write-tree'], { env }).stdout.toString().trim();
}

// The build runs scripts. It stays main's code only if the pull request changed neither a script the release command
// names nor anything Python or Node would load from beside it.
function releaseChain(command, file) {
  return [...command.matchAll(/[\w./-]+\.(?:py|mjs|js)\b/g)].some(([script]) => {
    const dir = `${path.posix.dirname(script)}/`;
    if (file === script) return true;
    if (!file.startsWith(dir)) return false;
    const rest = file.slice(dir.length);
    if (rest.split('/').includes('__pycache__')) return true;
    return script.endsWith('.py') ? /^[^/]+\.(py|pyc|pyd|so)$|^[^/]+\/__init__\.[^/]+$/.test(rest) : /^[^/]+\.(mjs|cjs|js|json)$|^[^/]+\/package\.json$/.test(rest);
  });
}

// Why the pull request is not finished by the train, before anything of it runs. Returns what both sides need.
function inspect(root, dir, { previous, head, main = previous }) {
  if (!SHA.test(previous ?? '') || !SHA.test(head ?? '') || !SHA.test(main ?? '')) refuse('input_invalid');
  const bases = text(root, ['merge-base', '--all', previous, head]).split('\n');
  if (bases.length !== 1) refuse('merge_base_ambiguous');
  const maps = { base: treeMap(root, bases[0]), previous: treeMap(root, previous), head: treeMap(root, head) };
  const policy = parseMechanicalPolicy(blob(root, maps.previous.get(POLICY)) ?? '');
  const manifest = blob(root, maps.previous.get(MANIFEST));
  const patterns = file => markerPatterns(manifest, file);
  const merged = plainMerge(root, previous, head);
  maps.plain = treeMap(root, merged.tree);
  // A symlink or submodule entry that is not main's own would let main's release scripts write wherever it points.
  const trusted = treeMap(root, main);
  const links = [...new Set([maps.previous, maps.head, maps.plain].flatMap(map => [...map]
    .filter(([p, e]) => LINKS.includes(e.mode) && !same(trusted.get(p), e)).map(([p]) => p)))].sort();
  if (links.length) refuse('link_in_tree', links);
  const outside = merged.conflicted.filter(p => !isMechanicalPath(policy, p) && !isMarkerPath(policy, p));
  if (outside.length) refuse('code_conflict', outside);
  // A marker file is clean once the generated lines are ignored, on all three sides.
  const expected = new Map();
  const commands = released(components(root, maps.previous)).map(c => c.main_release_command);
  // Scripts changed by this pull request, or by an earlier batch member that is not on `main` yet, are not main's.
  const changed = [...differing(maps.base, maps.head), ...differing(trusted, maps.previous)];
  const chain = [...new Set(changed.filter(p => commands.some(c => releaseChain(c, p))))].sort();
  if (chain.length) refuse('release_chain_changed', chain);
  for (const file of merged.conflicted.filter(p => isMarkerPath(policy, p))) {
    const [o, b, t] = [maps.previous, maps.base, maps.head].map(m => mask(file, blob(root, m.get(file)), patterns(file)));
    const clean = o === null || b === null || t === null ? null : merge3(dir, o, b, t);
    if (clean === null) refuse('code_conflict', [file]);
    expected.set(file, clean);
  }
  const all = Object.fromEntries(['base', 'previous', 'head'].map(k => [k, components(root, maps[k])]));
  for (const [id, c] of all.previous) {
    // Both sides moved (or added) it, to the same number or not: two contents would share or skip a number.
    const b = all.base.get(id)?.version, h = all.head.get(id)?.version;
    if (!c.main_release_command && h !== undefined && h !== b && c.version !== b)
      refuse('component_version_collision', [MANIFEST]);
  }
  return { maps, policy, patterns, merged, expected, all };
}

const nextPatch = v => v.replace(/\d+$/, n => String(Number(n) + 1));

// Every declared version marker says what the manifest says.
function markersAgree(root, map, list) {
  const esc = v => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  for (const c of list.values()) {
    const m = c.version_marker;
    if (!m) continue;
    const file = (c.root ?? '.') === '.' ? m.file : `${c.root}/${m.file}`;
    const [head, tail] = m.pattern.split('{version}');
    const re = new RegExp(`^${esc(head)}([0-9][0-9.]*)${esc(tail ?? '')}[ \\t]*$`);
    const found = (blob(root, map.get(file)) ?? '').split(/\r?\n/).map(line => re.exec(line)?.[1]).filter(Boolean);
    if (!found.length || found.some(v => v !== c.version)) refuse('version_marker_mismatch', [file]);
  }
}

// Plugin copies are byte copies of their sources (scripts/build_claude_code_plugin.py COPIES).
function copySource(component, file) {
  const rest = file.slice(component.root.length + 1);
  if (rest.startsWith('skills/')) return rest;
  return rest.startsWith('hooks/') ? `scripts/${rest}` : null;
}

// Anything unexpected is a refusal of this pull request, never a crash of the whole train run.
const refusal = error => error instanceof Refused ? { ok: false, reason: error.reason, files: error.files }
  : { ok: false, reason: 'internal_error', files: [] };

// -> { ok: true, tree, pluginVersion, files } or { ok: false, reason, files }. `entries` is relative to `previous`.
export function verifyCandidate(root, { previous, head, main, entries }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'train-mech-verify-'));
  try {
    const { maps, policy, patterns, merged, expected, all } = inspect(root, dir, { previous, head, main });
    const tree = resultTree(root, dir, previous, entries);
    const result = treeMap(root, tree);
    const touched = [...new Set([...differing(maps.plain, result), ...merged.conflicted])].sort();
    const outside = touched.filter(p => !isMechanicalPath(policy, p) && !isMarkerPath(policy, p));
    if (outside.length) refuse('outside_lists', outside);
    for (const file of touched) {
      const after = result.get(file), plain = maps.plain.get(file);
      if (isMechanicalPath(policy, file)) {
        if (after && !MODES.includes(after.mode)) refuse('outside_lists', [file]);
        continue;
      }
      if (!after || !plain || after.mode !== plain.mode) refuse('outside_lists', [file]);
      const want = expected.get(file) ?? blob(root, plain);
      if (!markerOnlyDiff(want, blob(root, after), patterns(file), file)) refuse('outside_lists', [file]);
    }
    // A protected file is whatever plain git makes of it: the Owner's Grant covers nothing the release run wrote.
    const admission = loadPolicy(blob(root, maps.previous.get(ADMISSION)) ?? '').policy;
    const changed = touched.filter(p => !admission || layerOf([p], admission) === 'protected');
    if (changed.length) refuse('protected_file_differs', changed);
    // A conflicted file still holding the merge's own bytes was not regenerated.
    const stale = merged.conflicted.filter(p => same(result.get(p), maps.plain.get(p)));
    if (stale.length) refuse('not_regenerated', stale);
    const folded = new Map();
    for (const p of result.keys()) folded.set(p.toLowerCase(), (folded.get(p.toLowerCase()) ?? 0) + 1);
    const twins = touched.filter(p => folded.get(p.toLowerCase()) > 1);
    if (twins.length) refuse('result_invalid', twins);
    const now = components(root, result);
    let pluginVersion = null;
    for (const [id, c] of now) {
      const sides = [all.previous, all.head].map(side => side.get(id)?.version).filter(v => v !== undefined);
      if (sides.some(v => compareVersions(c.version, v) < 0)) refuse('version_lowered', [MANIFEST]);
      // Only the released component takes a new number here, and only the next one.
      const main = all.previous.get(id);
      if (!sides.includes(c.version) && !(main?.main_release_command && c.version === nextPatch(main.version)))
        refuse('version_invalid', [MANIFEST]);
    }
    markersAgree(root, result, now);
    for (const c of released(all.previous)) {
      for (const file of touched.filter(p => underRoot(c, p))) {
        const source = copySource(c, file);
        if (source && isMechanicalPath(policy, file) && result.get(file)?.oid !== result.get(source)?.oid) refuse('copy_differs', [file]);
      }
    }
    for (const c of released(all.previous)) {
      const after = now.get(c.id);
      if (!after || after.main_release_command !== c.main_release_command) refuse('release_command_changed', [MANIFEST]);
      if (differing(maps.previous, result).some(p => underRoot(c, p))) {
        if (compareVersions(after.version, c.version) <= 0) refuse('version_not_raised', [MANIFEST]);
        pluginVersion = after.version;
      }
    }
    return { ok: true, tree, pluginVersion, files: touched };
  } catch (error) {
    return refusal(error);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

// Nothing but what a shell and the generators need: no token of the job reaches the candidate's scripts.
const KEEP = ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'ComSpec', 'PATHEXT', 'TEMP', 'TMP', 'TMPDIR', 'LANG'];
const HOMES = ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA'];
const cleanEnv = home => Object.fromEntries([...KEEP.filter(k => process.env[k] !== undefined).map(k => [k, process.env[k]]),
  ...HOMES.map(k => [k, home])]);

function run(cwd, command, env) {
  const done = spawnSync(command, { cwd, env, shell: true, encoding: 'utf8', timeout: 10 * 60_000, maxBuffer: MAX_TOTAL });
  if (done.status !== 0) {
    process.stderr.write(`${done.stdout ?? ''}${done.stderr ?? ''}`.slice(-4000));
    refuse('release_command_failed');
  }
}

// Everything verify refuses before it needs a built tree, so the train starts no run that cannot be accepted.
export function precheck(root, { previous, head, main = previous }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'train-mech-precheck-'));
  try {
    inspect(root, dir, { previous, head, main });
    return { ok: true };
  } catch (error) {
    return refusal(error);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

// What turns `previous`'s tree into the verified `tree`. content is set only for blobs neither `previous` nor `head` has.
export function treeDelta(root, { previous, head, tree }) {
  const before = treeMap(root, previous), after = treeMap(root, tree);
  const known = new Set([...before.values(), ...treeMap(root, head).values()].map(e => e.oid));
  const files = differing(before, after).map(file => {
    const entry = after.get(file);
    if (!entry) return { path: file, deleted: true };
    return { path: file, mode: entry.mode, oid: entry.oid,
      ...(known.has(entry.oid) ? {} : { content: git(root, ['cat-file', 'blob', entry.oid]).stdout }) };
  });
  return { baseTree: text(root, ['rev-parse', `${previous}^{tree}`]), files };
}

// Commands of the previous step commit's manifest; `python` overrides the interpreter name (Windows has no python3).
export function buildCandidate(root, { previous, head, main, python = 'python3', trigger }) {
  // A failed landing check can be any required check: only a number collision is something the release command mends.
  try {
    if (trigger === 'version_collision' && !needsNumber(root, { previous, head }))
      return { ok: false, previous, head, reason: 'not_a_collision', files: [] };
  } catch (error) { return { previous, head, ...refusal(error) }; }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'train-mech-build-'));
  const tree = path.join(dir, 'candidate');
  try {
    const { maps, policy, merged, all } = inspect(root, dir, { previous, head, main });
    git(root, ['clone', '--quiet', '--shared', '--no-checkout', path.resolve(root), tree]);
    // Python reads and writes compiled files here, never the `__pycache__` directories of the tree.
    const env = { ...cleanEnv(dir), PYTHONPYCACHEPREFIX: path.join(dir, 'pycache'), GIT_AUTHOR_NAME: 'train-mechanical', GIT_AUTHOR_EMAIL: 'train-mechanical@invalid',
      GIT_COMMITTER_NAME: 'train-mechanical', GIT_COMMITTER_EMAIL: 'train-mechanical@invalid' };
    git(tree, ['config', 'core.autocrlf', 'false']); git(tree, ['config', 'core.symlinks', 'false']);
    git(tree, ['checkout', '--quiet', '--detach', head]);
    // `git fetch origin main` of the release command must see exactly the previous step, and nothing newer.
    git(tree, ['update-ref', 'refs/heads/main', previous]);
    git(tree, ['remote', 'set-url', 'origin', tree]);
    git(tree, ['update-ref', 'refs/remotes/origin/main', previous]);
    git(tree, ['merge', '--no-commit', '--no-ff', previous], { ok: [0, 1], env });
    for (const file of merged.conflicted) {
      if (isMarkerPath(policy, file)) {
        // The hand-written lines were shown to merge cleanly, so only generated lines take main's side.
        const [o, b, t] = [maps.head, maps.base, maps.previous].map(m => blob(root, m.get(file)));
        const files = [o, b, t].map((content, i) => {
          const f = path.join(dir, `r${i}`);
          fs.writeFileSync(f, content);
          return f;
        });
        const done = spawnSync('git', ['merge-file', '-p', '-q', '--theirs', ...files], { maxBuffer: MAX_TOTAL });
        if (done.status !== 0) refuse('code_conflict', [file]);
        fs.writeFileSync(path.join(tree, file), done.stdout);
      } else if (maps.plain.has(file)) {
        // The conflicted bytes stay until the release command overwrites them; verify refuses them otherwise.
        fs.mkdirSync(path.dirname(path.join(tree, file)), { recursive: true });
        fs.writeFileSync(path.join(tree, file), git(root, ['cat-file', 'blob', maps.plain.get(file).oid]).stdout);
      } else fs.rmSync(path.join(tree, file), { force: true });
      git(tree, ['add', '-A', '--', file]);
    }
    git(tree, ['commit', '--quiet', '--no-verify', '-m', 'mechanical merge'], { env });
    const commit = () => {
      git(tree, ['add', '-A']);
      git(tree, ['commit', '--quiet', '--no-verify', '--allow-empty', '-m', 'mechanical outputs'], { env });
    };
    const [component] = released(all.previous);
    if (!component) refuse('release_command_missing', [MANIFEST]);
    const command = component.main_release_command.replace(/\bpython3\b/g, python);
    run(tree, command, env);
    commit();
    const after = treeMap(tree, 'HEAD');
    const entries = differing(maps.previous, after).map(file => {
      const entry = after.get(file);
      return entry ? { path: file, mode: entry.mode, content_base64: git(tree, ['cat-file', 'blob', entry.oid]).stdout.toString('base64') }
        : { path: file, deleted: true };
    });
    return { ok: true, previous, head, entries };
  } catch (error) {
    return { previous, head, ...refusal(error) };
  } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); }
}

// --main is never defaulted: with --previous in its place, an earlier batch member's release scripts would run as main's.
function usage() {
  console.error('usage: train-mechanical-candidate.mjs build|verify --previous SHA --head SHA --main SHA [--trigger conflict|version_collision] [--root DIR] [--out FILE] [--candidate FILE] [--pr N]');
  process.exit(2);
}

if (import.meta.main) {
  const [mode, ...rest] = process.argv.slice(2);
  const arg = name => { const i = rest.indexOf(`--${name}`); return i < 0 ? undefined : rest[i + 1]; };
  const root = arg('root') ?? '.', input = { previous: arg('previous'), head: arg('head'), main: arg('main'), ...(arg('python') ? { python: arg('python') } : {}),
    ...(arg('trigger') ? { trigger: arg('trigger') } : {}) };
  if (!input.main && mode !== 'emit') usage();
  let out;
  if (mode === 'build') out = buildCandidate(root, input);
  else if (mode === 'verify') {
    let candidate = null;
    try {
      if (fs.statSync(arg('candidate')).size <= 2 * MAX_TOTAL) candidate = JSON.parse(fs.readFileSync(arg('candidate'), 'utf8'));
    } catch { /* unreadable is refused below */ }
    out = candidate?.ok ? verifyCandidate(root, { ...input, entries: candidate.entries })
      : { ok: false, reason: String(candidate?.reason ?? 'result_invalid'), files: [] };
  } else if (mode === 'emit') {
    process.stdout.write(encodeCandidateLog(fs.readFileSync(arg('candidate'), 'utf8')));
    process.exit(0);
  } else usage();
  if (mode === 'verify' && arg('pr')) console.log(mechanicalNotice({ pr: Number(arg('pr')), headSha: input.head, previousSha: input.previous, outcome: out }));
  if (arg('out')) fs.writeFileSync(arg('out'), JSON.stringify(out));
  else process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
}
