#!/usr/bin/env node
// Whether a push to main publishes the fleet package (task 51776de0, PR-A part 1).
//
//   node fleet-plan.mjs plan [<commit>]    the migrate-on-main workflow's plan job: writes fleet= and fleet_key= to GITHUB_OUTPUT
//   node fleet-plan.mjs touches <commit>   the board: whether the commit changes a file of the package tree (one JSON line)
//   node fleet-plan.mjs halted [<commit>]  the board, read only: one JSON line {commit, halted, fleet, fleet_key, run_id}; the commit defaults
//                                          to the tip of main (GITHUB_REPOSITORY, GH_TOKEN); GITHUB_OUTPUT is not written
//
// planFleet answers one of four, in this order:
//   not_tip   the commit is not the tip of main: a newer push decides, nothing is read;
//   nothing   the package tree (universal.mjs selectTree, the one rule of what a package holds) is the newest sealed package's;
//   halted    the same fleet_key already failed in a fleet-publish job (looked back over one page of runs, up to the first
//             successful fleet-publish): a person fixes the cause, the key changes with the fix;
//   publish   otherwise.
// fleet_key names what a publish would ship: the selected files (path, mode, blob) and the blobs of the tools that publish it. The
// same key is the same publish, so a failed key is not retried by itself and a changed key is never blocked by an older failure.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { acceptResourceOf, readAnswer, statusReader } from './accept-door.mjs';
import { selectTree, tagOf } from './universal.mjs';
import { compareVersion, versionOrderOf } from '../../src/selfcheck.mjs';

const WORKFLOW = 'whimwren-migrate-on-main.yml';
// the tools a publish runs; a change in one of them is a different publish (the push chain's own publish workflow, the caller that
// orders it, and the acceptance script; not the Worker release workflow, which a package publish no longer runs)
export const TOOLS = Object.freeze(['.github/workflows/whimwren-fleet-publish.yml', '.github/workflows/whimwren-migrate-on-main.yml', 'scripts/ci/whimwren-fleet-accept.mjs']);
export const JOB_PREFIX = 'fleet / fleet-publish ';
const API = 'https://api.github.com';
const sha256 = b => createHash('sha256').update(b).digest('hex');
const fail = (code, detail) => { throw Object.assign(new Error(detail === undefined ? code : `${code} ${JSON.stringify(detail)}`), { code, detail }); };
const check = (ok, code, detail) => { if (!ok) fail(code, detail); };

// ---- git (a checkout with the history)
function git(root, args, { input, ok = [0] } = {}) {
  const r = spawnSync('git', ['-C', root, ...args], { input, maxBuffer: Infinity, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' } });
  check(r.error === undefined && ok.includes(r.status), 'FLEET_PLAN_GIT_FAILED', { command: args.slice(0, 2).join(' '), status: r.status, stderr: String(r.stderr ?? r.error ?? '').slice(-300) });
  return r;
}

// listing: Map(path -> { mode, oid }) and read(paths) -> Map(path -> Buffer), the two things selectTree takes
export async function gitTree({ root, commit }) {
  const listing = new Map();
  for (const rec of git(root, ['ls-tree', '-r', '-z', '--full-tree', commit]).stdout.toString('utf8').split('\0')) {
    if (!rec) continue;
    const tab = rec.indexOf('\t');
    const [mode, , oid] = rec.slice(0, tab).split(' ');
    listing.set(rec.slice(tab + 1), { mode, oid });
  }
  const read = async paths => {
    const out = git(root, ['cat-file', '--batch'], { input: paths.map(p => listing.get(p).oid).join('\n') + '\n' }).stdout;
    const res = new Map();
    let at = 0;
    for (const p of paths) {
      const nl = out.indexOf(0x0a, at);
      const [oid, type, size] = out.subarray(at, nl).toString('ascii').split(' ');
      check(oid === listing.get(p).oid && type === 'blob', 'FLEET_PLAN_BLOB_REFUSED', p);
      res.set(p, Buffer.from(out.subarray(nl + 1, nl + 1 + Number(size))));
      at = nl + 1 + Number(size) + 1;
    }
    return res;
  };
  return { listing, read };
}

// the package tree of a commit: Map(path -> "mode oid")
export async function selectedTree({ listing, read }) {
  const map = new Map();
  for (const p of await selectTree(listing, read)) map.set(p, `${listing.get(p).mode} ${listing.get(p).oid}`);
  return map;
}

const sameTree = (a, b) => a.size === b.size && [...a].every(([p, v]) => b.get(p) === v);
const keyOf = (tree, tools) => sha256([...[...tree].sort(([a], [b]) => Buffer.compare(Buffer.from(a), Buffer.from(b))).map(([p, v]) => `${v}\t${p}`),
  ...TOOLS.map((p, i) => `tool\t${p}\t${tools[i] ?? '-'}`)].join('\n') + '\n');

export async function planFleet({ commit, io }) {
  if (await io.tip() !== commit) return { fleet: 'not_tip', fleet_key: null };
  const sealed = await io.sealed();
  const ancestor = await io.isAncestor(sealed.commit, commit);
  check(ancestor === true, 'FLEET_PLAN_SEALED_NOT_IN_HISTORY', { sealed: sealed.commit, tag: sealed.tag });
  const [then, now] = [await io.tree(sealed.commit), await io.tree(commit)];
  if (sameTree(then, now)) return { fleet: 'nothing', fleet_key: null, sealed: sealed.tag };
  const fleet_key = keyOf(now, await io.tools(commit));
  const name = `${JOB_PREFIX}${fleet_key}`;
  for await (const run of io.history()) {
    const jobs = typeof run.jobs === 'function' ? await run.jobs() : run.jobs;
    for (const job of jobs ?? []) {
      if (!String(job.name).startsWith(JOB_PREFIX)) continue;
      if (job.conclusion === 'success') return { fleet: 'publish', fleet_key, sealed: sealed.tag };
      if (job.conclusion === 'failure' && job.name === name) return { fleet: 'halted', fleet_key, run_id: String(run.id), sealed: sealed.tag };
    }
  }
  return { fleet: 'publish', fleet_key, sealed: sealed.tag };
}

// touches: the commit against its parent
export async function touches({ commit, io }) {
  const parent = await io.parent(commit);
  return { commit, touches: !sameTree(await io.tree(parent), await io.tree(commit)) };
}

// ---- GitHub (read only)
export function githubIo({ repository, token, fetch = globalThis.fetch, readStatus }) {
  const headers = accept => ({ authorization: `Bearer ${token}`, accept, 'x-github-api-version': '2022-11-28', 'user-agent': 'fleet-plan' });
  const get = async (url, accept = 'application/vnd.github+json') => {
    const res = await fetch(url.startsWith('http') ? url : `${API}/repos/${repository}${url}`, { headers: headers(accept) });
    check(res.ok, 'FLEET_PLAN_GITHUB_FAILED', { url: String(url).replace(API, ''), status: res.status });
    return res;
  };
  const json = async url => (await get(url)).json();
  return {
    tip: async () => (await json('/git/ref/heads/main')).object.sha,
    // the newest fleet package that carries acceptance.json; its commit comes from its request, and the door must answer accepted
    async sealed() {
      // every page up to the first empty one (the list holds more than 100 releases, the old date-style tags among them)
      const releases = [];
      for (let page = 1; ; page++) {
        const part = await json(`/releases?per_page=100&page=${page}`);
        if (!Array.isArray(part) || part.length === 0) break;
        releases.push(...part);
      }
      // a tag whose version is not a version string (fleet-node-2026.11.26-b9cca4ca, from before the version syntax) is skipped, not an error
      const tags = releases.filter(r => !r.draft && /^fleet-node-/.test(r.tag_name) && versionOrderOf(r.tag_name.slice('fleet-node-'.length)) !== null
        && r.assets?.some(a => a.name === `${r.tag_name}.acceptance.json`)).map(r => r.tag_name);
      check(tags.length > 0, 'FLEET_PLAN_SEALED_MISSING');
      const tag = tags.sort((a, b) => compareVersion(a.slice('fleet-node-'.length), b.slice('fleet-node-'.length))).at(-1);
      const release = releases.find(r => r.tag_name === tag);
      const asset = release.assets.find(a => a.name === `${tag}.acceptance-request.json`);
      check(asset, 'FLEET_PLAN_SEALED_REQUEST_MISSING', tag);
      const bytes = Buffer.from(await (await get(asset.url, 'application/octet-stream')).arrayBuffer());
      const request = JSON.parse(bytes.toString('utf8'));
      check(tagOf(request.version) === tag && request.repository === repository && typeof request.commit === 'string' && request.commit.length === 40, 'FLEET_PLAN_SEALED_REQUEST_REFUSED', tag);
      const requestSha256 = sha256(bytes);
      const resource = acceptResourceOf({ repository, version: request.version, archiveSha256: request.archive_sha256, requestSha256 });
      const answer = readAnswer(await (readStatus ?? statusReader())(resource, {}), { resource, requestSha256 });
      check(answer.kind === 'accepted', 'FLEET_PLAN_SEALED_NOT_ACCEPTED', { tag, status: answer.kind });
      return { tag, commit: request.commit };
    },
    // one page of the newest 100 runs of the workflow on main, jobs read lazily
    async *history() {
      const page = await json(`/actions/workflows/${WORKFLOW}/runs?branch=main&event=push&per_page=100`);
      for (const run of page.workflow_runs ?? []) {
        yield { id: run.id, jobs: async () => (await json(`/actions/runs/${run.id}/attempts/1/jobs?per_page=100`)).jobs ?? [] };
      }
    },
  };
}

function gitIo(root, github) {
  return {
    ...github,
    isAncestor: async (a, b) => git(root, ['merge-base', '--is-ancestor', a, b], { ok: [0, 1] }).status === 0,
    tree: async commit => selectedTree(await gitTree({ root, commit })),
    tools: async commit => TOOLS.map(p => {
      const r = spawnSync('git', ['-C', root, 'rev-parse', '--verify', '-q', `${commit}:${p}`], { windowsHide: true });
      return r.status === 0 ? r.stdout.toString('utf8').trim() : null;
    }),
    parent: async commit => git(root, ['rev-parse', `${commit}^`]).stdout.toString('utf8').trim(),
  };
}

// `io`: a test seam, used in place of the git and GitHub readers
export async function main(argv, env = process.env, io = null) {
  const [sub, arg] = argv;
  const root = fileURLToPath(new URL('../../../..', import.meta.url));
  if (sub === 'halted') {
    check(env.GITHUB_REPOSITORY && env.GH_TOKEN, 'USAGE', 'fleet-plan.mjs halted [<commit>] (GITHUB_REPOSITORY, GH_TOKEN)');
    const reader = io ?? gitIo(root, githubIo({ repository: env.GITHUB_REPOSITORY, token: env.GH_TOKEN }));
    const commit = arg ?? await reader.tip();
    check(typeof commit === 'string' && commit !== '', 'USAGE', 'fleet-plan.mjs halted [<commit>]');   // a commit that is not the tip answers not_tip, nothing is read
    const r = await planFleet({ commit, io: reader });
    const result = { commit, halted: r.fleet === 'halted', fleet: r.fleet, fleet_key: r.fleet_key ?? null, run_id: r.run_id ?? null };
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return result;
  }
  const commit = arg ?? env.GITHUB_SHA;
  check(/^[0-9a-f]{40}$/.test(commit ?? ''), 'USAGE', 'fleet-plan.mjs plan|touches [<commit>]');
  if (sub === 'touches') {
    const result = await touches({ commit, io: gitIo(root, {}) });
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return result;
  }
  check(sub === 'plan' && env.GITHUB_REPOSITORY && env.GH_TOKEN, 'USAGE', 'fleet-plan.mjs plan [<commit>] (GITHUB_REPOSITORY, GH_TOKEN)');
  const result = await planFleet({ commit, io: gitIo(root, githubIo({ repository: env.GITHUB_REPOSITORY, token: env.GH_TOKEN })) });
  const lines = `fleet=${result.fleet}\nfleet_key=${result.fleet_key ?? ''}\n`;
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, lines);
  process.stdout.write(`${JSON.stringify(result)}\n`);
  return result;
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch(e => { process.stderr.write(`${e.code ?? 'ERROR'}: ${e.message}\n`); process.exitCode = 1; });
}
