#!/usr/bin/env node
// One command that says whether a change forgot to re-register a pinned file.
//
// Several registries pin the exact bytes of source files. Changing a pinned file
// without regenerating its registry fails whimwren-cloud-tests, about 16 minutes
// after the push. This runs the same checks in seconds, lists every registry
// that is out of date and prints the exact command that regenerates it.
//
//   node scripts/ci/check-pinned-registries.mjs [--base <main commit>] [--root <checkout>] [--only <id>]...
//
// Registries covered (id: registry -> regeneration):
//   reconcile  scripts/ci/whimwren-merge-reconcile-source.json   fixed workflow and Role (manual review)
//   control-source-pins  pure component-version changes in the initial control Source; all other historical pins stay fixed
//   components config/whimwren-components.json                   scripts/whimwren_components.py (bump; no stored digest)
//   agent-contract worker/generated/{agent-contract,components}.ts  generate-agent-contract.mjs
//   plugin     integrations/claude-code/whimwren/ (copies of skills/hooks)  build_claude_code_plugin.py
//   pdf-cmaps  worker/generated/pdf-cmaps.ts                    generate-pdf-cmaps.mjs (needs npm ci in apps/whimwren-cloud)
//   imprint-rules the imprint-rules block of a supabase migration   generate-imprint-domain-rules.mjs (needs npm ci)
// The last four are generated files, not pinned hashes: each generator has a --check mode and a test in CI that fails
// when the committed output is out of date, so they fail the same way and are listed here for the same reason.
// Looked at and deliberately not covered (no regeneration command, or not changed by editing a file): the
// whimwren-*-sources.json / source-pins / gated-proof registries (hand-reviewed pins of historical blobs, except the narrowly
// checked component-version derivation above), the
// handover-external acceptance (Owner-signed),
// .github/actions/ci-temporary-storage/check-workflows.mjs (hashes written by hand after review).
//
// --base is the main commit the change is measured against (components compares versions with it).
// Default: CI_BASE_SHA, then the newest main ref HEAD contains.
//
// Exit 0: every registry is up to date. Exit 1: at least one is stale (all are
// listed with remediation). Exit 2: a registry could not be checked
// (reported, never silent); under GitHub Actions that is a warning and exit 0,
// because whimwren-cloud-tests remains the authoritative check there.
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { POLICY, readMechanicalPolicy } from './component-version-integration-policy.mjs';
import { appDependencyGap } from './ci-required-selection.mjs';
import { cloudPathIn } from './cloud-app.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(HERE, '../..');
const PYTHON = process.platform === 'win32' ? 'python' : 'python3';

export const COMPONENTS_FIX = `${PYTHON} scripts/ci/component-version-integration.py --root <clean-candidate> --base <main commit> --expect-head <candidate commit> --write`;

// A component that is published by the merge itself names its own command in its line (whimwren_components.py unraised_on_main);
// the integrator sets no version, so it is offered only for the other lines, and after it: that command merges main and is
// committed, so the integrator then runs in this checkout, from the main and the candidate commit it left.
const OWN_COMMAND = / Run this and commit: (.+)$/;
const MERGED_MAIN = '$(git rev-parse origin/main)';
export function componentsFixes(details) {
  if (!details?.length) return [COMPONENTS_FIX];
  const commands = details.map((line) => OWN_COMMAND.exec(line)?.[1]), own = commands.filter(Boolean);
  if (own.length === commands.length) return [...new Set(own)];
  const rest = own.length ? COMPONENTS_FIX.replace('<clean-candidate>', '.').replace('<main commit>', MERGED_MAIN).replace('<candidate commit>', '$(git rev-parse HEAD)') : COMPONENTS_FIX;
  return [...new Set([...own, rest])];
}

const git = (root, args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const gitOk = (root, args) => { try { execFileSync('git', args, { cwd: root, stdio: 'ignore' }); return true; } catch { return false; } };

// Refs that normally hold main; used to notice a --base that is behind what the branch already merged.
export function defaultMainRefs(root) {
  try { return git(root, ['for-each-ref', '--format=%(refname)', 'refs/heads/main', 'refs/remotes/*/main', 'refs/local-verify/github/main']).split('\n').filter(Boolean); }
  catch { return []; }
}

// Explicit value, CI_BASE_SHA, else the newest main commit HEAD contains.
export function resolveBase(root, explicit, env = process.env, knownMainRefs = () => []) {
  for (const value of [explicit, env.CI_BASE_SHA]) if (value && !/^0+$/.test(value)) return value;
  const bases = new Set();
  for (const ref of knownMainRefs(root)) { try { bases.add(git(root, ['merge-base', 'HEAD', ref])); } catch { /* no shared history */ } }
  const list = [...bases];
  return list.find((a) => list.every((b) => gitOk(root, ['merge-base', '--is-ancestor', b, a]))) ?? null;
}

// The generator may be checking its uncommitted outputs. Only the controller
// authenticates a complete checkout against HEAD before loading credentials.
async function checkReconcile(root) {
  const mod = await import(pathToFileURL(path.join(root, 'scripts/ci/whimwren-merge-reconcile-source.mjs')).href);
  try {
    mod.verifyReconcileRegistration(root);
    return { id: 'reconcile', status: 'ok' };
  } catch (error) {
    return { id: 'reconcile', status: 'stale', registry: mod.SOURCE_FILE, details: [error.message],
      fix: 'review the registered workflow, Role and authority fields against their fixed pins' };
  }
}

function checkComponents(root, base) {
  if (!base) return { id: 'components', status: 'unchecked', reason: 'no base: pass --base <main commit>', fix: COMPONENTS_FIX };
  if (!gitOk(root, ['rev-parse', '--verify', '--quiet', `${base}^{commit}`])) return { id: 'components', status: 'unchecked', reason: `base ${base} is not a commit here; fetch main first`, fix: COMPONENTS_FIX };
  const result = spawnSync(PYTHON, ['scripts/whimwren_components.py', 'check', '--base', base], { cwd: root, encoding: 'utf8' });
  if (result.error) return { id: 'components', status: 'unchecked', reason: `${PYTHON} did not run: ${result.error.message}`, fix: COMPONENTS_FIX };
  if (result.status === 0) return { id: 'components', status: 'ok' };
  const lines = (result.stderr + result.stdout).split('\n').map((l) => l.trim()).filter(Boolean);
  return { id: 'components', status: 'stale', registry: 'config/whimwren-components.json', details: lines, fix: componentsFixes(lines).join('\n                  ') };
}

const CLOUD_DEPS_HINT = '   (needs the dependencies: first run  cd apps/whimwren-cloud && npm ci)';
// Generated files: the generator's own --check says whether the committed output is current.
export const GENERATED = [
  { id: 'agent-contract', registry: 'apps/whimwren-cloud/worker/generated/agent-contract.ts, components.ts', needs: [],
    cmd: ['node', 'apps/whimwren-cloud/scripts/generate-agent-contract.mjs', '--check'], fix: 'node apps/whimwren-cloud/scripts/generate-agent-contract.mjs' },
  { id: 'plugin', registry: 'integrations/claude-code/whimwren/', needs: [],
    cmd: [PYTHON, 'scripts/build_claude_code_plugin.py', '--check'], fix: `${PYTHON} scripts/build_claude_code_plugin.py` },
  { id: 'pdf-cmaps', registry: 'apps/whimwren-cloud/worker/generated/pdf-cmaps.ts', needs: ['apps/whimwren-cloud/node_modules/pdfjs-dist/package.json'],
    cmd: ['node', 'apps/whimwren-cloud/scripts/generate-pdf-cmaps.mjs', '--check'], fix: 'node apps/whimwren-cloud/scripts/generate-pdf-cmaps.mjs' + CLOUD_DEPS_HINT },
  { id: 'imprint-rules', registry: 'apps/whimwren-cloud/supabase/migrations/*_imprint_auto_domains_v1.sql', needs: ['apps/whimwren-cloud/node_modules/typescript/package.json'],
    cmd: ['node', 'apps/whimwren-cloud/scripts/generate-imprint-domain-rules.mjs', '--check'], fix: 'node apps/whimwren-cloud/scripts/generate-imprint-domain-rules.mjs' + CLOUD_DEPS_HINT },
];

// A missing dependency is a failure when the job provided the application dependencies (the selection's marker), and
// otherwise not checked here, saying why (appDependencyGap; Whimwren Task 10399304).
function checkGenerated(root, entry, env = process.env) {
  // Whimwren 改名 B5-T1 过渡：生成器脚本、依赖文件和修复命令按本检出里实际存在的云端应用目录（apps/whimwren-cloud 或
  // apps/clued-cloud）给出；GENERATED 仍按旧前缀写。
  const inCheckout = (text) => text.split(' ').map((word) => cloudPathIn(root, word)).join(' ');
  const g = { ...entry, cmd: entry.cmd.map((arg) => cloudPathIn(root, arg)), fix: inCheckout(entry.fix), registry: inCheckout(entry.registry) };
  const gap = appDependencyGap(root, g.needs, env);
  if (gap) return { id: g.id, status: gap.fail ? 'missing' : 'unchecked', reason: gap.fail ? gap.reason : `${gap.reason}; run npm ci in ${cloudPathIn(root, 'apps/whimwren-cloud')}`, fix: g.fix };
  const result = spawnSync(g.cmd[0], g.cmd.slice(1), { cwd: root, encoding: 'utf8' });
  if (result.error) return { id: g.id, status: 'unchecked', reason: `${g.cmd[0]} did not run: ${result.error.message}`, fix: g.fix };
  if (result.status === 0) return { id: g.id, status: 'ok' };
  const lines = (result.stderr + result.stdout).split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 8);
  return { id: g.id, status: 'stale', registry: g.registry, details: lines, fix: g.fix };
}

// The one generated-file list must parse; Native reads the same bytes (published by CI admission).
function checkMechanicalPolicy(root) {
  try { readMechanicalPolicy(root); return { id: 'mechanical-policy', status: 'ok' }; } catch (error) {
    return { id: 'mechanical-policy', status: 'stale', registry: POLICY, details: [error.message], fix: `edit ${POLICY}` };
  }
}

const CONTROL_SOURCE_FIX = 'node scripts/ci/whimwren-control-source-pins.mjs --base <main commit> --write';
async function checkControlPins(root, base) {
  try {
    const mod = await import(pathToFileURL(path.join(root, 'scripts/ci/whimwren-control-source-pins.mjs')).href);
    const result = await mod.checkControlSourcePins(root, { base });
    // Once merged, this commit is the trusted base of every later candidate.
    // A committed checkout (as in CI) must therefore also pass as its own base;
    // checking only against the old base let main 4b1cc800 break every PR.
    let head = null;
    try { head = git(root, ['rev-parse', 'HEAD']); } catch { /* not a Git checkout */ }
    if (result.status !== 'ok' || !head || head === base || git(root, ['status', '--porcelain', '--untracked-files=no']) !== '') return result;
    const self = await mod.checkControlSourcePins(root, { base: head });
    return self.status === 'ok' ? result
      : { ...self, details: (self.details ?? []).map((d) => `with this commit ${head.slice(0, 12)} as the trusted base: ${d}`) };
  } catch (error) {
    return { id: 'control-source-pins', status: 'unchecked', reason: error.message,
      fix: CONTROL_SOURCE_FIX.replace('<main commit>', base ?? '<main commit>') };
  }
}

export const CHECK_IDS = ['reconcile', 'components', ...GENERATED.map((g) => g.id), 'mechanical-policy', 'control-source-pins'];

export async function checkAll({ root = DEFAULT_ROOT, base = null, only = [], env = process.env, knownMainRefs } = {}) {
  const refs = knownMainRefs ?? defaultMainRefs;
  const resolved = resolveBase(root, base, env, refs);
  const want = (id) => only.length === 0 || only.includes(id);
  const results = [];
  if (want('reconcile')) results.push(await checkReconcile(root));
  if (want('components')) results.push(checkComponents(root, resolved));
  for (const g of GENERATED) if (want(g.id)) results.push(checkGenerated(root, g, env));
  if (want('mechanical-policy')) results.push(checkMechanicalPolicy(root));
  if (want('control-source-pins')) results.push(await checkControlPins(root, resolved));
  return { base: resolved, results };
}

export function render({ base, results }) {
  const out = [`pinned registries (base ${base ? base.slice(0, 12) : 'none'}):`];
  for (const r of results) {
    if (r.status === 'ok') { out.push(`  ok         ${r.id}`); continue; }
    out.push(`  ${{ stale: 'STALE     ', missing: 'MISSING   ' }[r.status] ?? 'UNCHECKED '} ${r.id}${r.registry ? `  (${r.registry})` : ''}`);
    if (r.reason) out.push(`      ${r.reason}`);
    for (const d of r.details ?? []) out.push(`      - ${d}`);
    out.push(`      regenerate: ${r.fix}`);
  }
  const stale = results.filter((r) => r.status === 'stale'), unchecked = results.filter((r) => r.status === 'unchecked');
  if (stale.length > 0) {
    out.push('fix sequence:');
    let n = 1;
    const components = stale.find((r) => r.id === 'components'), details = components?.details ?? [];
    const merging = details.filter((line) => OWN_COMMAND.test(line)).map((line) => OWN_COMMAND.exec(line)[1]);
    // A command that merges main goes first: every later step then measures against the main it brought in.
    const main = merging.length ? MERGED_MAIN : base ?? '<main commit>';
    const step = (fix) => out.push(`  ${n++}. ${fix.replace('<main commit>', main)}   (commit generated outputs before testing the final candidate)`);
    const fixes = components ? componentsFixes(details) : [];
    fixes.filter((fix) => merging.includes(fix)).forEach(step);
    if (stale.some((r) => r.id === 'control-source-pins')) out.push(`  ${n++}. ${CONTROL_SOURCE_FIX.replace('<main commit>', main)}`);
    fixes.filter((fix) => !merging.includes(fix)).forEach(step);
    for (const g of GENERATED) if (stale.some((r) => r.id === g.id)) out.push(`  ${n++}. ${g.fix.replace(CLOUD_DEPS_HINT, '')}`);
    out.push(`  ${n}. node scripts/ci/check-pinned-registries.mjs --base ${main}`);
  }
  if (stale.length) out.push(`${stale.length} registr${stale.length === 1 ? 'y is' : 'ies are'} stale; review the findings before committing.`);
  const missing = results.filter((r) => r.status === 'missing');
  if (missing.length) out.push(`${missing.length} could not be checked although the job provided the application dependencies.`);
  if (unchecked.length) out.push(`${unchecked.length} could not be checked.`);
  if (!stale.length && !unchecked.length && !missing.length) out.push('all pinned registries are up to date.');
  return out.join('\n');
}

export function exitCode(results, env = process.env) {
  // This check closes a real integration blind spot. An unavailable trusted
  // baseline or validator must fail early in CI, never become a warning-only skip.
  if (results.some((r) => r.id === 'control-source-pins' && r.status !== 'ok')) return 1;
  if (results.some((r) => r.status === 'stale' || r.status === 'missing')) return 1;
  if (results.some((r) => r.status === 'unchecked')) return env.GITHUB_ACTIONS === 'true' ? 0 : 2;
  return 0;
}

export async function main(argv, { env = process.env, log = console.log } = {}) {
  const o = { base: null, root: DEFAULT_ROOT, only: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const value = () => { if (i + 1 >= argv.length) throw new Error(`${a} needs a value`); i += 1; return argv[i]; };
    if (a === '--base') o.base = value();
    else if (a === '--root') o.root = path.resolve(value());
    else if (a === '--only') { const id = value(); if (!CHECK_IDS.includes(id)) throw new Error(`--only takes one of ${CHECK_IDS.join(', ')}`); o.only.push(id); }
    else throw new Error(`unknown argument ${a}`);
  }
  const report = await checkAll({ ...o, env });
  log(render(report));
  if (report.results.some((r) => r.status === 'unchecked') && !report.results.some((r) => r.status === 'stale') && env.GITHUB_ACTIONS === 'true') {
    log('::warning title=pinned registries::some registries could not be checked here; whimwren-cloud-tests still checks them');
  }
  return exitCode(report.results, env);
}

if (process.argv[1] && pathToFileURL(fs.realpathSync(path.resolve(process.argv[1]))).href === pathToFileURL(fs.realpathSync(fileURLToPath(import.meta.url))).href) {
  try { process.exitCode = await main(process.argv.slice(2)); } catch (error) { console.error(error.message); process.exitCode = 2; }
}
