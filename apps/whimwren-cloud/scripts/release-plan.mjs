// The plan of an automatic production release (task 57445713; FABLE-auto-release-20261122 §2 item 2, §3).
//
// The plan job of whimwren-migrate-on-main.yml runs this on every push to main, with no credential: it reads the commit each
// public edge serves (the same /healthz and Connect smoke the rollback record reads) and compares it with the pushed
// commit by git alone. Its verdict is the mode the same run's release job calls the release workflow with, after migrate.
//   - The pushed commit is no longer main's tip: yield (mode '', and the step succeeds); the later push has its own run,
//     and its diff from the served commit carries this commit's changes too (PLAN-57445713-3c-open §B5).
//   - Nothing between a served commit and the pushed one is a release input: nothing to release (mode '').
//   - A wrangler production configuration changed: mode 'deploy' (a version rollback cannot undo a configuration).
//   - Otherwise: mode 'release'.
// An edge that names no commit, or a diff git cannot compute, fails the plan: it never guesses.
// Migrations are not planned here and are no release input: the same run's migrate job applies them before the release
// (PLAN-57445713-3c-open §B4; the Worker build reads no migration file).
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WRANGLER_CONFIGS, readEdgeCommits } from './release-worker-versions.mjs';

/**
 * What the Workers are built from, in .gitignore order: the last pattern that matches a path decides, and a leading
 * "!" excludes. The test "every file the Worker sources import is a release input" keeps this list complete.
 * Whimwren 改名 B5-M：应用目录挪到 apps/whimwren-cloud，每条旧前缀的规则紧跟一条新前缀的同义规则，
 * 这样从挪动前的线上提交比过来（旧路径删除、新路径新增）和之后的改动都算发布输入；B8 删旧前缀那半。
 */
export const RELEASE_INPUTS = Object.freeze([
  'apps/clued-cloud/**', 'apps/whimwren-cloud/**', 'apps/whimwren-connect/**',
  'kernel/**', 'protocol/agent/**', 'development/contracts/storage/*.json',
  '!apps/clued-cloud/tests/**', '!apps/whimwren-cloud/tests/**', '!apps/clued-cloud/docs/**',
  '!apps/whimwren-cloud/docs/**', '!apps/clued-cloud/evals/**', '!apps/whimwren-cloud/evals/**',
  '!apps/clued-cloud/examples/**', '!apps/whimwren-cloud/examples/**', '!apps/clued-cloud/eslint.config.mjs',
  '!apps/whimwren-cloud/eslint.config.mjs', '!apps/clued-cloud/scripts/**', '!apps/whimwren-cloud/scripts/**',
  '!apps/clued-cloud/supabase/**', '!apps/whimwren-cloud/supabase/**', '!apps/clued-cloud/worker/generated/components.ts',
  '!apps/whimwren-cloud/worker/generated/components.ts', '!apps/whimwren-connect/tests/**', '!**/*.md',
  'apps/clued-cloud/scripts/build-*', 'apps/whimwren-cloud/scripts/build-*', 'apps/clued-cloud/scripts/generate-*',
  'apps/whimwren-cloud/scripts/generate-*', 'apps/clued-cloud/scripts/sites-env.sh', 'apps/whimwren-cloud/scripts/sites-env.sh',
  'protocol/agent/agent-contract.md',
]);

const globToRegExp = (glob) => new RegExp(`^${glob.replace(/\*\*\/|\*\*|\*|\?|[.+^${}()|[\]\\]/g, (token) => ({
  '**/': '(?:.*/)?', '**': '.*', '*': '[^/]*', '?': '[^/]',
})[token] ?? `\\${token}`)}$`);
const MATCHERS = RELEASE_INPUTS.map((pattern) => ({
  include: !pattern.startsWith('!'), regexp: globToRegExp(pattern.replace(/^!/, '')),
}));

/** True when a change to this repository path changes what the Workers are built from. */
export function isReleaseInput(file) {
  let included = false;
  for (const { include, regexp } of MATCHERS) if (regexp.test(file)) included = include;
  return included;
}

const SHA = /^[0-9a-f]{40}$/;

/**
 * planRelease({ head, tip, readEdges, changedFiles }) -> { mode: 'deploy' | 'release' | '', reason, served? }
 * changedFiles(commit) lists the paths that differ between commit and head; it throws when git cannot tell.
 */
export async function planRelease({ head, tip, readEdges, changedFiles }) {
  if (head !== tip) return { mode: '', reason: 'not_tip' };
  const edge = await readEdges();
  const unreadable = Object.entries(edge).filter(([, value]) => !SHA.test(value?.source_commit ?? ''));
  if (unreadable.length) {
    throw new Error(`the edge names no served commit: ${unreadable.map(([name, value]) => `${name} (${value?.error ?? 'none'})`).join(', ')}`);
  }
  const served = Object.fromEntries(Object.entries(edge).map(([name, value]) => [name, value.source_commit]));
  const changed = new Set();
  for (const commit of new Set(Object.values(served))) {
    if (commit === head) continue;
    for (const file of changedFiles(commit)) changed.add(file);
  }
  const inputs = [...changed].filter(isReleaseInput).sort();
  if (!inputs.length) return { mode: '', reason: 'nothing', served };
  const configs = WRANGLER_CONFIGS.filter((config) => changed.has(config));
  return configs.length ? { mode: 'deploy', reason: 'config_changed', served, inputs, configs }
    : { mode: 'release', reason: 'code_changed', served, inputs };
}

const REPOSITORY = path.resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const git = (args) => {
  const run = spawnSync('git', args, { cwd: REPOSITORY, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (run.error || run.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${run.error?.message ?? run.stderr.trim()}`);
  return run.stdout;
};
/** The paths that differ between a served commit and HEAD; throws when git does not have the commit. */
export const gitChangedFiles = (commit) => git(['diff', '--name-only', '--no-renames', commit, 'HEAD']).split('\n').filter(Boolean);

// The edge is read as the rollback record reads it: three attempts, five seconds apart.
const ATTEMPTS = 3;
const RETRY_MS = 5_000;
async function readEdgesWithRetry(readEdges, wait) {
  let edge;
  for (let attempt = 1; attempt <= ATTEMPTS; attempt += 1) {
    edge = await readEdges();
    if (Object.values(edge).every((value) => SHA.test(value?.source_commit ?? ''))) return edge;
    if (attempt < ATTEMPTS) await wait(RETRY_MS);
  }
  return edge;
}

const REASONS = {
  not_tip: '本次提交已不是 main 尖端，让位给后一个提交的运行。',
  nothing: '线上提交到本次提交之间没有发布内容，不发布。',
  config_changed: 'wrangler 生产配置有变，走 deploy 的步骤。',
  code_changed: '发布内容有变、wrangler 生产配置没变，走 release 的步骤。',
};

const gitRevParse = (ref) => git(['rev-parse', ref]).trim();

export async function main({ env = process.env, readEdges = readEdgeCommits, changedFiles = gitChangedFiles,
  revParse = gitRevParse, wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = {}) {
  const head = revParse('HEAD');
  // The checkout fetched every branch at the start of this run: origin/main is main's tip as of now.
  const tip = revParse('refs/remotes/origin/main');
  const result = await planRelease({ head, tip, readEdges: () => readEdgesWithRetry(readEdges, wait), changedFiles });
  const lines = ['### 自动发布计划', '', `- 本次提交：\`${head}\``, `- main 尖端：\`${tip}\``];
  for (const [name, commit] of Object.entries(result.served ?? {})) lines.push(`- ${name} 线上提交：\`${commit}\``);
  lines.push(`- 结论：${result.mode || '不发布'}（${REASONS[result.reason]}）`);
  for (const config of result.configs ?? []) lines.push(`- 变动的配置：\`${config}\``);
  if (result.inputs) lines.push(`- 发布内容变动 ${result.inputs.length} 个文件`);
  if (env.GITHUB_STEP_SUMMARY) fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `${lines.join('\n')}\n`);
  if (env.GITHUB_OUTPUT) fs.appendFileSync(env.GITHUB_OUTPUT, `mode=${result.mode}\n`);
  console.log(lines.join('\n'));
  return result;
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(`::error title=Release plan failed::${error?.message ?? error}`);
    process.exitCode = 1;
  });
}
