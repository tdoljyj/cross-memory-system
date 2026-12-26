#!/usr/bin/env node
// Fleet acceptance, the release workflow's part (Task 87d330d0;
// PLAN-accept-binding-20261125 section 3; migration
// 20261125100000_fleet_accept_door_v1.sql).
//
// The fleet-accept mode of whimwren-cloud-production-release.yml opens the
// Owner's request to accept one universal node package. It changes nothing
// in production but that pending request: the Owner's approval on the
// confirmation page is the acceptance, and nothing here can give it.
//
//   whimwren-fleet-accept.mjs input
//     reads FLEET_VERSION and FLEET_REQUEST_SHA256, downloads the package's
//     acceptance request and SHA256SUMS from its public Release (no token),
//     checks them and prints the door's input as one JSON line. It holds no
//     credential and runs before any is read. What it checks:
//       - the request file's bytes have the sha256 the run was given;
//       - it is this repository's request for this version;
//       - the Release's SHA256SUMS names the request's archive hash for the tar;
//       - the request's commit is an ancestor of the checked-out main.
//     Only checked values of fixed shapes reach the door's input; no
//     downloaded byte reaches a shell or SQL text.
//   whimwren-fleet-accept.mjs previous-interfaces, then record-interfaces
//     in the preflight run a fleet release dispatches at its exact commit,
//     before any migration: replay the previous sealed generation's node contract
//     against this commit's migrations (no credential), then record the
//     result with the release login and print it for the publisher. The
//     seal transaction finds the row by commit, migrations and predecessor.
//   whimwren-fleet-accept.mjs report [--error-file <psql stderr>]
//     reads the door's answer on standard input, writes the confirmation link
//     to the run summary and exits 0 when the request is pending or the
//     package is already accepted.
//
// The door is whimwren_private.fleet_accept_door_v1(jsonb): only the database
// login of the clued-release environment may execute it. The workflow gives
// it this script's input as COPY data, never as SQL text.

import { execFileSync } from "node:child_process";
import { VERSION_TAG_GLOBS } from '../../work/independent-ci-resident-v1/rollout/fleet/universal.mjs';
import crypto from "node:crypto";
import fs from "node:fs";
import os from 'node:os';
import path from 'node:path';
import { verifyInterfaceEvidence } from './whimwren-fleet-interface-evidence.mjs';
import { acceptanceBytes, acceptanceOf } from '../../work/independent-ci-resident-v1/src/fleet-acceptance.mjs';
import { acceptResourceOf, noticeOf, noticeReader, readAnswer, statusReader } from '../../work/independent-ci-resident-v1/rollout/fleet/accept-door.mjs';
import { migrationTreeDigest, previousContractCheck } from '../../work/independent-ci-resident-v1/rollout/fleet/previous-interface-check.mjs';
import { checkLines, checksOf } from '../../work/independent-ci-resident-v1/rollout/fleet/release-admission.mjs';
import { INTERFACES_LABEL } from '../../work/independent-ci-resident-v1/rollout/fleet/release-migrations.mjs';
import { deliveryBound, deliverySubject, fleetDeliveryPreflight, fleetRingwalk, pwshRingwalkJudge, readFailureDetail } from '../../work/independent-ci-resident-v1/rollout/fleet/delivery-preflight.mjs';
import { verifyDeliveryTree } from '../../work/independent-ci-resident-v1/rollout/fleet/delivery-reader.mjs';
import { deliveryWorkflowPacket, STAGED_PAYLOAD_MAX_LENGTH, STAGED_REQUEST_MAX_BYTES } from '../../work/independent-ci-resident-v1/rollout/fleet/delivery-workflow.mjs';
import { sourceHashOf, validateAcceptance } from '../../work/independent-ci-resident-v1/rollout/fleet/install.mjs';
import { compareVersion, LEGACY_VERSION_BODY, VERSION_BODY, versionOrderOf, versionTitleOf } from '../../work/independent-ci-resident-v1/src/selfcheck.mjs';
import { checkDeliveryAssets, checkDeliveryKit, checksAll, checkLinesAll, deliveryAssetManifestName, DRILL_RESERVED, namesDrillReserved, notJudged, readRequest } from '../../work/independent-ci-resident-v1/rollout/fleet/publish.mjs';

export { checkDeliveryKit };

export const DOOR_FUNCTION = "whimwren_private.fleet_accept_door_v1(jsonb)";
export const ACTION = "fleet.accept";
export const REQUEST_CONTRACT = "clued.independent-ci.fleet-node-acceptance-request/1";
// Whimwren rename (B4, database contract names): a request's bytes are pinned by its sha256 on a public Release, so a published
// request keeps the old name for good; the package writer (src/fleet-acceptance.mjs) switches later. Either name is accepted.
export const REQUEST_CONTRACT_NEW = "whimwren.independent-ci.fleet-node-acceptance-request/1";
export const REQUEST_CONTRACTS = Object.freeze([REQUEST_CONTRACT, REQUEST_CONTRACT_NEW]);
const DEFAULT_ORIGIN = "https://whimwren.com";
const VERSION = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;
const HEX64 = /^[0-9a-f]{64}$/;
// 25282558：逐环演算用候选提交里的判定代码；本作业检出的是工作流的 ref，不是 candidate.commit，故按提交从 git 取。
const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const candidateFileReader = commit => async rel => {
  if (!/^[0-9a-f]{40}$/.test(commit ?? '')) refuse('FLEET_DELIVERY_INPUT_REFUSED');
  return execFileSync('git', ['show', `${commit}:work/independent-ci-resident-v1/${rel}`], { cwd: REPO_ROOT, maxBuffer: 64 << 20 });
};
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const MAX_ASSET_BYTES = 1024 * 1024;
const RUN_ID = /^[1-9][0-9]{0,19}$/;
const COMMIT = /^[0-9a-f]{40}$/;

const refuse = (code, detail) => { throw new Error(detail ? `${code}: ${detail}` : code); };
// 逐项报全（任务 9d29171f）：第一行仍是拒绝码（CLI 注解只取第一行），其后每项不符一行进日志。行是 [ok, 字段, 实际, 期望]。
const refuseEach = (code, rows) => {
  const checks = checksOf(rows.map(([ok, field, actual, expected]) => [ok, code, field, actual, expected]));
  if (checks.length) throw new Error([code, ...checkLines(checks)].join('\n'));
};
// 53326f79：登记预检的一项不符一行（与 checkLines 同一格式），挂在拒绝码第一行之后。
const problemLine = problem => {
  const where = problem.field ?? problem.node ?? problem.id;
  const head = where ? `${problem.reason} ${where}` : problem.reason;
  if (problem.actual !== undefined || problem.expected !== undefined) return `${head}: actual ${problem.actual ?? 'null'}, expected ${problem.expected ?? 'null'}`;
  if (problem.detail !== undefined) return `${head}: ${problem.detail}`;
  return head;
};

export function runInputs(env) {
  const version = env.FLEET_VERSION ?? "";
  const requestSha256 = env.FLEET_REQUEST_SHA256 ?? "";
  const repository = env.GITHUB_REPOSITORY ?? "";
  if (!VERSION.test(version)) refuse("FLEET_ACCEPT_VERSION_INVALID");
  if (!HEX64.test(requestSha256)) refuse("FLEET_ACCEPT_REQUEST_SHA256_INVALID");
  if (!REPOSITORY.test(repository)) refuse("FLEET_ACCEPT_REPOSITORY_INVALID");
  return { version, requestSha256, repository };
}

export const tagOf = (version) => `fleet-node-${version}`;
export const requestAssetName = (version) => `${tagOf(version)}.acceptance-request.json`;
// The public download address of one Release asset; nothing is sent with it.
export const assetUrl = (repository, version, name) =>
  `https://github.com/${repository}/releases/download/${encodeURIComponent(tagOf(version))}/${encodeURIComponent(name)}`;

// 预检多项一次报全（任务 e4117208）：逐项判完再抛一次。第一行仍是第一项不符的拒绝码（CLI 注解只取第一行），其后每项一行进日志，
// 每项保留自己的原码；前一项失败使后一项无数据可比时记 NOT_JUDGED 并写原因。detail.checks 同 release-admission 的 checksOf。
// 下载来的字节只以截短的 JSON 字符串进日志（换行被转义），不会成为工作流命令。
const safe = v => typeof v === 'string' ? JSON.stringify(v.slice(0, 80)) : v;
const refuseChecks = rows => {
  const checks = checksAll(rows);
  const first = checks.find(c => c.status !== 'NOT_JUDGED');
  if (first) throw Object.assign(new Error([first.code, ...checkLinesAll(checks)].join('\n')), { code: first.code, detail: { checks } });
};

// The checked request: the door's one resource and the commit to hold to main.
export function checkRequest({ version, requestSha256, repository }, requestBytes, sumsBytes) {
  const actualSha = crypto.createHash("sha256").update(requestBytes).digest("hex");
  let request, sums;
  try { request = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(requestBytes)); } catch { request = undefined; }
  try { sums = new TextDecoder("utf-8", { fatal: true }).decode(sumsBytes); } catch { sums = undefined; }
  const readable = request !== undefined;
  const isObject = readable && request !== null && typeof request === "object" && !Array.isArray(request);
  const noRequest = readable ? "the request is not a JSON object" : "the request is unreadable";
  const rows = [
    [actualSha === requestSha256, "FLEET_ACCEPT_REQUEST_SHA256_MISMATCH", "request.sha256", actualSha, requestSha256],
    [readable, "FLEET_ACCEPT_REQUEST_UNREADABLE", "request.json", "unreadable", "UTF-8 JSON"],
  ];
  const fields = [
    ["FLEET_ACCEPT_REQUEST_CONTRACT", "contract", () => REQUEST_CONTRACTS.includes(request.contract), REQUEST_CONTRACTS.join(" or ")],
    ["FLEET_ACCEPT_REQUEST_VERSION", "version", () => request.version === version, version],
    ["FLEET_ACCEPT_REQUEST_REPOSITORY", "repository", () => request.repository === repository, repository],
    ["FLEET_ACCEPT_REQUEST_ARCHIVE", "archive_sha256", () => typeof request.archive_sha256 === "string" && HEX64.test(request.archive_sha256), "64 hex"],
    ["FLEET_ACCEPT_REQUEST_COMMIT", "commit", () => typeof request.commit === "string" && /^[0-9a-f]{40}$/.test(request.commit), "40 hex"],
  ];
  for (const [code, field, ok, expected] of fields) {
    if (field === "contract" && readable) { rows.push([isObject && ok(), code, "request.contract", isObject ? safe(request.contract) : "not a JSON object", expected]); continue; }
    rows.push(isObject ? [ok(), code, `request.${field}`, safe(request[field]), expected] : notJudged(code, `request.${field}`, noRequest));
  }
  rows.push([sums !== undefined, "FLEET_ACCEPT_SHA256SUMS_UNREADABLE", "SHA256SUMS", "unreadable", "UTF-8 text"]);
  const onRelease = "FLEET_ACCEPT_ARCHIVE_NOT_ON_RELEASE";
  if (sums === undefined) rows.push(notJudged(onRelease, "SHA256SUMS.tar", "SHA256SUMS is unreadable"));
  else if (!isObject || typeof request.archive_sha256 !== "string" || !HEX64.test(request.archive_sha256)) {
    rows.push(notJudged(onRelease, "SHA256SUMS.tar", "the request has no valid archive_sha256 to compare"));
  } else {
    const tar = `${tagOf(version)}.tar`;
    const named = sums.split("\n").map((line) => /^([0-9a-f]{64}) [ *](.+)$/.exec(line)).filter((m) => m && m[2] === tar);
    rows.push([named.length === 1 && named[0][1] === request.archive_sha256, onRelease, "SHA256SUMS.tar",
      named.length === 1 ? named[0][1] : `${named.length} lines`, request.archive_sha256]);
  }
  refuseChecks(rows);
  return { resource: `fleet-node:${repository}/${version}/${request.archive_sha256}/${requestSha256}`, commit: request.commit };
}

// The door records run_id and run_attempt as the caller's own, unverified account, and the commit the request was built from
// (PLAN-owner-confirm-notify-20261205 2.4): the door's notice says which main commit the package came from.
export function doorInput(env, resource, commit) {
  const input = { action: ACTION, resources: [resource] };
  for (const [key, name, shape] of [["run_id", "GITHUB_RUN_ID", /^[1-9][0-9]{0,19}$/], ["run_attempt", "GITHUB_RUN_ATTEMPT", /^[1-9][0-9]{0,5}$/]]) {
    const value = (env[name] ?? "").trim();
    if (shape.test(value)) input[key] = value;
  }
  if (COMMIT.test(commit ?? "")) input.commit = commit;
  return input;
}

// One public asset, whole, within the size limit; a failed read is tried three times.
export async function download(url, fetchImpl = fetch, maxBytes = MAX_ASSET_BYTES, { digestOnly = false, timeout = 30_000 } = {}) {
  let last;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const response = await fetchImpl(url, { redirect: "follow", signal: AbortSignal.timeout(timeout) });
      if (response.status === 404) refuse("FLEET_ACCEPT_ASSET_NOT_ON_RELEASE", url);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const chunks = [];
      const digest = digestOnly ? crypto.createHash('sha256') : null;
      let length = 0;
      const body = response.body ?? [Buffer.from(await response.arrayBuffer())];
      for await (const chunk of body) {
        length += chunk.length;
        if (length > maxBytes) refuse("FLEET_ACCEPT_ASSET_SIZE", url);
        if (digest) digest.update(chunk);
        else chunks.push(Buffer.from(chunk));
      }
      if (length === 0) refuse("FLEET_ACCEPT_ASSET_SIZE", url);
      return digest ? digest.digest('hex') : Buffer.concat(chunks, length);
    } catch (error) {
      if (/^FLEET_ACCEPT_/.test(error?.message ?? "")) throw error;
      last = error;
    }
  }
  return refuse("FLEET_ACCEPT_ASSET_UNREADABLE", `${url}: ${last?.message ?? last}`);
}

const gitIsAncestor = (commit) => {
  try { execFileSync("git", ["merge-base", "--is-ancestor", commit, "HEAD"], { stdio: "ignore" }); return true; }
  catch { return false; }
};

export async function buildInput(env, { fetchImpl = fetch, isAncestor = gitIsAncestor, isPinned, readKit } = {}) {
  const run = runInputs(env);
  if (env.FLEET_OPERATION === 'project' && env.FLEET_DELIVERY_KEY?.includes('.')) return stagedInput(env, run, isAncestor);
  const requestBytes = await download(assetUrl(run.repository, run.version, requestAssetName(run.version)), fetchImpl);
  const sumsBytes = await download(assetUrl(run.repository, run.version, "SHA256SUMS"), fetchImpl);
  const { resource, commit } = checkRequest(run, requestBytes, sumsBytes);
  if (!isAncestor(commit)) refuse("FLEET_ACCEPT_COMMIT_NOT_ON_MAIN", commit);
  const input = doorInput(env, resource, commit);
  if (gated(run.version)) input.delivery = await deliveryInput(env, JSON.parse(requestBytes), run, sumsBytes, fetchImpl, isPinned, readKit);
  else if (env.FLEET_OPERATION || env.FLEET_DELIVERY_KEY || env.FLEET_ACCEPTANCE_SHA256) refuse('FLEET_DELIVERY_VERSION_REFUSED');
  return input;
}

const ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
// Package names (selfcheck.mjs): g + six digits, or g + Beijing time to the second; compared as BigInt, never as text.
const gated = version => (versionOrderOf(version) ?? 0n) >= 25n;
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

function stagedInput(env, run, isAncestor) {
  // 一次报全（任务 e4117208）：形状、sha、请求形状、版本/仓库/祖先/演练保留名逐项判完再抛；每项保留原码，无数据可比的记 NOT_JUDGED。
  const IN = 'FLEET_DELIVERY_INPUT_REFUSED', SUBJECT = 'FLEET_DELIVERY_SUBJECT_CHANGED', SHA = 'FLEET_ACCEPT_REQUEST_SHA256_MISMATCH';
  const key = env.FLEET_DELIVERY_KEY ?? '';
  const match = /^([A-Za-z0-9_-]{59})\.([A-Za-z0-9_-]+)$/.exec(key);
  const rows = [
    [gated(run.version), IN, 'version.gated', run.version, 'a gated version'],
    [match !== null, IN, 'key.format', match ? 'valid' : `<string of ${key.length}>`, '<59 chars>.<payload>'],
    [!env.FLEET_ACCEPTANCE_SHA256, IN, 'env.FLEET_ACCEPTANCE_SHA256', env.FLEET_ACCEPTANCE_SHA256 ? 'set' : 'unset', 'unset'],
  ];
  const transportKey = match?.[1], packed = match?.[2];
  rows.push(match ? [packed.length <= STAGED_PAYLOAD_MAX_LENGTH, IN, 'key.payload_length', packed.length, STAGED_PAYLOAD_MAX_LENGTH]
    : notJudged(IN, 'key.payload_length', 'the key has no payload to measure'));
  let encoded;
  if (match && packed.length <= STAGED_PAYLOAD_MAX_LENGTH) {
    try { ({ request: encoded } = JSON.parse(Buffer.from(packed, 'base64url'))); } catch { encoded = undefined; }
  }
  const encodedOk = typeof encoded === 'string' && /^[A-Za-z0-9_-]+$/.test(encoded);
  rows.push(match && packed.length <= STAGED_PAYLOAD_MAX_LENGTH ? [encodedOk, IN, 'payload.request', encodedOk ? 'valid' : 'unreadable', 'base64url request']
    : notJudged(IN, 'payload.request', 'the key payload is not readable'));
  const bytes = encodedOk ? Buffer.from(encoded, 'base64url') : null;
  rows.push(bytes ? [bytes.length <= STAGED_REQUEST_MAX_BYTES, IN, 'request.bytes', bytes.length, STAGED_REQUEST_MAX_BYTES]
    : notJudged(IN, 'request.bytes', 'the request is not readable from the key'));
  rows.push(bytes ? [hash(bytes) === run.requestSha256, SHA, 'request.sha256', hash(bytes), run.requestSha256]
    : notJudged(SHA, 'request.sha256', 'the request is not readable from the key'));
  let parsed, request;
  if (bytes && bytes.length <= STAGED_REQUEST_MAX_BYTES) {
    try { parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); } catch { parsed = undefined; }
    rows.push([parsed !== undefined, 'REQUEST_REFUSED', 'request.json', 'unreadable', 'UTF-8 JSON']);
    if (parsed !== undefined) {
      try { request = readRequest(parsed); }
      catch (e) {
        if (e?.code !== 'REQUEST_REFUSED' || !Array.isArray(e.detail?.checks)) throw e;
        rows.push(...e.detail.checks);
      }
    }
  } else rows.push(notJudged('REQUEST_REFUSED', 'request.shape', 'the request is not readable from the key'));
  // The run is at main's tip when it starts, which may be past the candidate (task 976a131c): the candidate must be that checkout
  // or one of its ancestors, as for a published request (buildInput).
  const subject = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  const hex40 = typeof subject?.commit === 'string' && /^[0-9a-f]{40}$/.test(subject.commit);
  if (!subject) {
    for (const f of ['version', 'repository', 'ancestor', 'drill_reserved']) rows.push(notJudged(SUBJECT, `request.${f}`, 'the request is not a readable JSON object'));
  } else {
    rows.push([subject.version === run.version, SUBJECT, 'request.version', safe(subject.version), run.version],
      [subject.repository === run.repository, SUBJECT, 'request.repository', safe(subject.repository), run.repository],
      hex40 ? [isAncestor(subject.commit), SUBJECT, 'request.ancestor', 'not an ancestor of the checkout', 'an ancestor of the checkout']
        : notJudged(SUBJECT, 'request.ancestor', 'the request has no valid commit to look up'),
      [!namesDrillReserved(subject), SUBJECT, 'request.drill_reserved', 'names a drill stand-in', 'no drill stand-in']);
  }
  refuseChecks(rows);
  validateAcceptance(acceptanceOf(request, DRILL_RESERVED));
  return { delivery: { operation: 'preflight', candidate: deliverySubject(request, run.requestSha256), transportKey } };
}

// 新 tag 注释写新合同；旧 tag 的旧合同只读兼容（旧 tag 不可变，方案 §4.2）。
const CLAIM_CONTRACTS = ['clued.independent-ci.fleet-node-version-claim/1', 'clued.independent-ci.fleet-package-generation/1'];
function pinnedVersion({ version, commit, archive_sha256 }) {
  try {
    const tag = tagOf(version);
    const raw = execFileSync('git', ['cat-file', 'tag', `refs/tags/${tag}`], { encoding: 'utf8', timeout: 10_000, maxBuffer: 64 * 1024 });
    const [header, ...messages] = raw.split('\n\n');
    const claim = JSON.parse(messages.join('\n\n'));
    return header.startsWith(`object ${commit}\ntype commit\ntag ${tag}\n`) &&
      CLAIM_CONTRACTS.includes(claim.contract) && claim.version === version &&
      claim.release_tag === tag && claim.commit === commit && claim.archive_sha256 === archive_sha256;
  } catch { return false; }
}

// 两类 tag 模式一次列出（任务 b886f783 PR-D）；exec 可注入，测试不必碰本仓库的 tag。
export function versionNames({ exec = execFileSync } = {}) {
  return exec('git', ['for-each-ref', '--format=%(refname:strip=2)', ...VERSION_TAG_GLOBS.map(g => `refs/tags/${g}`)], {
    encoding: 'utf8', timeout: 10_000, maxBuffer: Infinity,
  }).trim().split('\n').map(tag => tag.trim().slice('fleet-node-'.length));
}

// Tags supply immutable commits and the published acceptance status selects
// the sealed predecessor. The seal transaction rechecks the latest row.
async function readPreviousInterfacePackage(candidate, { fetchImpl = fetch, isPinned = pinnedVersion,
  listVersions = versionNames, readStatus = statusReader() } = {}) {
  const versions = listVersions().filter(version => gated(version) && (candidate.version === undefined || compareVersion(version, candidate.version) < 0))
    .sort(compareVersion).reverse();
  for (const version of versions) {
    let priorBytes;
    try { priorBytes = await download(assetUrl(candidate.repository, version, requestAssetName(version)), fetchImpl); }
    catch (error) {
      if (error.message.startsWith('FLEET_ACCEPT_ASSET_NOT_ON_RELEASE:')) continue;
      throw error;
    }
    const priorRequest = readRequest(JSON.parse(priorBytes));
    refuseEach('FLEET_DELIVERY_PREVIOUS_INTERFACE_SUBJECT_REFUSED', [
      [priorRequest.repository === candidate.repository, 'repository', priorRequest.repository, candidate.repository],
      [priorRequest.version === version, 'version', priorRequest.version, version],
      [isPinned(priorRequest), 'pinned', false, true],
    ]);
    const prior = deliverySubject(priorRequest, hash(priorBytes));
    const resource = acceptResourceOf(prior);
    const status = readAnswer(await readStatus(resource), { resource, requestSha256: prior.requestSha256 });
    if (status.kind !== 'accepted' || !status.sealedAcceptanceSha256) continue;
    const { repository, commit, archiveSha256, requestSha256 } = prior;
    return { repository, version, commit, archiveSha256, requestSha256, acceptanceSha256: status.sealedAcceptanceSha256 };
  }
  return refuse('FLEET_DELIVERY_PREVIOUS_INTERFACE_PREDECESSOR_MISSING');
}

// The preflight run of a fleet release replays at its own commit, before the
// version and request exist: the candidate is the repository and the commit.
// Task 976a131c PR-2: the release preflight's Windows replay job (previous-interfaces) replays the previous generation's node
// contract.
export const PREFLIGHT_REPLAY = previousContractCheck;
export async function replayPreviousInterfaces(env, deps = {}) {
  const { replay = PREFLIGHT_REPLAY, clock = Date.now } = deps;
  const repository = env.GITHUB_REPOSITORY ?? '', commit = env.GITHUB_SHA ?? '';
  refuseEach('FLEET_DELIVERY_PREVIOUS_INTERFACE_RUN_REFUSED', [
    [REPOSITORY.test(repository), 'GITHUB_REPOSITORY', repository, 'owner/name'],
    [COMMIT.test(commit), 'GITHUB_SHA', commit, '40 lowercase hex'],
    [RUN_ID.test(env.GITHUB_RUN_ID ?? ''), 'GITHUB_RUN_ID', env.GITHUB_RUN_ID, 'positive integer'],
    [env.GITHUB_RUN_ATTEMPT === '1', 'GITHUB_RUN_ATTEMPT', env.GITHUB_RUN_ATTEMPT, '1'],
  ]);
  const candidate = { repository, commit };
  const previous = await readPreviousInterfacePackage(candidate, deps);
  const result = await replay({ commit, previous });
  refuseEach('FLEET_DELIVERY_PREVIOUS_INTERFACE_RUN_REFUSED', [
    [result?.status === 'PASS', 'status', result?.status, 'PASS'],
    [result?.commit === commit, 'commit', result?.commit, commit],
    [result?.previousCommit === previous.commit, 'previousCommit', result?.previousCommit, previous.commit],
    [HEX64.test(result?.migrationsSha256 ?? ''), 'migrationsSha256', result?.migrationsSha256, '64 lowercase hex'],
  ]);
  return { contract: 'clued.fleet-previous-interface.v1', status: 'PASS', candidate, previous, migrationsSha256: result.migrationsSha256,
    checkedAt: clock(), workflowCommit: commit, runId: env.GITHUB_RUN_ID };
}

// The GitHub API reports a sha256 digest for each Release asset it has one
// for (read anonymously); an asset without one, or no answer, is downloaded.
async function releaseDigests(repository, tag, fetchImpl) {
  try {
    const response = await fetchImpl(`https://api.github.com/repos/${repository}/releases/tags/${encodeURIComponent(tag)}`,
      { headers: { accept: 'application/vnd.github+json' }, redirect: 'follow', signal: AbortSignal.timeout(30_000) });
    if (!response.ok) return new Map();
    const release = await response.json();
    return new Map((Array.isArray(release?.assets) ? release.assets : []).flatMap(asset => {
      const digest = /^sha256:([0-9a-f]{64})$/.exec(asset?.digest ?? '')?.[1];
      return typeof asset?.name === 'string' && digest ? [[asset.name, digest]] : [];
    }));
  } catch { return new Map(); }
}

async function verifyDeliverySource(archive, request, candidate) {
  verifyDeliveryTree(archive, request);
  const temp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'fleet-qualified-'));
  try {
    const artifactPath = path.join(temp, 'candidate.tar');
    await fs.promises.writeFile(artifactPath, archive, { flag: 'wx' });
    const found = await sourceHashOf({ artifactPath, artifactSha256: candidate.archiveSha256, acceptance: acceptanceOf(request, DRILL_RESERVED) });
    if (found.ciSourceManifestSha256 !== candidate.sourceSha256) refuse('FLEET_DELIVERY_SOURCE_CHANGED');
  } finally {
    await fs.promises.rm(temp, { recursive: true, force: true });
  }
}

async function deliveryInput(env, request, run, sumsBytes, fetchImpl, isPinned = pinnedVersion, readKit) {
  const operation = env.FLEET_OPERATION || 'open';
  const transportKey = env.FLEET_DELIVERY_KEY || null;
  const expected = env.FLEET_ACCEPTANCE_SHA256 || null;
  if (!['open', 'project', 'confirm'].includes(operation) ||
      (operation === 'open' ? transportKey !== null : !/^[A-Za-z0-9_-]{59}$/.test(transportKey ?? '')) ||
      (operation === 'confirm' ? !HEX64.test(expected ?? '') : expected !== null)) refuse('FLEET_DELIVERY_INPUT_REFUSED');
  readRequest(request);
  if (!isPinned(request)) refuse('FLEET_DELIVERY_VERSION_NOT_PINNED');
  const candidate = deliverySubject(request, run.requestSha256);
  if (operation === 'project') return { operation, candidate, transportKey };

  const tag = tagOf(run.version), tarName = tag + '.tar';
  const asset = name => assetUrl(run.repository, run.version, name);
  const digests = await releaseDigests(run.repository, tag, fetchImpl);
  const assetSha256 = name => {
    if (digests.has(name)) return digests.get(name);
    const large = name === tarName || name.startsWith('role-image-');
    return download(asset(name), fetchImpl, name === tarName ? 512 * 1024 * 1024 : large ? 2 * 1024 ** 3 : MAX_ASSET_BYTES,
      { digestOnly: true, timeout: large ? 90_000 : 30_000 });
  };
  // open recomputes the Source from the tar; confirm only holds the tar to
  // the digest open checked, which is the same bytes.
  const archive = operation === 'open' ? await download(asset(tarName), fetchImpl, 512 * 1024 * 1024) : null;
  const archiveSha256 = archive ? hash(archive) : await assetSha256(tarName);
  if (archiveSha256 !== candidate.archiveSha256 || (archive && digests.has(tarName) && digests.get(tarName) !== archiveSha256)) {
    refuse('FLEET_DELIVERY_RELEASE_ASSET_CHANGED', tarName);
  }
  const kit = await download(asset(tag + '.first-install-kit.json'), fetchImpl);
  if ((versionOrderOf(run.version) ?? 0n) >= 27n) {
    const manifest = await download(asset(deliveryAssetManifestName(run.version)), fetchImpl);
    await checkDeliveryAssets({ request, manifest, kit, assetSha256: name => {
      if (name === tarName) return archiveSha256;
      if (name === 'SHA256SUMS') return hash(sumsBytes);
      return assetSha256(name);
    } });
  }
  if (archive) await verifyDeliverySource(archive, request, candidate);
  checkDeliveryKit(kit, candidate, readKit);

  if (operation === 'open') return { operation, candidate };
  const bytes = await download(asset(tag + '.acceptance.json'), fetchImpl);
  const accepted = JSON.parse(bytes);
  // Whimwren 改名 B4（第三轮）：接受文件的 Decision 键先认新名 whimwrenDecision，没有再认旧名 cluedDecision。
  // 写接受文件和校验键集合的是 work/independent-ci-resident-v1 的 fleet-acceptance.mjs、install.mjs，
  // 那边改写新名之前，下面的逐字节比对和 validateAcceptance 只认旧名的文件。
  const grantId = accepted.whimwrenDecision ?? accepted.cluedDecision, receiptId = accepted.fleetRefs?.ownerReceiptRef;
  if (!ID.test(grantId ?? '') || !ID.test(receiptId ?? '') || grantId === receiptId || hash(bytes) !== expected ||
      !bytes.equals(acceptanceBytes(acceptanceOf(request, { decision: grantId, receipt: receiptId, acceptedAt: accepted.acceptedAt })))) {
    refuse('FLEET_DELIVERY_ACCEPTANCE_ASSET_REFUSED');
  }
  validateAcceptance(accepted, Date.now());
  return { operation, candidate, transportKey, grantId, receiptId,
    acceptanceSha256: expected, acceptedAt: accepted.acceptedAt };
}

export async function qualifyDelivery(input, database, clock = Date.now, { interfaceEvidence, fetchImpl = fetch, readCandidateFile,
  judge, note = () => {} } = {}) {
  const { delivery, ...door } = input;
  const { operation, candidate } = delivery;
  const read = () => database('project', candidate);
  if (operation === 'project') {
    // The two queries each return a complete, single-statement snapshot.
    const first = await read();
    return { first, last: await read() };
  }
  if (!['preflight', 'open', 'confirm'].includes(operation)) refuse('FLEET_DELIVERY_INPUT_REFUSED');
  let last;
  // 53326f79：快照原样交回，candidate 的绑定由 readRegistration 逐字段比对并一次报全；不再在这里吞成 null。
  const readFleetRegistry = async () => { last = await read(); return last; };
  const result = await fleetDeliveryPreflight({ candidate, readFleetRegistry, clock });
  if (operation === 'preflight') {
    // 暂存端只需判定结果和绑定证据摘要；登记坏行逐行带回（problems），回包本就加密。
    const { status, reason, problems, observedAt, registrySha256, residents } = result;
    if (reason) return { status, reason, ...(problems ? { problems } : {}) };
    if (!HEX64.test(last?.snapshotToken ?? '')) refuse('FLEET_DELIVERY_PREFLIGHT_REFUSED');
    return { status, observedAt, registrySha256, residents };
  }
  if (result.status !== 'PASS' || !HEX64.test(last?.snapshotToken ?? '')) {
    const reason = result.reason ?? result.status;
    // 53326f79：第一行仍是 FLEET_DELIVERY_PREFLIGHT_REFUSED: <reason>（CLI 注解只取第一行），其后每项不符一行进日志。
    if (result.problems?.length) {
      throw new Error([`FLEET_DELIVERY_PREFLIGHT_REFUSED: ${reason}`, ...result.problems.map(problemLine)].join('\n'));
    }
    refuse('FLEET_DELIVERY_PREFLIGHT_REFUSED', reason);
  }
  // 25282558 出包前逐环演算（PLAN-ringwalk §1、§5）：预检放行的收件节点按名册行 facts 用候选的同一份判定逐节点演算，多项一次报全。
  const ringwalk = await fleetRingwalk({ registry: last, recipients: result.nodes,
    judge: judge ?? pwshRingwalkJudge({ readCandidateFile: readCandidateFile ?? candidateFileReader(candidate.commit) }) });
  for (const { node, detail } of ringwalk.unjudged) note(`FLEET_RINGWALK_UNJUDGED ${node}: ${detail}（未演算，只能真跑）`);
  for (const { id, notEvaluated = [] } of ringwalk.verdicts) {
    const node = result.nodes.find(row => row.id === id)?.node ?? id;
    for (const item of notEvaluated) note(`FLEET_RINGWALK_NOT_EVALUATED ${node}: ${item}（facts 不带，节点真跑时判）`);
  }
  if (ringwalk.status === 'REFUSED') {
    throw new Error(['FLEET_DELIVERY_PREFLIGHT_REFUSED: FLEET_RINGWALK_REFUSED', ...ringwalk.problems.map(problemLine)].join('\n'));
  }
  const snapshotToken = last.snapshotToken;
  if (operation === 'open') return database('open', { ...door, delivery: { candidate, snapshotToken } });
  const { acceptanceSha256, grantId, receiptId, acceptedAt } = delivery;
  const confirm = { candidate, acceptanceSha256, grantId, receiptId, acceptedAt, snapshotToken, ...interfaceEvidence };
  if (last.previousSeal) {
    const { version, requestSha256 } = last.previousSeal;
    if (!gated(version) || compareVersion(version, candidate.version) >= 0 || !HEX64.test(requestSha256 ?? '')) {
      refuse('FLEET_DELIVERY_PREVIOUS_SEAL_INVALID');
    }
    const bytes = await download(assetUrl(candidate.repository, version, requestAssetName(version)), fetchImpl);
    if (hash(bytes) !== requestSha256) refuse('FLEET_DELIVERY_PREVIOUS_SEAL_DIGEST_CHANGED');
    confirm.previousRequest = bytes.toString('base64');
  }
  return database('confirm', confirm);
}

const DELIVERY_DB_FUNCTIONS = {
  project: 'fleet_delivery_registry_v1',
  open: 'fleet_accept_door_v1',
  confirm: 'fleet_delivery_seal_v1',
  record: 'fleet_previous_interface_record_v1',
};
const RECORD_FUNCTION = 'whimwren_private.fleet_previous_interface_record_v1(jsonb)';
const DB_IMAGE = 'postgres:17-alpine';
// The image is pulled once per run before the first database call: a hosted runner has no cached copy, and the pull used to happen
// inside a psql call that carried a hard 30-second timeout (task 53326f79). The step's timeout-minutes is the backstop, not this file.
const dbImageState = { pulled: false };
let projectReads = 0;

// Whimwren 改名 B4: the delivery database address under WHIMWREN_FLEET_DATABASE_URL first, the old CLUED_FLEET_DATABASE_URL as
// fallback (the gated production release still sets only the old one).
const deliveryDatabaseUrl = (env) => env.WHIMWREN_FLEET_DATABASE_URL || env.CLUED_FLEET_DATABASE_URL;

function psql(env, args, input = '', { exec = execFileSync } = {}) {
  // Linux runners have getuid; the guard only lets the call be exercised elsewhere (the CLI itself runs on Linux).
  const user = typeof process.getuid === 'function' ? `${process.getuid()}:${process.getgid()}` : '0:0';
  return exec('docker', ['run', '--rm', '-i', '--user', user,
    DB_IMAGE, 'psql', deliveryDatabaseUrl(env), '-v', 'ON_ERROR_STOP=1', '-X', '-qtA', ...args],
  { input, encoding: 'utf8', maxBuffer: 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'] });
}

export function callDeliveryDatabase(env, operation, input, { exec = execFileSync, log = console.log, dbImage = dbImageState } = {}) {
  const fn = DELIVERY_DB_FUNCTIONS[operation];
  if (!fn || !deliveryDatabaseUrl(env)) refuse('FLEET_DELIVERY_DATABASE_NOT_CONFIGURED');
  if (!dbImage.pulled) {
    try {
      exec('docker', ['pull', DB_IMAGE], { stdio: 'ignore' });
      dbImage.pulled = true;
    } catch (error) {
      // 53326f79 审查第 2 条：拒绝码单独作 message，detail 挂固定分类；readFailureDetail 与预检 catch 都认得它。
      // 旧写法把分类写进 message，预检 catch 收走时会丢失拒绝码、降级成 read_failed。
      throw Object.assign(new Error('FLEET_DELIVERY_DB_IMAGE_UNAVAILABLE'),
        { detail: `image_pull_failed ${readFailureDetail(error)}` });
    }
  }
  // 53326f79：每次库调用前打一行，步骤超时也能看出卡在哪次调用。
  log(operation === 'project' ? `登记读 ${++projectReads}/2 开始` : `库调用 ${operation} 开始`);
  try {
    // The release that brings the evidence table replays before it is migrated: that run has nothing to record into.
    if (operation === 'record' && psql(env, ['-c', `select to_regprocedure('${RECORD_FUNCTION}') is not null`], '', { exec }).trim() !== 't') {
      return { status: 'unavailable' };
    }
    const answer = psql(env, [
      '-c', 'create temp table door_input(line text)',
      '-c', String.raw`copy door_input(line) from stdin with (format csv, delimiter e'\x01', quote e'\x02')`,
      ...(operation === 'project' ? ['-c', 'begin read only'] : []),
      ...(operation === 'confirm' ? ['-c', `do $$ begin
        if to_regprocedure('${RECORD_FUNCTION}') is null then
          raise exception 'fleet_previous_interface_migration_required'; end if;
        end $$`] : []),
      '-c', `select whimwren_private.${fn}(line::jsonb)::text from door_input`,
      ...(operation === 'project' ? ['-c', 'commit'] : [])], JSON.stringify(input) + '\n', { exec });
    return JSON.parse(answer.trim());
  } catch (error) {
    const refusal = /^ERROR:\s+(fleet_previous_interface_[a-z_]+)\s*$/m.exec(String(error.stderr ?? ''));
    if (refusal) refuse(`FLEET_DELIVERY_${refusal[1].slice('fleet_'.length).toUpperCase()}`);
    // 53326f79：抛错前按固定分类（REFUSALS 的连接类、subject 非法、缺函数、镜像拉取失败）挂上 detail；不带连接串和主机名。
    if (typeof error.detail !== 'string') error.detail = readFailureDetail(error);
    throw error;
  }
}

// psql's own words for a failed call, most specific first.
const REFUSALS = [
  [/fleet_accept_version_already_accepted/, () => "这个版本已经以另一份请求或另一个包被接受过，接受门拒绝再开请求。换版本号重新发布。"],
  // 7ff8a2d7：psql 报缺函数时带它调用时用的那个 schema 名；只认函数名，新旧 schema 的报错都认得出。
  [/\bfunction (?:[a-z_][a-z0-9_]*\.)?fleet_accept_door_v1\(jsonb\) does not exist/, () =>
    "接受门 whimwren_private.fleet_accept_door_v1 不在这个数据库里。先触发一次 mode=migrate，migrations 填 20261125100000_fleet_accept_door_v1.sql，再重跑本次。"],
  [/release_door_identity_(missing|invalid)/, () => "发布身份没有登记或已失效（whimwren_private.release_identity_v1），接受门拒绝了这次调用。"],
  [/\baccount_not_available\b/, () => "发布身份登记的账号当前不可用，接受门拒绝了这次调用。"],
  [/permission denied for (function|schema)/, () => "WHIMWREN_MIGRATION_DATABASE_URL 的登录角色无权调用接受门。它必须是迁移用的数据库登录角色。"],
  [/psql: error|connection to server|password authentication failed|could not translate host name|Connection refused/i, () =>
    "连不上生产库（WHIMWREN_MIGRATION_DATABASE_URL），没有开出请求。核对这个 secret 后重跑。"],
  [/\bfleet_accept_[a-z_]+\b/, (match) => `接受门拒绝了这次调用：${match[0]}。`],
];

function parseAnswer(text) {
  const line = String(text ?? "").split("\n").map((value) => value.trim()).filter(Boolean).at(-1);
  if (!line) return null;
  try {
    const value = JSON.parse(line);
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

export function explain({ answerText, errorText, env, notice = null }) {
  const result = { action: ACTION, status: null, resources: [], request_sha256: null, request_id: null, confirm_url: null,
    expires_at: null, grant_id: null, owner_notice: null, owner_notified_at: null, ok: false, reason: null };
  const answer = parseAnswer(answerText);
  if (answer && Array.isArray(answer.resources)) result.resources = answer.resources.filter((r) => typeof r === "string");
  if (answer && typeof answer.request_sha256 === "string") result.request_sha256 = answer.request_sha256;
  if (answer && answer.status === "pending" && typeof answer.confirm_path === "string"
      && /^\/confirm\/[0-9a-f-]{36}$/.test(answer.confirm_path)) {
    result.status = "pending";
    result.ok = true;
    result.request_id = typeof answer.request_id === "string" ? answer.request_id : null;
    result.expires_at = typeof answer.expires_at === "string" ? answer.expires_at : null;
    result.confirm_url = ((env.WHIMWREN_CONFIRM_ORIGIN || env.CLUED_CONFIRM_ORIGIN) ?? DEFAULT_ORIGIN).replace(/\/$/, "") + answer.confirm_path;
    // 五件事与“是否已通知”来自通知的匿名读（public.clued_fleet_accept_notice_v1）；门自己的回答不带它们。读不到就是没有通知。
    result.owner_notice = noticeOf(answer.owner_notice) ?? noticeOf(notice?.owner_notice);
    result.owner_notified_at = [answer.owner_notified_at, notice?.owner_notified_at]
      .find((value) => typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d/.test(value)) ?? null;
    result.reason = `请求已开出，等 Owner 批准。请 Owner 打开 ${result.confirm_url} 核对版本与哈希后点一次“批准”。`;
    return result;
  }
  if (answer && answer.status === "accepted") {
    result.status = "accepted";
    result.ok = true;
    result.grant_id = typeof answer.grant_id === "string" ? answer.grant_id : null;
    result.reason = "这个包已经被接受，没有再开请求。";
    return result;
  }
  if (answer && answer.status === "rejected") {
    // The Owner's no is final; the door replays it and never opens another request for this package.
    result.status = "rejected";
    result.request_id = typeof answer.request_id === "string" ? answer.request_id : null;
    result.reason = "Owner 已拒绝这个包：此包不再询问，没有开出请求。要接受须出新版本。";
    return result;
  }
  const text = String(errorText ?? "");
  for (const [pattern, say] of REFUSALS) {
    const match = text.match(pattern);
    if (match) { result.reason = say(match); return result; }
  }
  result.reason = answer ? `接受门的回答无法识别：${JSON.stringify(answer).slice(0, 300)}` :
    `接受门没有回答${text.trim() ? `：${text.trim().split("\n").at(-1).slice(0, 300)}` : "。"}`;
  return result;
}

export function renderSummary(result) {
  const candidate = result.resources.length === 1
    ? new RegExp(`^fleet-node:[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+/((?:${VERSION_BODY}|${LEGACY_VERSION_BODY}))/([0-9a-f]{64})/([0-9a-f]{64})$`).exec(result.resources[0])
    : null;
  const named = candidate && candidate[3] === result.request_sha256 && (versionOrderOf(candidate[1]) ?? 0n) >= 23n ? candidate[1] : null;
  const lines = [named ? `## 确认通用节点包 ${versionTitleOf(named)}` : "## 接受通用节点包：fleet.accept", ""];
  if (named) lines.push(`- 安装包 SHA-256：\`${candidate[2]}\``, `- 接受请求 SHA-256：\`${candidate[3]}\``);
  lines.push(`- 资源：${result.resources.map((r) => `\`${r}\``).join("，") || "n/a"}`);
  lines.push("- 调用方：发布环境的数据库登录身份（whimwren_private.fleet_accept_door_v1）；本运行只开请求，不批准、不改生产。");
  if (result.status === "pending") {
    lines.push(`- 确认链接：${result.confirm_url}`, `- 请求 \`${result.request_id ?? "?"}\`，到期 ${result.expires_at ?? "?"}。`);
    if (result.owner_notice) {
      const notice = result.owner_notice;
      lines.push(`- 确认的是什么：${notice.what}`, `- 为什么只能 Owner 点：${notice.why}`, `- 点了会怎样：${notice.ifApproved}`,
        `- 不点会怎样：${notice.ifIgnored}`, `- 什么时候过期：${notice.expiresText ?? notice.expiresAt ?? "?"}`);
    }
    lines.push(result.owner_notified_at ? `- 通知：已通知（${result.owner_notified_at}）` : "- 通知：尚未通知");
  } else if (result.status === "accepted") {
    lines.push(`- 已接受（授权 \`${result.grant_id ?? "?"}\`），没有再开请求。`);
  } else if (result.reason) {
    lines.push(`- ${result.reason}`);
  }
  lines.push("");
  return lines.join("\n");
}

const readStream = async (stream) => {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString("utf8");
};

const NOTICE_READ_MS = 10_000;

// 门自己的回答不带通知（迁移 20261206100000 保持 fleet_accept_answer_v1 的回答不变），所以通知另做一次匿名读：
// public.clued_fleet_accept_notice_v1，与发布端同一条传输、同一种失败处理。读不到通知（函数不在、网络错、形状不对）只当没有通知：
// pending 判定、结果与退出码都不变（PLAN-owner-confirm-notify-20261205 2.4）。
async function pendingNotice(answer, deps) {
  if (!(answer && answer.status === "pending")) return null;
  const resource = Array.isArray(answer.resources) ? answer.resources[0] : null;
  if (typeof resource !== "string" || resource === "") return null;
  try {
    const read = deps.readNotice ?? noticeReader();
    const notice = await read(resource, { timeoutMs: NOTICE_READ_MS });
    return notice && typeof notice === "object" && !Array.isArray(notice) ? notice : null;
  } catch {
    return null;
  }
}

export async function main(argv = process.argv.slice(2), env = process.env,
  io = { stdin: null, write: (text) => process.stdout.write(text), error: (text) => process.stderr.write(text) }, deps = {}) {
  const [command] = argv;
  const option = (name) => { const at = argv.indexOf(name); return at >= 0 ? argv[at + 1] : undefined; };
  if (command === "input") {
    try {
      io.write(`${JSON.stringify(await buildInput(env, deps))}\n`);
      return 0;
    } catch (error) {
      io.error(`::error title=接受通用节点包::${error instanceof Error ? error.message : String(error)}（没有读取任何凭据，没有开出请求）\n`);
      return 1;
    }
  }
  if (command === 'previous-interfaces') {
    try {
      if (!env.GITHUB_OUTPUT) refuse('FLEET_DELIVERY_PREVIOUS_INTERFACE_RUN_REFUSED');
      const result = await replayPreviousInterfaces(env, deps);
      fs.appendFileSync(env.GITHUB_OUTPUT, `evidence=${JSON.stringify(result)}\n`);
      io.write(`Previous package interface replay: ${result.previous.commit} -> ${result.candidate.commit}\n`);
      return 0;
    } catch (error) {
      // 注解只取第一行（拒绝码）；其余行是回放带出的原因（失败用例名与断言原文），原样写进日志。
      const [first, ...detail] = error.message.split('\n');
      io.error(`::error title=上一包接口检查::${first}\n${detail.map(line => `${line}\n`).join('')}`);
      return 1;
    }
  }
  if (command === 'record-interfaces') {
    try {
      const evidence = verifyInterfaceEvidence(env);
      const database = deps.database ?? ((operation, fields) => callDeliveryDatabase(env, operation, fields));
      const answer = await database('record', evidence);
      const recorded = answer?.status === 'recorded';
      if (!(recorded && answer.candidateCommit === evidence.candidate.commit && answer.migrationsSha256 === evidence.migrationsSha256 &&
          answer.previousAcceptanceSha256 === evidence.previous.acceptanceSha256) && answer?.status !== 'unavailable') {
        refuse('FLEET_DELIVERY_PREVIOUS_INTERFACE_EVIDENCE_MISMATCH');
      }
      const { candidate: { commit }, runId, migrationsSha256 } = evidence;
      io.write(`${INTERFACES_LABEL} ${JSON.stringify({ commit, runId, migrationsSha256, recorded })}\n`);
      return 0;
    } catch (error) {
      const message = /^FLEET_DELIVERY_[A-Z_]+(?:: [A-Z_]+)?$/.test(error?.message ?? '') ? error.message : 'FLEET_DELIVERY_DATABASE_REFUSED';
      io.error(`::error title=上一包接口证据::${message}\n`);
      return 1;
    }
  }
  if (command === "delivery") {
    try {
      const input = JSON.parse(typeof io.stdin === 'string' ? io.stdin : await readStream(io.stdin ?? process.stdin));
      const database = deps.database ?? ((operation, fields) => callDeliveryDatabase(env, operation, fields));
      // The seal transaction finds the preflight run's replay by this commit, these migrations and the current predecessor.
      const interfaceEvidence = input.delivery.operation === 'confirm'
        ? { migrationsSha256: migrationTreeDigest(input.delivery.candidate.commit) }
        : undefined;
      const result = await qualifyDelivery(input, database, deps.clock, { interfaceEvidence, fetchImpl: deps.fetchImpl,
        readCandidateFile: deps.readCandidateFile, note: line => io.error(`::notice title=出包前逐环演算::${line}\n`) });
      if (input.delivery.operation === 'open') return main(['report'], env, { ...io, stdin: JSON.stringify(result) });
      io.write(deliveryWorkflowPacket({ operation: input.delivery.operation, candidate: input.delivery.candidate, result },
        input.delivery.transportKey, input.delivery.candidate.requestSha256) + '\n');
      return 0;
    } catch (error) {
      // 53326f79 审查第 1 条：第一行通过结构化拒绝正则才输出其余明细行；否则只输出 error.detail
      // （readFailureDetail 的固定分类），不把原始 message 或 stderr 写进日志——psql 错原文带连接串和主机名。
      const [first, ...detail] = String(error?.message ?? '').split('\n');
      const structured = /^FLEET_DELIVERY_[A-Z_]+(?:: [A-Z_]+)?$/.test(first);
      const annotation = structured ? first : 'FLEET_DELIVERY_DATABASE_REFUSED';
      const lines = structured ? detail : (typeof error?.detail === 'string' && error.detail !== '' ? [error.detail] : []);
      io.error(`::error title=节点交付预检::${annotation}\n${lines.map(line => `${line}\n`).join('')}`);
      return 1;
    }
  }
  if (command !== "report") {
    io.error("usage: whimwren-fleet-accept.mjs input\n       whimwren-fleet-accept.mjs report [--error-file <file>]\n");
    return 2;
  }
  const answerText = typeof io.stdin === "string" ? io.stdin : await readStream(io.stdin ?? process.stdin);
  const errorFile = option("--error-file");
  const errorText = errorFile && fs.existsSync(errorFile) ? fs.readFileSync(errorFile, "utf8") : "";
  const result = explain({ answerText, errorText, env, notice: await pendingNotice(parseAnswer(answerText), deps) });
  io.write(`${JSON.stringify(result, null, 2)}\n`);
  if (env.GITHUB_STEP_SUMMARY) fs.appendFileSync(env.GITHUB_STEP_SUMMARY, renderSummary(result));
  if (result.ok) {
    io.write(`${result.reason}\n`);
    return 0;
  }
  io.error(`::error title=接受通用节点包::${result.reason ?? "没有开出请求"}\n`);
  return 1;
}

if (import.meta.main) {
  main().then((code) => process.exit(code), (error) => {
    console.error(error);
    process.exit(1);
  });
}
