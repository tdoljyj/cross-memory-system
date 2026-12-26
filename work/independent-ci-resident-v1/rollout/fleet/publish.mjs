// Archive one universal node package on a GitHub Release (Decision b5d041d2 v2).
//
// The one way to publish is a push to main: the publish workflow (whimwren-fleet-publish.yml) runs
//   node rollout/fleet/publish.mjs publish --workflow --commit <main SHA> --dir <build out> --out <dir> [--image <file> ...] [--wait <minutes>]
//        [--transport-base <previous-generation tar>] [--repo <owner/name>]
// A publish or prepare without --workflow is USAGE (the message says main push is the only way); there is no local publish and no index file (task 51776de0 PR-D).
//   node rollout/fleet/publish.mjs seal --request <fleet-node-<v>.acceptance-request.json> [--drill-receipt <receipt.json>] [--wait <minutes>]
//        [--repo <owner/name>]
//
// The acceptance has two halves, each one command that may be run again (Fable 3bc571a6 ruling section 3, Task 758989fa): prepare before the
// Owner accepts (what the Owner reviews), seal after (it asks for the Owner's acceptance and makes what it makes). Nothing else puts a package, a kit or an acceptance on a
// Release: the steps (ensureRelease, attachFirstInstallKit, attachAcceptance) have no command of their own, so no hand-written acceptance file
// has a way up, and there is no separate release step to forget (FABLE-drill-release-step-20261121.md: the release command is gone, any form of
// it is USAGE; prepare makes the Release).
//
// prepare (before the Owner accepts). Everything it can check
// locally or read is checked first; only then (step 4) is anything written outside:
//   0. the build output (exactly one fleet-node-<v>.release.json, its tar with the sha256 it names, SHA256SUMS naming both) and the node entry of
//      a first install staged from it (rollout/fleet/bootstrap.ps1 and prereq-manifest.json, taken from the checked archive itself, never a
//      working-tree copy: the bytes the Owner accepts, as fleet-node-<v>.bootstrap.ps1 and fleet-node-<v>.prereq-manifest.json, and the
//      SHA256SUMS to publish: the build's two lines plus these two, in a new temporary directory; the build output is not changed). An archive
//      without them is refused before gh is called.
//      Accepted is what the Release holds: a Release with fleet-node-<v>.acceptance.json is refused (PREPARE_VERSION_ALREADY_ACCEPTED).
//      No Release yet is fine.
//   1. Reuse the exact staged kit when resuming. For a new candidate, verify the previous accepted Release against the Owner's
//      decision and receipt, then take its pinned kit and Source references. The kit is interpreted by readKit.
//   2. Bind those references and the exact published kit bytes to the new request and recompute its Source from the checked archive.
//   3. Prepare the kit's images. Reuse a previous Release image when its digest was bound by that Release's accepted request, or take --image.
//      Before them every pinned prerequisite is taken into the cache by its sha256: the cache, --prereq-directory, the shared Release
//      fleet-prereqs (asset sha256-<hex>), then its pinned URL (PLAN-4d3278dc §2.1); what none of the four gives is reported at once.
//   4. ensurePrereqStore: fleet-prereqs (made with --latest=false when GitHub has none) holds every pin under sha256-<hex>, what it lacks
//      uploaded from the cache and read back (other bytes there still after the upload: PREPARE_PREREQ_STORE_TAMPERED), before anything of
//      the version is made. Then ensureRelease: the Release of this build, as it is found.
//      - neither: the commit must be on GitHub (gh api repos/<repo>/commits/<commit>: GitHub's "no such commit" is PREPARE_COMMIT_NOT_ON_REMOTE,
//        any other failure PREPARE_COMMIT_LOOKUP_FAILED, to be run again; nothing written yet);
//        gh release create fleet-node-<v> <tar> <release.json> SHA256SUMS <bootstrap.ps1> <prereq-manifest.json> --repo <repo>
//        --target <commit> ..., gh release view checks the five assets by name and size, and only after that the Release is done.
//      - a Release missing assets (one that stopped half way): every asset there must be this build's byte for byte (the same size is not the same build): SHA256SUMS against the one
//        staged here, release.json and the node-entry files downloaded and compared, the tar downloaded to <stage>/<tar> and held to its
//        sha256 (step 5 reuses that file). Another build of this version is refused before anything goes up (ACCEPTANCE_ARCHIVE_NOT_THE_RELEASES
//        when its SHA256SUMS names another tar or its tar is another, else ACCEPTANCE_RELEASE_METADATA_NOT_THE_REQUESTS). What is missing
//        is uploaded (never --clobber), the five are read back by name and size.
//      Only the tag fleet-node-<v> is ever written.
//   5. --out (new or the one of an earlier run): the kit and the images in it; whatever of kit, images and fleet-node-<v>.first-install.SHA256SUMS
//      the Release lacks is uploaded (attachFirstInstallKit, resuming: what is there is kept only when it is the same bytes, another image or
//      sums file is replaced, another kit refused) and read back; the whole request is held to the Release (checkRequestOnRelease with the kit,
//      the check seal makes: SHA256SUMS and release.json naming the request's tar and commit, the Release's tar giving the request's Source),
//      so prepare never writes a request seal would refuse. Every read-back holds an asset to the sha256 GitHub reports for it, downloading it
//      only when GitHub reports none (468e0afd C2); each upload and read-back prints one timing line on stderr;
//   6. then fleet-node-<v>.acceptance-request.json (REQUEST_CONTRACT): tar,
//      commit, repository, Source, kit hash and those fleetRefs, and the request file's sha256 (the acceptance door's resource binds it).
//      No Decision, receipt or time: the Owner reviews it. It goes up as a Release asset first (never --clobber; the same bytes there are
//      kept, other bytes refused, never replaced: the release workflow's fleet-accept mode reads it from the Release, PLAN-accept-binding-
//      20261125 section 3), then into --out. Files are written whole or not at all.
// seal (never touches a node or takes a kit; PLAN-accept-auto-seal-20261125 2.2): the Owner's acceptance is one fleet.accept Grant the Owner
//   approves on the Whimwren confirm page, never a sentence in a chat and never a Decision written by hand (--decision-record is gone: USAGE).
//   First everything seal refuses on its own (the request and the acceptance it becomes, fleetRefs naming the drill's stand-in among it,
//   --drill-receipt, the commit on main, checkRequestOnRelease, the request asset on the Release), so the Owner is never asked
//   for what would be refused. Then the acceptance door (accept-door.mjs; PLAN-accept-binding-20261125: no token on this machine) is read
//   anonymously for this request (the resource fleet-node:<repo>/<v>/<tar sha256>/<request sha256>); none or expired there opens the
//   request with one run of the release workflow's fleet-accept mode, and from then on seal only reads: for its link up to OPEN_WAIT_MS
//   from that run (--wait does not lengthen it), with --wait <minutes> for the Owner's answer at 30 to 120 second steps; a read that fails
//   is read again at the next step while there is time (without --wait and before anything was opened it is refused). No link by then,
//   also with the door unreadable, is FLEET_ACCEPTANCE_NOT_OPENED, nothing written, exit code 1: seal again would only dispatch again, the
//   cause is in the workflow's run (PLAN-accept-align-open-20261125 2.2). pending is FLEET_ACCEPTANCE_WAITING_OWNER with the confirm link,
//   nothing written. rejected is the Owner's final answer (the door never opens a rejected request again; 1.2 there): whenever it is read,
//   FLEET_ACCEPTANCE_REJECTED, nothing dispatched or written, exit code 1; expired after this seal saw the request open is the same answer
//   with answer expired; accepted gives the three values an acceptance makes, from the door's
//   answer only, an answer that names this request (cluedDecision =
//   ownerDecisionRef = the Grant id, installationReceiptRef = ownerReceiptRef = the use receipt id, acceptedAt = its time to the second);
//   an accepted_at up to CLOCK_SKEW_MAX_MS after this machine's clock (the door's clock is the server's) is waited out once, one further ahead
//   refused; validateAcceptance; attachAcceptance; only then fleet-node-<v>.acceptance.json is written next to the request.
//   The door replays its one row of a version, so the acceptance is a pure function of request and row and the same seal again changes
//   nothing. The drill's stand-in values are refused.
//   --drill-receipt: a candidate drill's receipt (drill/drill-vm.ps1, DRILL_RECEIPT_CONTRACT): candidate true, its conclusion one of
//   DRILL_PASS_CONCLUSIONS, and tarSha256, ciSourceManifestSha256 and firstInstallKitSha256 those of this acceptance, else refused;
//   acceptance names it. Without it the drill cell says 首装未演练 (the first-install drill is not a gate of
//   an in-place upgrade: FABLE-drill-3bc571a6 ruling section 1).
// attachFirstInstallKit (prepare's step): the kit (contract whimwren.independent-ci.fleet-node-first-install-kit/1) and the role images it lists as
//   local (images.local[].{id, asset}: each asset role-image-<64hex>.tar.gz, a gzip of the template node's docker save; exactly those, no more,
//   no fewer), uploaded one by one without --clobber, then fleet-node-<v>.first-install.SHA256SUMS over them (the release's SHA256SUMS was
//   published with the release and is never replaced).
// attachAcceptance (seal's step): the acceptance file (contract whimwren.independent-ci.fleet-node-acceptance/1) is checked against the request
//   row of that version (archive_sha256 and commit), its whole contract as install.mjs prepare reads it (validateAcceptance: repository =
//   --repo, ciSourceManifestSha256, fleetRefs); its file name must be fleet-node-<v>.acceptance.json; the drill's stand-in values are refused.
//   The Release must hold what it accepts: SHA256SUMS naming archive_sha256 for the tar, and the kit (the kit asset, first-install.SHA256SUMS
//   naming that same hash, every local role image the kit lists). It is uploaded as an extra asset (gh release upload, never --clobber: the
//   tar stays as it is) and the row's accepted-at, Decision and drill cells are filled. The same acceptance again (a run that stopped after
//   the upload, or one that finished) completes what is missing and changes nothing else; another acceptance of an accepted version is refused
//   before anything is uploaded.
// Credentials come only from gh's own login: GH_TOKEN, GITHUB_TOKEN, GH_ENTERPRISE_TOKEN and GITHUB_ENTERPRISE_TOKEN are removed from
// gh's environment, and nothing here reads, writes or prints a token.
import { spawn, spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { setTimeout as sleepFor } from 'node:timers/promises';
import os from 'node:os';
import { acceptResourceOf, OPEN_RUN_ID, openRequest, openRunFailed, readAnswer, RELEASE_WORKFLOW, runFailureAnnotations, statusReader } from './accept-door.mjs';
import { checkCandidateBytes, fetchCandidatePrerequisites, prereqCacheRootFromEnv, PREREQ_CACHE_ROOT, takeByDigest } from './candidate-preflight.mjs';
import { checkDeliveryAssets, deliveryAssetManifestName, KIT_CONTRACT, KIT_CONTRACTS, localImagesOf, NODE_ENTRY, PREREQ_STORE_TAG, prereqStoreName, sumsText } from './delivery-assets.mjs';
import { deliveryBound, deliverySubject } from './delivery-preflight.mjs';
import { verifyDeliveryTree } from './delivery-reader.mjs';
import { deliveryWorkflowClient, openPacket, STAGED_PAYLOAD_MAX_LENGTH, STAGED_REQUEST_MAX_BYTES } from './delivery-workflow.mjs';
import { findRunByKey, isDispatchKey, refusedNow, runRetried } from './gh-retry.mjs';
import { RESIDENT } from './facts.mjs';
import { DEFAULT_ROOT, readArchive, readKit, resolveInstalledRoot, sourceHashOf, validateAcceptance } from './install.mjs';
import { renameSealedTemplate } from './sealed-template-rename.mjs';
import { admitFleetRelease as admitFleetReleaseOnGithub, checkLines, checksOf, fleetSubject } from './release-admission.mjs';
import { fleetReleaseWorkflow, reconcileFleetRelease } from './release-migration-workflow.mjs';
import { readTar } from './tar.mjs';
import { TRANSPORT, transportAssetNames } from './fetch.mjs';
import { stageTransport } from './transport-assets.mjs';
import { buildUniversal, RELEASE_CONTRACT, RELEASE_CONTRACTS, VERSION, tagOf } from './universal.mjs';
import { compareVersion, isTimestampVersion, LEGACY_VERSION_BODY, nextPackageVersion, VERSION_BODY, versionOrderOf, versionTitleOf } from '../../src/selfcheck.mjs';
import { ACCEPTANCE_CONTRACT, ACCEPTANCE_CONTRACTS, REQUEST_CONTRACT, REQUEST_FLEET_REFS, acceptanceCandidatesOf, acceptanceOf, acceptanceBytes } from '../../src/fleet-acceptance.mjs';
import { freshDeliveryTime } from '../../src/fleet-delivery-evidence.mjs';

export { ACCEPTANCE_CONTRACT, ACCEPTANCE_CONTRACTS, REQUEST_CONTRACT, REQUEST_FLEET_REFS, acceptanceOf };
export { checkDeliveryAssets, deliveryAssetManifestName, KIT_CONTRACT, KIT_CONTRACTS, NODE_ENTRY };
export const DEFAULT_REPO = 'tdoljyj/cross-memory-system';
// No index: the Release (with its acceptance.json) and the acceptance door are the record.
const ROLE_IMAGE = /^role-image-([0-9a-f]{64})\.tar\.gz$/;
const sha = b => createHash('sha256').update(b).digest('hex');
const fileSha = async file => {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
};
const readOrNull = async file => {
  try { return await fs.readFile(file); } catch (error) { if (error.code !== 'ENOENT') throw error; return null; }
};
const refusal = (code, detail) => Object.assign(new Error(detail === undefined ? code : `${code} ${JSON.stringify(detail)}`), { code, detail });
const fail = (code, detail) => { throw refusal(code, detail); };
const check = (ok, code, detail) => { if (!ok) fail(code, detail); };
// 预检多项一次报全（任务 e4117208）：逐项判定，全部判完再抛一次。每项保留原拒绝码；顶层码是第一项不符的码；detail.checks 逐项一行
// （行同 release-admission 的 checksOf）。前一项失败使后一项无数据可比时，该项记 NOT_JUDGED 并写原因，不静默跳过、也不算通过。
export const notJudged = (code, field, because) => ({ code, field, status: 'NOT_JUDGED', because });
export const checkLinesAll = checks => checks.map(c => c.status === 'NOT_JUDGED' ? `${c.code} ${c.field}: NOT_JUDGED, ${c.because}` : checkLines([c])[0]);
// rows: [ok, code, field, actual, expected] 或 notJudged(...)；任一项不符即抛，顶层码取第一项真不符的码。
export const checksAll = rows => rows.flatMap(r => Array.isArray(r) ? checksOf([r]) : [r]);
export const refuseAll = (rows, extra = {}) => {
  const checks = checksAll(rows);
  const first = checks.find(c => c.status !== 'NOT_JUDGED');
  if (first) fail(first.code, { ...extra, checks });
};
const TOKEN_ENV = ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN'];
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const HEX64 = /^[0-9a-f]{64}$/;
const HEX40 = /^[0-9a-f]{40}$/;
const BASELINE_TAG = 'fleet-node-2026.11.26-5444c2ac';
const BASELINE_COMMIT = '5444c2ac92c93fe271d8a6d29afab86029a4939e';
const BASELINE_VERSION = 22;
export const STAGED_PREFLIGHT_VERSION = 27;
import { VERSION_TAG_GLOBS } from './universal.mjs';
import { versionPrefixReader } from './accept-door.mjs';
// 两类 tag 前缀（任务 b886f783 PR-D）：清单一次列全两类；编号段仍只认 g（v 串都是时间戳串，进不了编号段）。
const TAG_PREFIXES = Object.freeze(VERSION_TAG_GLOBS.map(g => g.slice(0, -1)));
const CLAIM_CONTRACT = 'clued.independent-ci.fleet-node-version-claim/1';
// 旧 tag 注释合同：只读兼容，旧 tag 不可改写（方案 §4.2）。
const LEGACY_CLAIM_CONTRACTS = ['clued.independent-ci.fleet-package-generation/1'];
const checkout = fileURLToPath(new URL('../../../../', import.meta.url));

// The first commit with the node-side reader of timestamp names (PR-1 of task d8cca54f, merged as #1526). A timestamp name is given
// only once the newest numbered package carries it, so every node that can be told of a timestamp package can read its name.
export const PARSER_COMMIT = '79c6c16cbf2ca4cd5ed58066a41e3144457e42b0';

// The package names on GitHub, oldest first (by number: every old name is below every timestamp). The numbered part follows the
// baseline without a gap (as before); every name under the prefix must be a package name.
async function packageInventory(tags) {
  const names = await tags.list();
  check(Array.isArray(names) && names.includes(BASELINE_TAG) && new Set(names).size === names.length
    && names.every(n => typeof n === 'string'), 'PUBLISH_VERSION_INVENTORY_REFUSED');
  const versions = names.filter(n => TAG_PREFIXES.some(p => n.startsWith(p))).map(n => n.slice('fleet-node-'.length));
  check(versions.every(v => versionOrderOf(v) !== null), 'PUBLISH_VERSION_INVENTORY_REFUSED');
  versions.sort(compareVersion);
  // 同一数字主体不得在两种前缀下并存（任务 b886f783 PR-D）：一次报全冲突的 tag，不逐个抛。
  const byBody = new Map();
  for (const v of versions) {
    const body = versionOrderOf(v).toString();
    if (byBody.has(body)) byBody.get(body).push(v); else byBody.set(body, [v]);
  }
  const collisions = [...byBody.values()].filter(list => list.length > 1);
  check(collisions.length === 0, 'PUBLISH_VERSION_INVENTORY_REFUSED', { collisions });
  const counted = versions.filter(v => !isTimestampVersion(v));
  check(counted.every((v, i) => versionOrderOf(v) === BigInt(BASELINE_VERSION + i + 1)), 'PUBLISH_VERSION_INVENTORY_REFUSED');
  return { versions, counted, stamped: versions.length > counted.length, nextCounted: `g${String(BASELINE_VERSION + counted.length + 1).padStart(6, '0')}` };
}

// git merge-base --is-ancestor in this checkout: true, false, or refused when git cannot tell (a commit it does not have).
function gitIsAncestor(ancestor, commit) {
  const r = spawnSync('git', ['merge-base', '--is-ancestor', ancestor, commit], { cwd: checkout, windowsHide: true, timeout: 60_000 });
  if (r.status === 0 || r.status === 1) return r.status === 0;
  return fail('PUBLISH_VERSION_PARSER_UNREADABLE', { ancestor, commit, status: r.status });
}

// The next name: the next number while no timestamp exists and the newest numbered package lacks PARSER_COMMIT; otherwise
// max(now, newest + 1 second) in Beijing time (selfcheck.mjs nextPackageVersion). Never a number again once a timestamp exists.
export async function allocatePackageVersion(tags, { now = Date.now, isAncestor = gitIsAncestor, prefix = 'g' } = {}) {
  const { versions, counted, stamped, nextCounted } = await packageInventory(tags);
  if (!stamped) {
    if (counted.length === 0) return nextCounted;
    const newest = await tags.read(tagOf(counted.at(-1)));
    check(HEX40.test(newest?.commit ?? '') && newest.version === counted.at(-1), 'PUBLISH_VERSION_INVENTORY_REFUSED', counted.at(-1));
    if (!isAncestor(PARSER_COMMIT, newest.commit)) return nextCounted;
  }
  return nextPackageVersion(versions.at(-1), now(), prefix);
}

const claimOf = s => ({ contract: CLAIM_CONTRACT, version: s.version, release_tag: s.release_tag, commit: s.commit, archive_sha256: s.archive_sha256 });
// 读回的旧 tag 可能写着旧合同；合同名只核“是不是这两种之一”，其余字段逐字比。
const isClaimContract = contract => contract === CLAIM_CONTRACT || LEGACY_CLAIM_CONTRACTS.includes(contract);
const sameClaim = (a, b) => a && isClaimContract(a.contract) && Object.keys(a).length === Object.keys(b).length
  && Object.entries(b).every(([key, value]) => key === 'contract' || a[key] === value);

// Numbered names: as before (the next number, or the same claim again). Timestamp names (PLAN-fleet-generation-timestamp §2.2):
// a new name must be above every name, is created create-only and read back, and must still be the newest when the inventory is read
// again; otherwise another publisher's newer name came first and this one is a dead name (PUBLISH_VERSION_SUPERSEDED), never
// published. A name already there is resumed only when it is the same claim and either still the newest or already has its Release
// (`released`: a Release is made only after a reservation that passed), so a dead name stays dead when the same prepare runs again.
export async function reservePackageVersion(tags, source, verifyMain, { released = false } = {}) {
  const claim = claimOf(source);
  const order = versionOrderOf(claim.version);
  check(order > BASELINE_VERSION && claim.release_tag === tagOf(claim.version) && HEX40.test(claim.commit ?? '')
    && HEX64.test(claim.archive_sha256 ?? ''), 'PUBLISH_VERSION_CANDIDATE_REFUSED');
  const { versions, stamped, nextCounted } = await packageInventory(tags);
  if (!isTimestampVersion(claim.version)) {
    if (order < versionOrderOf(nextCounted)) {
      check(sameClaim(await tags.read(claim.release_tag), claim), 'PUBLISH_VERSION_CONFLICT', claim.release_tag);
      return { already: true };
    }
    check(claim.version === nextCounted && !stamped, 'PUBLISH_VERSION_CONFLICT', claim.release_tag);
    await verifyMain?.();
    check(await tags.create(claim), 'PUBLISH_VERSION_CONFLICT', claim.release_tag);
    check(sameClaim(await tags.read(claim.release_tag), claim), 'PUBLISH_VERSION_READBACK_REFUSED', claim.release_tag);
    return { already: false };
  }
  const newest = versions.at(-1);
  if (versions.includes(claim.version)) {
    check(sameClaim(await tags.read(claim.release_tag), claim), 'PUBLISH_VERSION_CONFLICT', claim.release_tag);
    check(released || newest === claim.version, 'PUBLISH_VERSION_SUPERSEDED', { version: claim.version, newest });
    return { already: true };
  }
  check(compareVersion(claim.version, newest) > 0, 'PUBLISH_VERSION_CONFLICT', { version: claim.version, newest });
  await verifyMain?.();
  check(await tags.create(claim), 'PUBLISH_VERSION_CONFLICT', claim.release_tag);
  check(sameClaim(await tags.read(claim.release_tag), claim), 'PUBLISH_VERSION_READBACK_REFUSED', claim.release_tag);
  const after = (await packageInventory(tags)).versions.at(-1);
  check(after === claim.version, 'PUBLISH_VERSION_SUPERSEDED', { version: claim.version, newest: after });
  return { already: false };
}

// The delta base of `version`: the newest name below it that has an acceptance (a dead name never has one); null when there is none.
export async function transportBaseOf(tags, version, isAccepted) {
  const { versions } = await packageInventory(tags);
  // 定不了序的版本没有"低于它"的上一版：不是基线，也不拿坏串去比（compareVersion 对不可比的串抛 VERSION_ORDER_REFUSED，绝不静默排序）。
  if (versionOrderOf(version) === null) return null;
  for (const candidate of versions.filter(v => compareVersion(v, version) < 0).reverse()) {
    if (await isAccepted(candidate)) return candidate;
  }
  return null;
}

export function githubVersionTags(ghCommand, repo, { gitRun = runRetried } = {}) {
  const gitRef = name => `refs/tags/${name}`;
  const api = `repos/${repo}/git`;
  // every read and every write of a generation tag goes through the one executor (§3.1); a 404 (no such ref) is an answer, not a failure
  const get = async (args, step) => {
    const r = await gh(ghCommand, ['api', ...args], 120_000, { step });
    if (r.status !== 0) return null;
    try { return JSON.parse(r.stdout); } catch { return null; }
  };
  const read = async name => {
    const ref = await get([`${api}/ref/tags/${name}`], 'version-ref');
    if (ref?.ref !== gitRef(name) || ref.object?.type !== 'tag' || !HEX40.test(ref.object.sha ?? '')) return null;
    const tag = await get([`${api}/tags/${ref.object.sha}`], 'version-tag');
    if (tag?.sha !== ref.object.sha || tag.tag !== name || tag.object?.type !== 'commit') return null;
    try {
      const claim = JSON.parse(tag.message);
      return tag.object.sha === claim.commit ? claim : null;
    } catch { return null; }
  };
  const list = async () => {
    // Git's ref advertisement is a single inventory, unaffected by Release pagination or draft visibility.
    const r = await gitRun({ command: ['git'], args: ['ls-remote', '--tags', `https://github.com/${repo}.git`, gitRef(BASELINE_TAG),
      ...VERSION_TAG_GLOBS.map(gitRef)],
      timeout: 120_000, step: 'inventory',
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, sleep: ghCommand?.retry?.sleep ?? null, random: ghCommand?.retry?.random ?? Math.random });
    check(r.status === 0 && !r.error, 'PUBLISH_VERSION_INVENTORY_REFUSED');
    const refs = new Map();
    for (const line of String(r.stdout ?? '').split(/\r?\n/).filter(Boolean)) {
      const m = /^([0-9a-f]{40})\trefs\/tags\/(fleet-node-[A-Za-z0-9._+-]+)(\^\{\})?$/.exec(line);
      const name = m && m[2] + (m[3] ?? '');
      check(m && !refs.has(name), 'PUBLISH_VERSION_INVENTORY_REFUSED');
      refs.set(name, m[1]);
    }
    check(refs.has(BASELINE_TAG) && (refs.get(`${BASELINE_TAG}^{}`) ?? refs.get(BASELINE_TAG)) === BASELINE_COMMIT,
      'PUBLISH_VERSION_INVENTORY_REFUSED', BASELINE_TAG);
    return [...refs.keys()].filter(n => !n.endsWith('^{}'));
  };
  return {
    list,
    read,
    async create(claim) {
      // POST git/tags 重发无副作用，直接重试（§3.2）
      const tag = await get(['-X', 'POST', `${api}/tags`, '-f', `tag=${claim.release_tag}`, '-f', `message=${JSON.stringify(claim)}`,
        '-f', `object=${claim.commit}`, '-f', 'type=commit'], 'version-tag-object');
      check(HEX40.test(tag?.sha ?? ''), 'PUBLISH_VERSION_TAG_OBJECT_FAILED', claim.release_tag);
      // 不 move、不 remove；结果不明先读回，再 create-only（§3.2）。同一 claim 算成功，不同就是 CONFLICT。
      const existing = await read(claim.release_tag);
      if (existing !== null) return sameClaim(existing, claim);
      const ref = await get(['-X', 'POST', `${api}/refs`, '-f', `ref=${gitRef(claim.release_tag)}`, '-f', `sha=${tag.sha}`], 'version-ref-create');
      if (ref?.ref === gitRef(claim.release_tag) && ref.object?.sha === tag.sha && ref.object?.type === 'tag') return true;
      // 已存在（422）：读回，同一 claim 也算这次创建成功
      return sameClaim(await read(claim.release_tag), claim);
    },
  };
}

export async function readBuild(dir) {
  const names = await fs.readdir(dir);
  const releases = names.filter(n => /^fleet-node-.+\.release\.json$/.test(n));
  check(releases.length === 1, 'PUBLISH_BUILD_DIR_REFUSED', { releases });
  const releaseBytes = await fs.readFile(path.join(dir, releases[0]));
  const release = JSON.parse(releaseBytes.toString('utf8'));
  const s = release?.source;
  check(RELEASE_CONTRACTS.includes(release?.contract) && VERSION.test(s?.version ?? '') && s.release_tag === tagOf(s.version) && /^[0-9a-f]{40}$/.test(s.commit ?? '')
    && releases[0] === `${tagOf(s.version)}.release.json` && release.archive?.name === `${tagOf(s.version)}.tar`, 'PUBLISH_RELEASE_REFUSED');
  const tarBytes = await fs.readFile(path.join(dir, release.archive.name));
  check(sha(tarBytes) === s.archive_sha256 && release.archive.sha256 === s.archive_sha256 && tarBytes.length === release.archive.bytes, 'PUBLISH_ARCHIVE_SHA_MISMATCH');
  if (versionOrderOf(s.version) !== null) {
    check(typeof s.built_at === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(s.built_at) && Number.isFinite(Date.parse(s.built_at)),
      'PUBLISH_BUILD_TIME_REFUSED');
    readArchive(tarBytes, s.archive_sha256, s);
  }
  const sums = (await fs.readFile(path.join(dir, 'SHA256SUMS'))).toString('utf8');
  const want = [[release.archive.name, s.archive_sha256], [releases[0], sha(releaseBytes)]].map(([n, h]) => `${h}  ${n}`).sort();
  check(sums.split('\n').filter(Boolean).sort().join('\n') === want.join('\n'), 'PUBLISH_SHA256SUMS_MISMATCH');
  return { release, releaseBytes, tarBytes, sums, assets: [release.archive.name, releases[0], 'SHA256SUMS'].map(n => ({ name: n, file: path.join(dir, n) })) };
}

// The node entry assets from the checked archive, and the SHA256SUMS that lists them with the build's two files, in a new directory.
export async function stageNodeEntry({ release, tarBytes, sums }, stage) {
  const tag = tagOf(release.source.version);
  const byPath = new Map(readTar(tarBytes).map(e => [e.path, e.data]));
  const out = [];
  const lines = sums.split('\n').filter(Boolean).map(l => { const i = l.indexOf('  '); return [l.slice(i + 2), l.slice(0, i)]; });
  for (const [suffix, at] of Object.entries(NODE_ENTRY)) {
    const data = byPath.get(at);
    check(data !== undefined, 'PUBLISH_ARCHIVE_LACKS_NODE_ENTRY', at);
    const name = `${tag}.${suffix}`;
    await fs.writeFile(path.join(stage, name), data, { flag: 'wx' });
    out.push({ name, file: path.join(stage, name) });
    lines.push([name, sha(data)]);
  }
  await fs.writeFile(path.join(stage, 'SHA256SUMS'), sumsText(lines), { flag: 'wx' });
  return { sums: { name: 'SHA256SUMS', file: path.join(stage, 'SHA256SUMS') }, entry: out };
}

// gh's own environment: a token variable is never passed on (credentials come only from gh's own login). The one exception is the workflow
// mode (publish.mjs --workflow, PLAN-51776de0): the job's own GITHUB_TOKEN, carried on the command as `token`, goes to gh as GH_TOKEN.
const ghEnv = token => { const env = { ...process.env }; for (const k of TOKEN_ENV) delete env[k]; if (token) env.GH_TOKEN = token; return env; };
// Every gh call goes through the one executor (gh-retry.mjs runRetried, PLAN-9a53e7c8 §3.1): a test's in-process command is called
// as it is, gh is spawned otherwise (stdout as a Buffer), and the classification, the waits (1 s x2, no single wait over 64 s,
// 600 s of accumulated waiting, full jitter) and the one stderr line per failed attempt are the executor's. A caller's deadline is
// releaseLimits.remaining() (seal, preflight); a test's fake waits are `retry` ({ sleep, random }).
function gh(ghCommand, args, timeout, options = {}) {
  const limits = ghCommand?.releaseLimits;
  const retry = ghCommand?.retry ?? {};
  return runRetried({
    args,
    timeout,
    ...(typeof ghCommand === 'function' ? { run: ghCommand } : { command: ghCommand, env: ghEnv(ghCommand?.token) }),
    sleep: retry.sleep ?? limits?.sleep ?? null,
    random: retry.random ?? Math.random,
    ...(limits ? { remaining: () => Math.floor(limits.remaining()) } : {}),
    ...options,
  });
}

// The Release of a tag, or null when GitHub has none (gh says "release not found"); any other failure stays a failure (a dropped
// connection is not a missing Release: runRetried asks again until its budget is spent).
async function viewReleaseOrNull(ghCommand, repo, tag) {
  const viewed = await gh(ghCommand, ['release', 'view', tag, '--repo', repo, '--json', 'url,tagName,assets'], undefined, { step: 'release-view' });
  if (viewed.status !== 0 && /release not found/i.test(viewed.stderr)) return null;
  check(viewed.status === 0, 'PUBLISH_GH_RELEASE_VIEW_FAILED', viewed.stderr);
  const v = JSON.parse(viewed.stdout);
  check(v.tagName === tag && typeof v.url === 'string' && /^https:\/\//.test(v.url), 'PUBLISH_RELEASE_NOT_AS_CREATED', { tagName: v.tagName });
  return { url: v.url, assets: Array.isArray(v.assets) ? v.assets : [] };
}
async function viewRelease(ghCommand, repo, tag) {
  const v = await viewReleaseOrNull(ghCommand, repo, tag);
  check(v !== null, 'PUBLISH_GH_RELEASE_VIEW_FAILED', 'release not found');
  return v;
}

// The sha256 GitHub reports for an asset it stores (gh 2.97.0 `release view --json assets`: "sha256:<hex>" of the stored bytes), or null when
// it reports none. GitHub computes it on the bytes it holds and it is read over the same TLS channel a download would be, so it is trusted as
// much as a download hashed here (468e0afd C2); without it the asset is downloaded and hashed as before.
const assetDigest = asset => /^sha256:([0-9a-f]{64})$/.exec(asset?.digest ?? '')?.[1] ?? null;
// One line per asset uploaded or read back, on stderr like the step lines (468e0afd C2: what step 5 is made of, asset by asset).
async function assetLap(fields, work) {
  const at = Date.now();
  const result = await work();
  const t = Date.now();
  console.error(JSON.stringify({ ...fields, ...(typeof result?.by === 'string' ? { by: result.by } : {}),
    startedAt: new Date(at).toISOString(), endedAt: new Date(t).toISOString(), seconds: (t - at) / 1000 }));
  return result;
}
// One asset's sha256 on the Release (`asset`: its entry in a view of it): GitHub's digest when it reports one, else downloaded into `stage` and
// hashed. { sha256, by: 'digest' | 'download' }.
function releaseAssetSha({ ghCommand, repo, tag, name, asset, stage }) {
  return assetLap({ releaseAsset: name, step: 'read-back' }, async () => {
    const digest = assetDigest(asset);
    if (digest !== null) return { sha256: digest, by: 'digest' };
    return { sha256: await fileSha(await downloadAsset(ghCommand, repo, tag, name, stage, assetDigest(asset))), by: 'download' };
  });
}

// One asset up, never --clobber. An upload can reach GitHub before the connection fails, so before it is sent again the exact
// asset is read back: GitHub's digest of the stored bytes when it reports one, else the asset is downloaded and hashed. An asset
// GitHub still holds half-written (state other than "uploaded") is not published bytes: it is deleted and the bytes sent again
// (PLAN-9a53e7c8 §3.2).
async function uploadReleaseAsset({ ghCommand, repo, tag, file, bytes = null, differentCode }) {
  const name = path.basename(file);
  const size = bytes ? bytes.length : (await fs.stat(file)).size;
  const expected = bytes ? sha(bytes) : await fileSha(file);
  const reconcile = async () => {
    const asset = (await viewRelease(ghCommand, repo, tag)).assets.find(x => x.name === name);
    if (!asset) return false;
    if (typeof asset.state === 'string' && asset.state !== 'uploaded') {
      const apiUrl = asset.apiUrl ?? `repos/${repo}/releases/assets/${asset.id}`;
      await gh(ghCommand, ['api', '-X', 'DELETE', apiUrl], undefined, { step: 'release-asset-delete' });
      return false;
    }
    check(asset.size === size, differentCode, { asset: name, release: asset.size, this: size });
    const stage = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-upload-check-'));
    try {
      const digest = assetDigest(asset);
      const there = digest ?? await fileSha(await downloadAsset(ghCommand, repo, tag, name, stage, expected,
        bytes => fail(differentCode, { asset: name, release: sha(bytes), this: expected })));
      check(there === expected, differentCode, { asset: name, release: there, this: expected });
      return true;
    } finally {
      await fs.rm(stage, { recursive: true, force: true });
    }
  };
  return assetLap({ releaseAsset: name, step: 'upload', bytes: size },
    () => gh(ghCommand, ['release', 'upload', tag, file, '--repo', repo], undefined, { step: 'release-upload', reconcile }));
}

// The candidate's commit on GitHub (the Release's --target), asked before anything is written: a commit never pushed is refused here.
// Only GitHub's own "no such commit" (HTTP 404, or 422 "No commit found for SHA") is a commit not on the remote; any other failure (a
// dropped connection, a 5xx, an answer that is not the API's) is a lookup that failed, to be run again, not a sign the commit was never pushed.
async function checkCommitOnRemote(ghCommand, repo, commit) {
  const r = await gh(ghCommand, ['api', `repos/${repo}/commits/${commit}`], undefined, { step: 'commit-lookup' });
  if (r.status !== 0 && /\(HTTP 404\)|No commit found for SHA/i.test(r.stderr ?? '')) fail('PREPARE_COMMIT_NOT_ON_REMOTE', { commit, exit: r.status, stderr: r.stderr });
  let got = null;
  try { got = r.status === 0 ? JSON.parse(r.stdout).sha : null; } catch { got = null; }
  check(got === commit, 'PREPARE_COMMIT_LOOKUP_FAILED', { commit, exit: r.status, stderr: r.stderr, note: 'GitHub did not say whether the commit is there: run the same prepare again' });
}

// prepare's step 4 before the version's Release (PLAN-4d3278dc §2.1): the shared Release fleet-prereqs holds every pinned prerequisite once,
// as sha256-<hex>, so a node and the next prepare take it by its digest whatever its pinned URL answers. `pins`: the manifest's items and
// debs; `fileOf`: a pin's file in this machine's cache (step 3 took each one in, held to its pin). A store GitHub has none of is made; an
// asset missing, half-written or not the pin is (re)uploaded from the cache, then every pin is read back. A stored asset of other bytes is
// a stale upload, replaced; other bytes still there after the upload are tampering, refused. Every problem is reported at once.
async function ensurePrereqStore({ ghCommand, repo, commit, pins, fileOf, stage, verifyMain }) {
  const tag = PREREQ_STORE_TAG;
  const dir = path.join(stage, 'prereq-store');
  const unique = [...new Map(pins.map(p => [p.sha256, p])).values()];
  // what the store holds of one pin: the asset (or null) and whether it is the pin (GitHub's digest, else downloaded and hashed)
  const held = async (view, p) => {
    const name = prereqStoreName(p.sha256);
    const asset = view?.assets.find(x => x.name === name) ?? null;
    if (!asset || (typeof asset.state === 'string' && asset.state !== 'uploaded') || asset.size !== p.bytes) return { name, asset, ok: false };
    const there = assetDigest(asset) ?? await fileSha(await downloadAsset(ghCommand, repo, tag, name, dir));
    return { name, asset, ok: there === p.sha256, there };
  };
  let view = await viewReleaseOrNull(ghCommand, repo, tag);
  const lacking = [];
  for (const p of unique) { const h = await held(view, p); if (!h.ok) lacking.push({ p, ...h }); }
  if (view !== null && lacking.length === 0) return;
  await verifyMain?.();
  if (view === null) {
    const notes = 'Every pinned prerequisite of the universal node packages, once, by its sha256 (asset sha256-<hex>).';
    const created = await gh(ghCommand, ['release', 'create', tag, '--repo', repo, '--target', commit, '--latest=false', '--title', tag, '--notes', notes],
      undefined, { step: 'release-create', reconcile: async () => (await viewReleaseOrNull(ghCommand, repo, tag)) !== null });
    view = await viewReleaseOrNull(ghCommand, repo, tag);
    check(view !== null, 'PUBLISH_GH_RELEASE_CREATE_FAILED', { release: tag, stderr: created.stderr });
  }
  await fs.mkdir(dir, { recursive: true });
  const failures = [];
  for (const { p, name } of lacking) {
    try {
      const old = view.assets.find(x => x.name === name);
      if (old) {
        const gone = await gh(ghCommand, ['api', '-X', 'DELETE', old.apiUrl ?? `repos/${repo}/releases/assets/${old.id}`], undefined, { step: 'release-asset-delete' });
        check(gone.status === 0, 'PUBLISH_GH_RELEASE_ASSET_DELETE_FAILED', { asset: name, stderr: gone.stderr });
      }
      const file = path.join(dir, name);
      await fs.rm(file, { force: true });
      await fs.link(fileOf(p), file).catch(() => fs.copyFile(fileOf(p), file));
      const up = await uploadReleaseAsset({ ghCommand, repo, tag, file, differentCode: 'PREPARE_PREREQ_STORE_TAMPERED' });
      check(up.status === 0, 'PUBLISH_GH_RELEASE_UPLOAD_FAILED', { asset: name, stderr: up.stderr });
    } catch (error) {
      failures.push({ code: error?.code ?? 'PUBLISH_GH_RELEASE_UPLOAD_FAILED', asset: name, fileName: p.fileName, detail: error?.detail ?? error?.message ?? String(error) });
    }
  }
  view = await viewReleaseOrNull(ghCommand, repo, tag);
  for (const { p, name } of lacking) {
    if (failures.some(f => f.asset === name)) continue;
    const h = await held(view, p);
    if (!h.ok) failures.push({ code: h.asset ? 'PREPARE_PREREQ_STORE_TAMPERED' : 'PUBLISH_RELEASE_ASSET_MISSING', asset: name, fileName: p.fileName,
      pinned: { sha256: p.sha256, bytes: p.bytes }, stored: h.asset && { state: h.asset.state ?? null, size: h.asset.size, sha256: h.there ?? null } });
  }
  check(failures.length === 0, failures[0]?.code, { release: tag, failures });
}

// prepare's step 4 (see the head of this file): the Release of this build, made or completed, never guessed. `assets`: the
// five, in the order they are published (tar, release.json, the staged SHA256SUMS, the two node-entry files).
async function ensureRelease({ ghCommand, repo, s, assets, stage, verifyMain }) {
  const tag = s.release_tag, tarName = `${tag}.tar`, relName = `${tag}.release.json`;
  const v = await viewReleaseOrNull(ghCommand, repo, tag);
  if (v === null) {
    await checkCommitOnRemote(ghCommand, repo, s.commit);
    return publishAssets({ ghCommand, repo, s, assets, verifyMain });
  }
  // a Release of this version is there: this build's (complete or not), or another build's, refused before anything goes up. Every asset it
  // holds is held to this build byte for byte (the same size is not the same build: a tar is 512-byte aligned); the tar is downloaded to
  // <stage>/<tar>, where step 5's checkRequestOnRelease finds it already held and does not download it again.
  const sizes = new Map(v.assets.map(x => [x.name, x.size]));
  const byName = new Map(v.assets.map(x => [x.name, x]));
  const local = new Map();
  for (const a of assets) local.set(a.name, await fs.readFile(a.file));
  const expectedOf = name => name === 'SHA256SUMS' ? sha(local.get('SHA256SUMS')) : name === tarName ? s.archive_sha256 : sha(local.get(name));
  const dl = path.join(stage, 'ensure');
  if (sizes.has('SHA256SUMS')) {
    // GitHub's digest of what it stores decides without a download; only a different one is read down to say what it names
    const digest = assetDigest(byName.get('SHA256SUMS'));
    if (digest !== null && digest === expectedOf('SHA256SUMS')) {
      // the same bytes: nothing to read back
    } else {
      const there = await fs.readFile(await downloadAsset(ghCommand, repo, tag, 'SHA256SUMS', dl, expectedOf('SHA256SUMS'), bytes => {
        const named = sumsOf(bytes.toString('utf8')).get(tarName) ?? null;
        check(named === s.archive_sha256, 'ACCEPTANCE_ARCHIVE_NOT_THE_RELEASES', { build: s.archive_sha256, release: named });
        fail('ACCEPTANCE_RELEASE_METADATA_NOT_THE_REQUESTS', { note: 'the Release\'s SHA256SUMS is not this build\'s', release: sha(bytes), build: sha(local.get('SHA256SUMS')) });
      }));
      if (!there.equals(local.get('SHA256SUMS'))) {
        const named = sumsOf(there.toString('utf8')).get(tarName) ?? null;
        check(named === s.archive_sha256, 'ACCEPTANCE_ARCHIVE_NOT_THE_RELEASES', { build: s.archive_sha256, release: named });
        fail('ACCEPTANCE_RELEASE_METADATA_NOT_THE_REQUESTS', { note: 'the Release\'s SHA256SUMS is not this build\'s', release: sha(there), build: sha(local.get('SHA256SUMS')) });
      }
    }
  }
  for (const [name, bytes] of local) {
    if (sizes.has(name) && sizes.get(name) !== bytes.length) {
      fail(name === tarName ? 'ACCEPTANCE_ARCHIVE_NOT_THE_RELEASES' : 'ACCEPTANCE_RELEASE_METADATA_NOT_THE_REQUESTS', { asset: name, release: sizes.get(name), build: bytes.length });
    }
  }
  // release.json and the node-entry files first (small), the tar last; each held to this build by GitHub's digest when it reports
  // one (PLAN-9a53e7c8 §3.3: a resume after a stop downloads neither the tar.gz nor the tar), else downloaded and compared
  for (const a of [...assets.filter(x => x.name !== tarName), ...assets.filter(x => x.name === tarName)]) {
    if (!sizes.has(a.name) || a.name === 'SHA256SUMS') continue;
    const want = expectedOf(a.name);
    const digest = assetDigest(byName.get(a.name));
    if (digest !== null) {
      check(digest === want, a.name === tarName ? 'ACCEPTANCE_ARCHIVE_NOT_THE_RELEASES' : 'ACCEPTANCE_RELEASE_METADATA_NOT_THE_REQUESTS',
        { asset: a.name, release: digest, build: want });
      continue;
    }
    if (a.name === tarName) {
      const tarFile = path.join(stage, tarName);
      await fs.rm(tarFile, { force: true });
      await fs.rename(await downloadAsset(ghCommand, repo, tag, tarName, dl, s.archive_sha256,
        bytes => fail('ACCEPTANCE_ARCHIVE_NOT_THE_RELEASES', { asset: tarName, release: sha(bytes), build: s.archive_sha256 })), tarFile);
      const got = sha(await fs.readFile(tarFile));
      if (got !== s.archive_sha256) {
        await fs.rm(tarFile, { force: true });
        fail('ACCEPTANCE_ARCHIVE_NOT_THE_RELEASES', { asset: tarName, release: got, build: s.archive_sha256 });
      }
    } else {
      const there = await fs.readFile(await downloadAsset(ghCommand, repo, tag, a.name, dl, want,
        bytes => fail('ACCEPTANCE_RELEASE_METADATA_NOT_THE_REQUESTS', { asset: a.name, release: sha(bytes), build: sha(local.get(a.name)) })));
      check(there.equals(local.get(a.name)), 'ACCEPTANCE_RELEASE_METADATA_NOT_THE_REQUESTS', { asset: a.name, release: sha(there), build: sha(local.get(a.name)) });
    }
  }
  const missing = assets.filter(a => !sizes.has(a.name));
  await verifyMain?.();
  for (const a of missing) {
    const up = await uploadReleaseAsset({ ghCommand, repo, tag, file: a.file, bytes: local.get(a.name),
      differentCode: a.name === tarName ? 'ACCEPTANCE_ARCHIVE_NOT_THE_RELEASES' : 'ACCEPTANCE_RELEASE_METADATA_NOT_THE_REQUESTS' });
    check(up.status === 0, 'PUBLISH_GH_RELEASE_UPLOAD_FAILED', { asset: a.name, stderr: up.stderr });
  }
  const back = missing.length ? await viewRelease(ghCommand, repo, tag) : v;
  for (const a of assets) check(back.assets.some(x => x.name === a.name && x.size === local.get(a.name).length), 'PUBLISH_RELEASE_ASSET_MISSING', a.name);
  return { status: 'FLEET_RELEASE_PUBLISHED', tag, url: back.url, archiveSha256: s.archive_sha256, commit: s.commit, uploaded: missing.map(a => a.name) };
}

async function publishAssets({ ghCommand, repo, s, assets, verifyMain }) {
  for (const a of assets) await fs.access(a.file);
  const notes = [`Universal node package ${s.version} (commit ${s.commit}).`, `archive_sha256 ${s.archive_sha256}`,
    `resident_manifest_sha256 ${s.resident_manifest_sha256}`,
    `source_manifest_sha256 ${s.source_manifest_sha256}`, `upgrader_manifest_sha256 ${s.upgrader_manifest_sha256}`,
    `bundle_sha256 ${s.bundle_sha256}`, `universal_files_sha256 ${s.universal_files_sha256}`].join('\n');
  const order = versionOrderOf(s.version);
  const label = order === null ? s.release_tag : `通用节点包 ${versionTitleOf(s.version)} · ${s.built_at.slice(0, 10)}-${s.commit.slice(0, 8)}`;
  const target = order === null ? ['--target', s.commit] : ['--verify-tag'];
  await verifyMain?.();
  // 先建不带资产的 Release（PLAN-9a53e7c8 §3.2）：结果不明先读回，有 Release 就接着用它，绝不建第二次；资产随后逐个上传，从不 --clobber
  const created = await gh(ghCommand, ['release', 'create', s.release_tag, '--repo', repo, ...target, '--title', label, '--notes', notes],
    undefined, { step: 'release-create', reconcile: async () => (await viewReleaseOrNull(ghCommand, repo, s.release_tag)) !== null });
  const createdBack = await viewReleaseOrNull(ghCommand, repo, s.release_tag);
  check(createdBack !== null, 'PUBLISH_GH_RELEASE_CREATE_FAILED', created.stderr);
  for (const a of assets) {
    const size = (await fs.stat(a.file)).size;
    if (createdBack.assets.some(x => x.name === a.name && x.size === size)) continue;
    const up = await uploadReleaseAsset({ ghCommand, repo, tag: s.release_tag, file: a.file,
      differentCode: a.name === `${s.release_tag}.tar` ? 'ACCEPTANCE_ARCHIVE_NOT_THE_RELEASES' : 'ACCEPTANCE_RELEASE_METADATA_NOT_THE_REQUESTS' });
    check(up.status === 0, 'PUBLISH_GH_RELEASE_UPLOAD_FAILED', { asset: a.name, stderr: up.stderr });
  }
  const v = await viewRelease(ghCommand, repo, s.release_tag);
  for (const a of assets) {
    const size = (await fs.stat(a.file)).size;
    check(v.assets.some(x => x.name === a.name && x.size === size), 'PUBLISH_RELEASE_ASSET_MISSING', a.name);
  }
  return { status: 'FLEET_RELEASE_PUBLISHED', tag: s.release_tag, url: v.url, archiveSha256: s.archive_sha256, commit: s.commit };
}

// The drill's stand-in acceptance (Fable 3bc571a6 ruling section 2.3): a candidate drill installs a package before the Owner has accepted it,
// from an acceptance file whose Decision and receipt are these two ids. They are defined here only (the drill imports them, so does prepare
// for the Source, which they do not change); every acceptance on its way to a Release is refused when it names either (attachAcceptance), so
// such a file never reaches a Release and no real node (which reads the Release, or the operator's own --from) can read one. acceptedAt is a
// stand-in time, not reserved. Shapes a node accepts: UUIDs, not 00000000- (validateAcceptance) nor dddddddd-/eeeeeeee- (generate.py).
export const DRILL_RESERVED = Object.freeze({ decision: 'ca7d1da7-d2e1-4c1d-8000-000000000001', receipt: 'ca7d1da7-d2e1-4c1d-8000-000000000002', acceptedAt: '2026-01-01T00:00:00Z' });
export const DRILL_RECEIPT_CONTRACT = 'whimwren.independent-ci.drill-receipt/1';
export const NOT_DRILLED = '首装未演练';
// a candidate drill's conclusions seal takes (FABLE-renew-key-algorithm-ruling-20261119.md section 4.3): defined here only; drill/drill-vm.ps1's
// conclusion function is held to the same two by PR-甲's test. A8 has no skip (FABLE-drill-r13-a8-m5-20261125.md section 1.2), so the
// value a skipped one ended in is gone and refused like PASS_A_PENDING_PRODUCTION_READBACK and every other value.
export const DRILL_PASS_CONCLUSIONS = Object.freeze(['PASS_A_FULL', 'PASS_A_PER_NODE_STEPS_REMAIN']);
// the request's fleetRefs: what a node carries into every acceptance; the other three (ownerDecisionRef, installationReceiptRef, ownerReceiptRef) are seal's
const REQUEST_KEYS = ['contract', 'version', 'archive_sha256', 'commit', 'repository', 'ciSourceManifestSha256', 'firstInstallKitSha256', 'fleetRefs'];
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const exactKeys = (o, keys) => o !== null && typeof o === 'object' && !Array.isArray(o) && Object.keys(o).length === keys.length && keys.every(k => Object.hasOwn(o, k));

export function readRequest(r) {
  const staged = versionOrderOf(r?.version) >= STAGED_PREFLIGHT_VERSION;
  const keys = staged ? [...REQUEST_KEYS, 'deliveryAssetsSha256'] : REQUEST_KEYS;
  const C = 'REQUEST_REFUSED';
  const isObject = r !== null && typeof r === 'object' && !Array.isArray(r);
  const typeOf = o => `<${Array.isArray(o) ? 'array' : o === null ? 'null' : typeof o}>`;
  const keyDiff = (o, want) => o !== null && typeof o === 'object' && !Array.isArray(o)
    ? `${Object.keys(o).filter(k => !want.includes(k)).length} extra, ${want.filter(k => !Object.hasOwn(o, k)).length} missing` : typeOf(o);
  const shownValue = v => typeof v === 'string' ? `<string of ${v.length}>` : v;
  const rows = [
    [exactKeys(r, keys), C, 'shape.keys', keyDiff(r, keys), '0 extra, 0 missing'],
    [isObject && r.contract === REQUEST_CONTRACT, C, 'shape.contract', isObject ? shownValue(r.contract) : typeOf(r), REQUEST_CONTRACT],
  ];
  const hashFields = [['version', VERSION], ['archive_sha256', HEX64], ['commit', /^[0-9a-f]{40}$/], ['repository', REPO],
    ['ciSourceManifestSha256', HEX64], ['firstInstallKitSha256', HEX64], ...(staged ? [['deliveryAssetsSha256', HEX64]] : [])];
  for (const [field, re] of hashFields) {
    rows.push(isObject ? [re.test(r[field] ?? ''), C, `hashes.${field}`, shownValue(r[field]), 'valid value']
      : notJudged(C, `hashes.${field}`, 'the request is not an object'));
  }
  const refs = isObject ? r.fleetRefs : undefined;
  rows.push(isObject ? [exactKeys(refs, [...REQUEST_FLEET_REFS]), C, 'fleetRefs.keys', keyDiff(refs, [...REQUEST_FLEET_REFS]), '0 extra, 0 missing']
    : notJudged(C, 'fleetRefs.keys', 'the request is not an object'));
  const refsObject = refs !== null && typeof refs === 'object' && !Array.isArray(refs);
  for (const k of REQUEST_FLEET_REFS) {
    if (k === 'formalRoles') continue;
    rows.push(refsObject ? [UUID.test(refs[k] ?? ''), C, `fleetRefs.${k}`, shownValue(refs[k]), 'a UUID']
      : notJudged(C, `fleetRefs.${k}`, 'fleetRefs is not an object'));
  }
  refuseAll(rows);
  return r;
}

export function checkDeliveryKit(bytes, candidate, parseKit = readKit) {
  check(sha(bytes) === candidate.kitSha256, 'FLEET_DELIVERY_KIT_REFUSED');
  const { record: { repository, scope } } = parseKit(bytes);
  check(repository === candidate.repository && (scope === 'global' ||
    (typeof scope === 'string' && scope.startsWith('project:') && UUID.test(scope.slice(8)))), 'FLEET_DELIVERY_KIT_REFUSED');
}

// Whether an acceptance names the drill's stand-in Decision or receipt (an 8-hex cluedDecision by its prefix).
export const namesDrillReserved = a => {
  const f = a?.fleetRefs && typeof a.fleetRefs === 'object' ? a.fleetRefs : {};
  return [a?.cluedDecision, ...Object.values(f)].some(v => typeof v === 'string'
    && (v === DRILL_RESERVED.decision || v === DRILL_RESERVED.receipt || (/^[0-9a-f]{8}$/.test(v) && DRILL_RESERVED.decision.startsWith(v))));
};

export async function readAcceptance(file, version) {
  check(path.basename(file) === `${tagOf(version)}.acceptance.json`, 'ACCEPTANCE_FILE_NAME_REFUSED', path.basename(file));
  let a;
  try { a = JSON.parse((await fs.readFile(file)).toString('utf8')); } catch { fail('ACCEPTANCE_NOT_JSON'); }
  check(ACCEPTANCE_CONTRACTS.includes(a?.contract), 'ACCEPTANCE_CONTRACT_REFUSED');
  check(a.version === version, 'ACCEPTANCE_VERSION_MISMATCH', a.version);
  check(/^[0-9a-f]{64}$/.test(a.archive_sha256 ?? '') && /^[0-9a-f]{40}$/.test(a.commit ?? ''), 'ACCEPTANCE_SHAPE_REFUSED');
  check(/^([0-9a-f]{8}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.test(a.cluedDecision ?? ''), 'ACCEPTANCE_DECISION_REFUSED');
  check(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/.test(a.acceptedAt ?? '') && !Number.isNaN(Date.parse(a.acceptedAt)), 'ACCEPTANCE_TIME_REFUSED');
  check(a.fleetRefs && typeof a.fleetRefs === 'object' && !Array.isArray(a.fleetRefs), 'ACCEPTANCE_FLEETREFS_REFUSED');
  check(HEX64.test(a.firstInstallKitSha256 ?? ''), 'ACCEPTANCE_HAS_NO_FIRST_INSTALL_KIT');
  // a candidate drill's stand-in acceptance never reaches a Release (DRILL_RESERVED)
  check(!namesDrillReserved(a), 'ACCEPTANCE_IS_THE_DRILLS_STAND_IN', { decision: a.cluedDecision });
  // the whole contract as every node's install.mjs prepare reads it (repository, ciSourceManifestSha256 from install.mjs source-hash, fleetRefs)
  try { validateAcceptance(a); } catch (e) { fail('ACCEPTANCE_REFUSED', e?.detail ?? e?.code ?? String(e)); }
  return a;
}

// seal's step (see the head of this file). `drill`: the drill cell (conclusion and receipt sha256, or NOT_DRILLED).
export async function attachAcceptance({ version, acceptance, repo = DEFAULT_REPO, dir = null, drill = NOT_DRILLED,
  ghCommand = ['gh'], checkTime = () => {}, confirmUploaded }) {
  check(REPO.test(repo ?? ''), 'PUBLISH_REPO_REFUSED');
  check(VERSION.test(version ?? ''), 'PUBLISH_VERSION_REFUSED');
  const a = await readAcceptance(acceptance, version);
  check(a.repository === repo, 'ACCEPTANCE_NOT_THIS_REPOSITORY', a.repository);
  check(typeof drill === 'string' && drill !== '' && !/[|\r\n]/.test(drill), 'PUBLISH_DRILL_CELL_REFUSED');
  if (dir) {
    const { release } = await readBuild(dir);
    check(release.source.version === version && release.source.archive_sha256 === a.archive_sha256 && release.source.commit === a.commit, 'ACCEPTANCE_NOT_THIS_RELEASE');
  }
  const tag = tagOf(version), name = path.basename(acceptance);
  const bytes = await fs.readFile(acceptance);
  const names = await checkKitOnRelease({ ghCommand, repo, tag, kitSha256: a.firstInstallKitSha256, archiveSha256: a.archive_sha256 });
  const readBack = async () => {
    const stage = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-acceptance-'));
    try {
      const there = await fs.readFile(await downloadAsset(ghCommand, repo, tag, name, stage));
      check(there.equals(bytes), 'PUBLISH_ACCEPTANCE_ALREADY_ATTACHED_DIFFERENT', { release: sha(there), this: sha(bytes) });
    } finally {
      await fs.rm(stage, { recursive: true, force: true });
    }
  };
  const already = names.has(name);
  if (already) await readBack();
  else {
    const up = await uploadReleaseAsset({ ghCommand, repo, tag, file: acceptance, bytes,
      differentCode: 'PUBLISH_ACCEPTANCE_ALREADY_ATTACHED_DIFFERENT' });
    check(up.status === 0, 'PUBLISH_GH_RELEASE_UPLOAD_FAILED', up.stderr);
    if (confirmUploaded) await readBack();
  }
  const v = await viewRelease(ghCommand, repo, tag);
  check(v.assets.some(x => x.name === name && x.size === bytes.length), 'PUBLISH_RELEASE_ASSET_MISSING', name);
  if (confirmUploaded) await confirmUploaded();
  checkTime();
  return { status: 'FLEET_ACCEPTANCE_ATTACHED', tag, url: v.url, version, acceptedAt: a.acceptedAt, cluedDecision: a.cluedDecision, drill, already };
}

// One release asset, read back over the API by byte range (PLAN-9a53e7c8 §3.4): named by the apiUrl the Release view answers with
// (an asset's `id` is a node id, not a number). The bytes land in <stage>/partial/<name>.<expected sha prefix>.part and stay there
// across attempts and runs: a read that drops goes on from the bytes already held, and any new bytes clear the failing streak and
// the accumulated waiting. The file is held to its sha256 at the end (the caller's expected hash, GitHub's digest, or none); a copy
// that does not match is deleted and read once more from zero.
async function downloadAsset(ghCommand, repo, tag, name, stage, expected = null, mismatch = 'PUBLISH_GH_RELEASE_DOWNLOAD_FAILED') {
  const asset = (await viewRelease(ghCommand, repo, tag)).assets.find(x => x.name === name);
  const apiUrl = typeof asset?.apiUrl === 'string' ? asset.apiUrl : null;
  check(apiUrl !== null && /\/releases\/assets\/[0-9]+$/.test(apiUrl), 'PUBLISH_GH_RELEASE_DOWNLOAD_FAILED',
    { asset: name, note: 'the Release view names no apiUrl for this asset' });
  const want = expected ?? assetDigest(asset);
  const partial = path.join(stage, 'partial');
  await fs.mkdir(partial, { recursive: true });
  const part = path.join(partial, `${name}.${(want ?? 'unknown').slice(0, 12)}.part`);
  const onDisk = async () => { try { return (await fs.stat(part)).size; } catch (error) { if (error?.code !== 'ENOENT') throw error; return 0; } };
  const releaseSize = Number(asset.size);
  const sized = Number.isFinite(releaseSize) && releaseSize > 0;
  // bytes held under no known hash cannot be told from an earlier asset of this name, and bytes past the asset's size are not this asset:
  // both are read again from zero. GitHub answers a Range that starts at or past the end with 416, never an empty body.
  if (want === null || (sized && await onDisk() > releaseSize)) await fs.rm(part, { force: true });
  let held = await onDisk();
  for (let round = 0; ; round++) {
    let result = { status: 0, stderr: '' };
    // every byte is already held (an earlier run into this stage): nothing is left to ask for; the size and the hash below decide
    if (!(sized && held === releaseSize)) {
      const handle = await fs.open(part, 'a');
      try {
        // the Range start is the bytes already held, re-read for every attempt: a read that drops goes on where it stopped
        result = await gh(ghCommand, () => ['api', apiUrl, '-H', 'Accept: application/octet-stream', '-H', `Range: bytes=${held}-`], undefined,
          { step: 'release-download', sink: async chunk => { await handle.write(chunk); held += chunk.length; },
            progressed: () => held });
      } finally {
        await handle.close();
      }
    }
    // a read that failed only after its last byte arrived (its retry asked past the end): the bytes are all here, the size and hash below decide
    check(result.status === 0 || (sized && held === releaseSize), 'PUBLISH_GH_RELEASE_DOWNLOAD_FAILED', { asset: name, stderr: result.stderr });
    const size = await onDisk();
    if (Number.isFinite(releaseSize) && size !== releaseSize) {
      // a body that ended before the asset's size with a zero exit: read again from the bytes that are there
      check(round < 2, 'PUBLISH_GH_RELEASE_DOWNLOAD_FAILED', { asset: name, release: releaseSize, got: size });
      held = size;
      continue;
    }
    if (want === null) return part;
    const got = await fileSha(part);
    if (got === want) return part;
    // 不符：删掉这段字节回零重下一次；仍不符就按调用方的原码判（PLAN-9a53e7c8 §3.4 末句“仍不符按原码判”）：调用方给的是
    // 一个函数，就用它抛 main 上同一处字节不符时的码与 detail；给的是一个码，就抛那个码（下载失败）。
    const bytes = round < 1 ? null : await fs.readFile(part);
    await fs.rm(part, { force: true });
    held = 0;
    if (round < 1) continue;
    if (typeof mismatch === 'function') mismatch(bytes, got);
    fail(mismatch, { asset: name, expected: want });
  }
}
const sumsOf = text => new Map(text.split('\n').filter(Boolean).map(l => { const i = l.indexOf('  '); return [l.slice(i + 2), l.slice(0, i)]; }));
// What an acceptance of this version needs on the Release: the kit asset and first-install.SHA256SUMS naming the accepted hash for it, every
// local role image the kit lists, both as an asset and in that sums file, and (archiveSha256) the release's SHA256SUMS naming the tar with
// that hash. Read-only; the read-back of prepare and the gate of attachAcceptance. The Release's asset names.
async function checkKitOnRelease({ ghCommand, repo, tag, kitSha256, archiveSha256 = null }) {
  const kitName = `${tag}.first-install-kit.json`, sumsName = `${tag}.first-install.SHA256SUMS`;
  const names = new Set((await viewRelease(ghCommand, repo, tag)).assets.map(x => x.name));
  check(names.has(kitName) && names.has(sumsName), 'ACCEPTANCE_KIT_NOT_ON_RELEASE', { missing: [kitName, sumsName].filter(n => !names.has(n)) });
  const stage = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-kitcheck-'));
  try {
    if (archiveSha256 !== null) {
      const tarName = `${tag}.tar`;
      const release = names.has('SHA256SUMS') ? sumsOf((await fs.readFile(await downloadAsset(ghCommand, repo, tag, 'SHA256SUMS', stage))).toString('utf8')).get(tarName) : null;
      check(names.has(tarName) && release === archiveSha256, 'ACCEPTANCE_ARCHIVE_NOT_THE_RELEASES', { accepted: archiveSha256, release: release ?? null });
    }
    const sums = sumsOf((await fs.readFile(await downloadAsset(ghCommand, repo, tag, sumsName, stage))).toString('utf8'));
    const kitBytes = await fs.readFile(await downloadAsset(ghCommand, repo, tag, kitName, stage));
    check(sums.get(kitName) === kitSha256 && sha(kitBytes) === kitSha256, 'ACCEPTANCE_KIT_NOT_THE_ATTACHED', { accepted: kitSha256, sums: sums.get(kitName) ?? null, kit: sha(kitBytes) });
    let k;
    try { k = JSON.parse(kitBytes.toString('utf8')); } catch { fail('FIRST_INSTALL_KIT_NOT_JSON'); }
    const missing = localImagesOf(k).map(id => `role-image-${id}.tar.gz`).filter(n => !names.has(n) || !sums.has(n));
    check(missing.length === 0, 'ACCEPTANCE_KIT_IMAGE_NOT_ON_RELEASE', { missing });
    return names;
  } finally {
    await fs.rm(stage, { recursive: true, force: true });
  }
}

// prepare's step (see the head of this file). resume: the same kit may already be there from an upload that stopped half way; what is there
// is kept only when it is the same bytes (GitHub's digest of them, else downloaded and compared; never by its size), another image or sums
// file is replaced, another kit refused, and only what is missing is uploaded, the sums file last; the sums file is read back whole (by
// GitHub's digest when it reports one, as every read-back here).
export async function attachFirstInstallKit({ version, kit, images = [], repo = DEFAULT_REPO, ghCommand = ['gh'], resume = false, stagedSums }) {
  check(REPO.test(repo ?? ''), 'PUBLISH_REPO_REFUSED');
  check(VERSION.test(version ?? ''), 'PUBLISH_VERSION_REFUSED');
  const tag = tagOf(version);
  check(path.basename(kit) === `${tag}.first-install-kit.json`, 'FIRST_INSTALL_KIT_FILE_NAME_REFUSED', path.basename(kit));
  const kitBytes = await fs.readFile(kit);
  let k;
  try { k = JSON.parse(kitBytes.toString('utf8')); } catch { fail('FIRST_INSTALL_KIT_NOT_JSON'); }
  check(KIT_CONTRACTS.includes(k?.contract), 'FIRST_INSTALL_KIT_CONTRACT_REFUSED');
  const local = Array.isArray(k.images?.local) ? k.images.local : null;
  check(local && local.every(i => /^[0-9a-f]{64}$/.test(i?.id ?? '') && i.asset === `role-image-${i.id}.tar.gz`), 'FIRST_INSTALL_KIT_IMAGES_REFUSED');
  const given = [];
  for (const f of images) {
    const m = ROLE_IMAGE.exec(path.basename(f));
    check(m, 'FIRST_INSTALL_IMAGE_FILE_NAME_REFUSED', path.basename(f));
    given.push({ id: m[1], file: f, bytes: await fs.readFile(f) });
  }
  const want = [...new Set(local.map(i => i.id))].sort(), have = given.map(g => g.id).sort();
  check(want.length === have.length && want.every((x, i) => x === have[i]), 'FIRST_INSTALL_KIT_IMAGES_NOT_THE_KITS', { kit: want, given: have });
  const sumsName = `${tag}.first-install.SHA256SUMS`;
  const before = await viewRelease(ghCommand, repo, tag);
  const present = new Set(before.assets.map(a => a.name));
  check(resume || !(present.has(sumsName) || present.has(path.basename(kit))), 'PUBLISH_FIRST_INSTALL_KIT_ALREADY_ATTACHED', tag);
  const stage = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-kit-'));
  try {
    const sumsFile = path.join(stage, sumsName);
    const sumsBytes = Buffer.from(sumsText([[path.basename(kit), sha(kitBytes)], ...given.map(g => [path.basename(g.file), sha(g.bytes)])]));
    if (stagedSums) check(sumsBytes.equals(stagedSums), 'PREPARE_STAGED_ASSET_CHANGED', sumsName);
    await fs.writeFile(sumsFile, sumsBytes, { flag: 'wx' });
    const uploads = [{ file: kit, bytes: kitBytes }, ...given.map(g => ({ file: g.file, bytes: g.bytes })), { file: sumsFile, bytes: sumsBytes }];
    for (const u of uploads) {
      const name = path.basename(u.file);
      if (resume && present.has(name)) {
        // what is there is kept only when it is these bytes (review: never by its size); a kit that is not this one is never replaced or completed
        const { sha256: there } = await releaseAssetSha({ ghCommand, repo, tag, name, asset: before.assets.find(x => x.name === name),
          stage: path.join(stage, 'there') });
        if (there === sha(u.bytes)) continue;
        // A resume can fill missing assets and keep identical ones. Published
        // bytes remain available for the current release and its predecessors.
        fail('PUBLISH_FIRST_INSTALL_KIT_ALREADY_ATTACHED_DIFFERENT', name);
      }
      const up = await uploadReleaseAsset({ ghCommand, repo, tag, file: u.file, bytes: u.bytes,
        differentCode: 'PUBLISH_FIRST_INSTALL_KIT_ALREADY_ATTACHED_DIFFERENT' });
      check(up.status === 0, 'PUBLISH_GH_RELEASE_UPLOAD_FAILED', { asset: path.basename(u.file), stderr: up.stderr });
    }
    const v = await viewRelease(ghCommand, repo, tag);
    for (const u of uploads) check(v.assets.some(x => x.name === path.basename(u.file) && x.size === u.bytes.length), 'PUBLISH_RELEASE_ASSET_MISSING', path.basename(u.file));
    // A guarded release reads back the actual kit and images as well as their sums.
    for (const u of stagedSums ? uploads : uploads.slice(-1)) {
      const name = path.basename(u.file);
      const { sha256: back } = await releaseAssetSha({ ghCommand, repo, tag, name, asset: v.assets.find(x => x.name === name), stage: path.join(stage, 'back') });
      check(back === sha(u.bytes), name === sumsName ? 'PUBLISH_FIRST_INSTALL_SUMS_NOT_AS_UPLOADED' : 'PUBLISH_RELEASE_ASSET_CHANGED', name);
    }
    return { status: 'FLEET_FIRST_INSTALL_KIT_ATTACHED', tag, url: v.url, version, kitSha256: sha(kitBytes), images: have, sums: sumsName };
  } finally {
    await fs.rm(stage, { recursive: true, force: true });
  }
}

// The newest version below `version` whose Release holds an acceptance.json (the Release is the record; transportBaseOf is the one lookup of
// "newest accepted below", a dead name has no Release and so no acceptance), or null when there is none.
const acceptedBelow = ({ ghCommand, repo, tags, version }) => transportBaseOf(tags, version, async v => {
  if (!(versionOrderOf(v) >= 23)) return false;
  const viewed = await viewReleaseOrNull(ghCommand, repo, tagOf(v));
  return viewed !== null && viewed.assets.some(x => x.name === `${tagOf(v)}.acceptance.json`);
});

// The previous Release's role image of this id, if it has one: its asset, held to that version's first-install.SHA256SUMS. null only when there
// is none to use (no earlier accepted version, that Release lists no such asset or no sums file); a failed view or download stays what it is
// (review: a dropped connection is not a missing image).
async function previousImage({ ghCommand, repo, tags, version, id, stage }) {
  const before = await acceptedBelow({ ghCommand, repo, tags, version });
  if (before === null) return null;
  const prev = tagOf(before), asset = `role-image-${id}.tar.gz`, sumsName = `${prev}.first-install.SHA256SUMS`;
  const names = new Set((await viewRelease(ghCommand, repo, prev)).assets.map(x => x.name));
  if (!names.has(asset) || !names.has(sumsName)) return null;
  const want = sumsOf((await fs.readFile(await downloadAsset(ghCommand, repo, prev, sumsName, stage))).toString('utf8')).get(asset);
  const file = await downloadAsset(ghCommand, repo, prev, asset, stage);
  check(want !== undefined && sha(await fs.readFile(file)) === want, 'PREPARE_PREVIOUS_IMAGE_NOT_ITS_SUMS', { asset, from: prev });
  return file;
}

// The previous sealed template, read from the Release alone (PLAN-51776de0): the newest version below this one whose Release holds an
// acceptance.json, its request on that Release, the acceptance door's answer for that request (accepted), and the published acceptance held
// byte for byte to what the door's answer gives. No index row is read.
async function previousSeal({ ghCommand, repo, tags, version, stage, deps, timeoutMs, readFile = fs.readFile }) {
  const prior = await acceptedBelow({ ghCommand, repo, tags, version });
  check(prior, 'PREPARE_SEALED_TEMPLATE_MISSING');
  const tag = tagOf(prior);
  const requestBytes = await requestOnRelease({ ghCommand, repo, tag, stage });
  check(requestBytes, 'PREPARE_SEALED_TEMPLATE_REFUSED');
  const request = readRequest(JSON.parse(requestBytes));
  check(request.version === prior && request.repository === repo, 'PREPARE_SEALED_TEMPLATE_REFUSED');
  const requestSha256 = sha(requestBytes);
  const resource = acceptResourceOf({ repository: repo, version: request.version, archiveSha256: request.archive_sha256, requestSha256 });
  const answer = readAnswer(await (deps.readStatus ?? statusReader())(resource, { timeoutMs: timeoutMs?.() }), { resource, requestSha256 });
  check(answer.kind === 'accepted', 'PREPARE_SEALED_TEMPLATE_REFUSED');
  const published = await readFile(await downloadAsset(ghCommand, repo, tag, `${tag}.acceptance.json`, stage));
  // a template sealed before the rename carries the pre-rename name: the published file says which of the two it is
  const candidates = acceptanceCandidatesOf(request, { decision: answer.grantId, receipt: answer.receiptId, acceptedAt: answer.acceptedAt }).map(acceptanceBytes);
  const acceptance = candidates.find(b => published.equals(b)) ?? candidates[0];
  check(published.equals(acceptance) && (versionOrderOf(request.version) < 25 || sha(acceptance) === answer.sealedAcceptanceSha256),
    'PREPARE_SEALED_TEMPLATE_REFUSED');
  return { tag, request, requestSha256, acceptanceSha256: sha(acceptance), commit: request.commit, version: request.version };
}

async function sealedTemplate(options) {
  const { ghCommand, repo, stage, deps } = options;
  const { tag, request, requestSha256 } = await previousSeal(options);
  const candidate = deliverySubject(request, requestSha256);
  const kitBytes = await fs.readFile(await downloadAsset(ghCommand, repo, tag, `${tag}.first-install-kit.json`, stage));
  // held to the sealed request's digest as published, then renamed when it predates the rename and judged as the new kit
  check(sha(kitBytes) === candidate.kitSha256, 'FLEET_DELIVERY_KIT_REFUSED');
  const renamed = renameSealedTemplate({ kitBytes, fleetRefs: request.fleetRefs });
  checkDeliveryKit(renamed.kitBytes, { ...candidate, kitSha256: sha(renamed.kitBytes) }, deps.readKit);
  let imageDigests = new Map();
  if (request.deliveryAssetsSha256) {
    const manifest = await fs.readFile(await downloadAsset(ghCommand, repo, tag, deliveryAssetManifestName(request.version), stage));
    check(sha(manifest) === request.deliveryAssetsSha256, 'PREPARE_SEALED_TEMPLATE_REFUSED');
    imageDigests = sumsOf(manifest.toString('utf8'));
  }
  return { ...renamed, version: request.version, tag, imageDigests };
}

// The one check of a request against its Release as it is now (blocking 2), the same for prepare (before it writes a request) and seal (before
// anything goes up): the release's SHA256SUMS names the request's tar and release.json, release.json names its version, commit and tar, the
// tar downloaded from the Release has that hash, and the Source the archive's own source-hash gives on it (sourceOf) is the request's; with
// `kit`, the kit as checkKitOnRelease holds it. `stage` keeps the downloaded tar for a second call. The Source it computed.
// Without `tar` (seal) the tar is not downloaded: the digest GitHub reports for it, when it reports one, is the request's; the release
// workflow checks the tar's digest again in the same transaction that opens or seals. `heldTar` (prepare's step 5): this machine's copy of
// the request's tar; when GitHub's digest of the Release's tar is the request's, the Source is computed on that copy (the same bytes)
// instead of a download.
export async function checkRequestOnRelease({ ghCommand, repo, request, stage, kit = true, tar = true, heldTar = null, deps = {}, now = Date.now() }) {
  // 一次报全（任务 e4117208）：六项逐项判完再抛一次，每项保留原码；某项没有数据可比（如 SHA256SUMS 不在 Release 上）记 NOT_JUDGED。
  const A = 'ACCEPTANCE_ARCHIVE_NOT_THE_RELEASES', M = 'ACCEPTANCE_RELEASE_METADATA_NOT_THE_REQUESTS', S = 'ACCEPTANCE_SOURCE_NOT_THE_RELEASES';
  const clip = v => typeof v === 'string' ? JSON.stringify(v.slice(0, 100)) : v; // 同 clued-fleet-accept 的 safe：截断并 JSON 转义，不依赖只经 fail() 输出
  const tag = tagOf(request.version), tarName = `${tag}.tar`, relName = `${tag}.release.json`;
  const assets = (await viewRelease(ghCommand, repo, tag)).assets;
  const names = new Set(assets.map(x => x.name));
  const missing = ['SHA256SUMS', tarName, relName].filter(n => !names.has(n));
  const rows = [[missing.length === 0, A, 'assets.missing', missing.join(',') || null, null]];
  const dl = path.join(stage, 'release');
  await fs.mkdir(dl, { recursive: true });
  const sums = names.has('SHA256SUMS') ? sumsOf((await fs.readFile(await downloadAsset(ghCommand, repo, tag, 'SHA256SUMS', dl))).toString('utf8')) : null;
  rows.push(sums ? [sums.get(tarName) === request.archive_sha256, A, 'SHA256SUMS.tar', sums.get(tarName) ?? null, request.archive_sha256]
    : notJudged(A, 'SHA256SUMS.tar', 'SHA256SUMS is not on the Release'));
  let rel = null;
  if (!names.has(relName)) {
    for (const field of ['sha256', 'contract', 'version', 'commit', 'release_tag', 'archive_sha256']) rows.push(notJudged(M, `release.json.${field}`, 'release.json is not on the Release'));
  } else {
    const relBytes = await fs.readFile(await downloadAsset(ghCommand, repo, tag, relName, dl));
    try { rel = JSON.parse(relBytes.toString('utf8')); } catch { rel = null; }
    const s = rel?.source;
    rows.push(sums ? [sums.get(relName) === sha(relBytes), M, 'release.json.sha256', sums.get(relName) ?? null, sha(relBytes)]
      : notJudged(M, 'release.json.sha256', 'SHA256SUMS is not on the Release'));
    rows.push([RELEASE_CONTRACTS.includes(rel?.contract), M, 'release.json.contract', clip(rel?.contract), RELEASE_CONTRACT],
      [s?.version === request.version, M, 'release.json.version', clip(s?.version), request.version],
      [s?.commit === request.commit, M, 'release.json.commit', clip(s?.commit), request.commit],
      [versionOrderOf(request.version) === null || s?.release_tag === tag, M, 'release.json.release_tag', clip(s?.release_tag), tag],
      [s?.archive_sha256 === request.archive_sha256, M, 'release.json.archive_sha256', clip(s?.archive_sha256), request.archive_sha256]);
  }
  const haveTar = names.has(tarName);
  const digest = assetDigest(assets.find(x => x.name === tarName));
  rows.push(haveTar ? [digest === null || digest === request.archive_sha256, A, 'asset.digest', digest, request.archive_sha256]
    : notJudged(A, 'asset.digest', 'the tar is not on the Release'));
  // The kit's own refusals join the list (its codes stay); anything else it throws (a read failing) is no judged outcome and goes up as it is.
  const kitRows = async () => {
    if (!kit) return;
    try { await checkKitOnRelease({ ghCommand, repo, tag, kitSha256: request.firstInstallKitSha256 }); }
    catch (e) {
      if (typeof e?.code !== 'string' || !/^(ACCEPTANCE_|FIRST_INSTALL_KIT_)/.test(e.code)) throw e;
      rows.push(...checksOf([[false, e.code, 'kit', e.detail === undefined ? 'refused' : JSON.stringify(e.detail).slice(0, 200), 'accepted']]));
    }
  };
  if (!tar) {
    await kitRows();
    refuseAll(rows);
    return null;
  }
  let tarOk = false, source = null;
  if (!haveTar) {
    rows.push(notJudged(A, 'tar.recomputed', 'the tar is not on the Release'), notJudged(S, 'source', 'the tar is not on the Release'));
  } else {
    // heldTar 只在 Release 上 tar 的摘要就是请求的时才用（摘要不符时它不是 Release 上那份 tar）
    let held = false, tarFile = path.join(stage, tarName), have = null;
    try {
      held = digest === request.archive_sha256 && heldTar !== null && await fileSha(heldTar) === request.archive_sha256;
      if (held) { tarFile = heldTar; have = request.archive_sha256; }
      if (!held) {
        try { have = sha(await fs.readFile(tarFile)); } catch (e) { if (e?.code !== 'ENOENT') throw e; }
      }
      if (have !== request.archive_sha256) {
        await fs.rm(tarFile, { force: true });
        await fs.rename(await downloadAsset(ghCommand, repo, tag, tarName, dl), tarFile);
        have = sha(await fs.readFile(tarFile));
        rows.push([have === request.archive_sha256, A, 'tar.recomputed', have, request.archive_sha256]);
      }
    } catch (e) {
      // 前面已有真实不符时，读写 tar 出错只记 NOT_JUDGED，不替换顶层码（否则改变 SEAL_INPUT_ERRORS 的重试判断）；没有则照旧外抛
      if (!checksAll(rows).some(c => c.status !== 'NOT_JUDGED')) throw e;
      have = null;
      rows.push(notJudged(A, 'tar.recomputed', `the tar could not be read or downloaded (${e?.code ?? 'error'}) after other refusals`));
    }
    tarOk = have === request.archive_sha256;
    if (!tarOk) rows.push(notJudged(S, 'source', have === null ? 'the tar could not be read or downloaded' : 'the tar downloaded from the Release is not the request\'s'));
    else {
      try { source = await sourceOf({ tarFile, request, deps, now }); }
      catch (e) {
        if (e?.code === 'ACCEPTANCE_SOURCE_HASH_REFUSED') rows.push(...checksOf([[false, e.code, 'source.hash', 'refused', 'a source hash']]));
        else if (checksAll(rows).some(c => c.status !== 'NOT_JUDGED')) rows.push(notJudged(S, 'source', `the Source could not be computed (${e?.code ?? 'error'}) after other refusals`));
        else throw e;
      }
      if (source !== null) rows.push([request.ciSourceManifestSha256 === undefined || request.ciSourceManifestSha256 === source, S, 'source', source, request.ciSourceManifestSha256]);
    }
  }
  await kitRows();
  refuseAll(rows);
  return source;
}

// The Source a request names on a tar: the archive's own source-hash, with the drill's stand-ins (they do not enter it).
async function sourceOf({ tarFile, request, deps, now }) {
  const { ciSourceManifestSha256: _ignored, ...draft } = request;
  const sh = await (deps.sourceHash ?? sourceHashOf)({ artifactPath: tarFile, artifactSha256: request.archive_sha256, acceptance: acceptanceOf(draft, DRILL_RESERVED), now });
  check(HEX64.test(sh?.ciSourceManifestSha256 ?? ''), 'ACCEPTANCE_SOURCE_HASH_REFUSED');
  return sh.ciSourceManifestSha256;
}

// Written whole or not at all: a new file next to the target, then renamed over it (review: the index and the JSON files).
async function writeAtomic(file, bytes) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}-${Date.now()}.tmp`;
  await fs.writeFile(tmp, bytes, { flag: 'wx' });
  try { await fs.rename(tmp, file); } catch (e) { await fs.rm(tmp, { force: true }); throw e; }
}

// Keep the exact first-install material and request through partial uploads.
// A temporary directory beside it lets the first writer publish it atomically.
const candidateDirectory = (out, tag) => path.join(out, `.${tag}.candidate`);

async function checkStagedFiles(assets, expected) {
  for (const { file, name } of assets) {
    const found = await fileSha(file).catch(() => null);
    check(found === expected.get(name), 'PREPARE_STAGED_ASSET_CHANGED', name);
  }
}

async function checkPublishedFiles({ names, digests, ghCommand, repo, tag, stage }) {
  const list = [...names];
  if (list.length === 0) return;
  const { assets } = await viewRelease(ghCommand, repo, tag);
  for (const name of list) {
    const { sha256 } = await releaseAssetSha({ ghCommand, repo, tag, name, asset: assets.find(x => x.name === name), stage });
    check(sha256 === digests.get(name), 'PUBLISH_RELEASE_ASSET_CHANGED', name);
  }
}

async function beginDispatch(file, clock) {
  const at = clock();
  if (!file) return { at, fresh: true };
  try {
    await fs.writeFile(file, String(at), { flag: 'wx' });
    return { at, fresh: true };
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    let marker;
    try { marker = JSON.parse(await fs.readFile(file, 'utf8')); }
    catch { fail('FLEET_DISPATCH_STATE_UNREADABLE', file); }
    const prior = typeof marker === 'number' ? marker : marker?.at;
    check(Number.isSafeInteger(prior) && prior > 0 && prior <= at, 'FLEET_DISPATCH_STATE_UNREADABLE');
    const runId = marker?.runId;
    check(runId === undefined || typeof runId === 'string' && OPEN_RUN_ID.test(runId), 'FLEET_DISPATCH_STATE_UNREADABLE');
    // 派出前先落盘的运行键（§4.2）：有键无运行号表示派出结果不明，续跑时按键查回。
    const key = marker?.key;
    check(key === undefined || isDispatchKey(key), 'FLEET_DISPATCH_STATE_UNREADABLE');
    return { at: prior, fresh: false, runId, key };
  }
}

async function priorOpenAttempt(directory, subject, epoch, clock) {
  const marker = 'open-' + subject.requestSha256 + '-' + epoch;
  const legacy = await readOrNull(path.join(directory, marker));
  if (legacy) {
    const at = Number(legacy.toString('utf8'));
    check(Number.isSafeInteger(at) && at > 0 && at <= clock(), 'FLEET_DISPATCH_STATE_UNREADABLE');
    return { prior: { at }, next: null };
  }
  const prefix = marker + '-';
  const slots = (await fs.readdir(directory)).filter(name => name.startsWith(prefix) && name.endsWith('.json'))
    .map(name => name.slice(prefix.length, -5)).sort((a, b) => Number(a) - Number(b));
  check(slots.every((slot, index) => slot === String(index + 1)), 'FLEET_DISPATCH_STATE_UNREADABLE');
  const next = path.join(directory, prefix + (slots.length + 1) + '.json');
  if (!slots.length) return { next };
  const dispatchId = prefix + slots.length;
  let prior;
  try { prior = JSON.parse(await fs.readFile(path.join(directory, dispatchId + '.json'), 'utf8')); }
  catch { fail('FLEET_DISPATCH_STATE_UNREADABLE', dispatchId); }
  check(prior?.dispatchId === dispatchId && prior.repository === subject.repository && prior.version === subject.version && prior.requestSha256 === subject.requestSha256 &&
    prior.epoch === epoch && Number.isSafeInteger(prior.at) && prior.at > 0 && prior.at <= clock() &&
    (prior.runId === undefined || (typeof prior.runId === 'string' && OPEN_RUN_ID.test(prior.runId))) &&
    (prior.key === undefined || isDispatchKey(prior.key)),
  'FLEET_DISPATCH_STATE_UNREADABLE');
  return { prior, next };
}

export async function preflightStaged({ candidate, requestBytes, ghCommand, deps }) {
  const clock = deps.clock ?? Date.now;
  const sleep = deps.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const until = clock() + OPEN_WAIT_MS;
  const signal = AbortSignal.timeout(OPEN_WAIT_MS);
  const workflow = deps.fleetWorkflow ?? deliveryWorkflowClient({
    runGh: args => gh(ghCommand, args, Math.max(1, until - clock())), sleep,
  });
  let result;
  try {
    result = await workflow('preflight', candidate, { requestBytes: Buffer.from(requestBytes) }, { signal });
  } catch (error) {
    const reason = /^FLEET_DELIVERY_[A-Z_]+$/.test(error?.message ?? '') ? error.message : 'FLEET_REGISTRY_READ_UNAVAILABLE';
    // §4.4: the client's detail says which step, the exit code and the stderr tail, so one log line answers the question.
    // 53326f79 审查第 3a 条：delivery-workflow 挂在错误上的注解放进 detail（有才带）。
    fail('FLEET_DELIVERY_PREFLIGHT_REFUSED', { phase: 'before-release', candidate, reason,
      ...(error?.detail !== undefined ? { detail: error.detail } : {}),
      ...(error?.annotation ? { annotation: error.annotation } : {}) });
  }
  check(result?.status === 'PASS' && clock() < until && !signal.aborted && freshDeliveryTime(result.observedAt, clock()) && HEX64.test(result.registrySha256 ?? ''),
    'FLEET_DELIVERY_PREFLIGHT_REFUSED', { phase: 'before-release', candidate, reason: result?.reason ?? 'FLEET_PROJECTION_UNCONFIRMED',
      ...(Array.isArray(result?.problems) ? { problems: result.problems } : {}) });
  const { status, observedAt, registrySha256 } = result;
  return { status, observedAt, registrySha256 };
}

async function admitFleetRelease({ repository, commit, admit }) {
  check(typeof admit === 'function', 'FLEET_RELEASE_ADMISSION_UNAVAILABLE');
  const admission = await admit({ repository, commit });
  const refused = 'FLEET_RELEASE_ADMISSION_REFUSED';   // 逐项报全（任务 9d29171f）
  const checks = checksOf([
    [admission?.status === 'PASS', refused, 'status', admission?.status, 'PASS'],
    [admission?.repository === repository, refused, 'repository', admission?.repository, repository],
    [admission?.commit === commit, refused, 'commit', admission?.commit, commit],
  ]);
  check(!checks.length, refused, { checks });
  return admission;
}

// --transport-base: the tar of the base the inventory names (transportBaseOf: the newest accepted name below this one). No accepted
// name below it: no delta, the gzip only.
async function readTransportBase({ file, version, tags, ghCommand, repo, stage }) {
  const previous = await transportBaseOf(tags, version, async v => {
    const viewed = await viewReleaseOrNull(ghCommand, repo, tagOf(v));
    return viewed !== null && viewed.assets.some(a => a.name === `${tagOf(v)}.acceptance.json`);
  });
  if (previous === null) return null;
  const tag = tagOf(previous);
  check(path.basename(file) === `${tag}.tar`, 'PUBLISH_TRANSPORT_BASE_VERSION_REFUSED', { base: previous, file: path.basename(file) });
  const pin = await tags.read(tag);
  // 占号注释只读新旧两种合同：改名前的旧代 tag 带 fleet-package-generation/1，永久兼容（方案 §4.2）。
  check(isClaimContract(pin?.contract) && pin.release_tag === tag && pin.version === previous
    && HEX64.test(pin.archive_sha256 ?? '') && HEX40.test(pin.commit ?? ''), 'PUBLISH_TRANSPORT_BASE_TAG_REFUSED', tag);
  const accepted = JSON.parse(await fs.readFile(await downloadAsset(ghCommand, repo, tag, `${tag}.acceptance.json`, stage), 'utf8'));
  check(ACCEPTANCE_CONTRACTS.includes(accepted?.contract) && accepted.repository === repo && accepted.version === previous
    && accepted.commit === pin.commit && accepted.archive_sha256 === pin.archive_sha256, 'PUBLISH_TRANSPORT_BASE_ACCEPTANCE_REFUSED', tag);
  const stat = await fs.stat(file);
  check(stat.isFile() && stat.size > 0 && stat.size <= TRANSPORT.archiveMax, 'PUBLISH_TRANSPORT_BASE_SIZE_REFUSED', tag);
  const bytes = await fs.readFile(file);
  check(bytes.length === stat.size && sha(bytes) === pin.archive_sha256, 'PUBLISH_TRANSPORT_BASE_SHA_MISMATCH', tag);
  return { version: previous, bytes, sha256: pin.archive_sha256 };
}

// The first half of an acceptance (see the head of this file). `deps` is for tests only (the kit and the record material of a fixture node, a
// stand-in for the archive's source-hash); the command line cannot reach it.
// `join` comes from prepareCommit only: it is told the candidate request once that is computed, and judges the registry (step 4) so the
// join can report every ring at once.
export async function prepare({ version, dir, out, images = [], transportBase = null, repo = DEFAULT_REPO, root = (resolveInstalledRoot() ?? DEFAULT_ROOT), ghCommand = ['gh'],
  now = Date.now(), prereqDirectory = null, deps = {} }, beforePublish, join = {}) {
  check(REPO.test(repo ?? ''), 'PUBLISH_REPO_REFUSED');
  check(VERSION.test(version ?? ''), 'PUBLISH_VERSION_REFUSED');
  const build = await readBuild(dir);
  const { release } = build, s = release.source;
  check(s.version === version, 'PREPARE_BUILD_NOT_THIS_VERSION', s.version);
  const tag = tagOf(version), kitName = `${tag}.first-install-kit.json`;
  const guarded = versionOrderOf(version) >= STAGED_PREFLIGHT_VERSION;
  const requestName = `${tag}.acceptance-request.json`;
  const durable = candidateDirectory(out, tag);
  const stage = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-prepare-'));
  try {
    // 0. local first: the node entry staged from the checked archive (refused here when the archive lacks it)
    const entryStage = path.join(stage, 'release-assets');
    await fs.mkdir(entryStage);
    const { sums, entry } = await stageNodeEntry(build, entryStage);
    const numbered = versionOrderOf(version) !== null;
    const [tarAsset, metadataAsset] = await Promise.all(build.assets.slice(0, 2).map(async (asset, i) => {
      if (!numbered) return asset;
      const file = path.join(entryStage, asset.name);
      await fs.writeFile(file, i === 0 ? build.tarBytes : build.releaseBytes, { flag: 'wx' });
      return { name: asset.name, file };
    }));
    const releaseAssets = [tarAsset, metadataAsset, sums, ...entry];
    const releaseSums = guarded ? await fs.readFile(sums.file) : null;
    const releaseDigests = guarded ? sumsOf(releaseSums.toString('utf8')) : null;
    if (guarded) releaseDigests.set(sums.name, sha(releaseSums));
    // accepted is what the Release holds (blocking 5): an accepted version is never given a kit or a request afterwards; no Release yet is fine
    const viewed = await viewReleaseOrNull(ghCommand, repo, tag);
    const onRelease = new Set((viewed?.assets ?? []).map(x => x.name));
    check(!onRelease.has(`${tag}.acceptance.json`), 'PREPARE_VERSION_ALREADY_ACCEPTED',
      { version, note: 'the Release holds its acceptance; seal completes the local file' });
    const held = guarded ? await readOrNull(path.join(durable, 'candidate.SHA256SUMS')) : null;
    const versionTags = deps.versionTags ?? githubVersionTags(ghCommand, repo);
    const transportDigests = new Map();
    let transportAssets = [];
    if (held) {
      const heldDigests = sumsOf(held.toString('utf8'));
      for (const kind of ['gzip', 'delta']) {
        const { payload, meta } = transportAssetNames(version, kind);
        if (!heldDigests.has(payload) && !heldDigests.has(meta)) continue;
        for (const name of [payload, meta]) {
          const digest = heldDigests.get(name);
          check(HEX64.test(digest ?? ''), 'PREPARE_STAGED_ASSET_CHANGED', name);
          transportDigests.set(name, digest);
          transportAssets.push({ name, file: path.join(durable, name) });
        }
      }
    } else if (numbered) {
      const previous = transportBase && await readTransportBase({ file: transportBase, version, tags: versionTags, ghCommand, repo, stage });
      transportAssets = await stageTransport({ repository: repo, version, archiveSha256: s.archive_sha256,
        archive: build.tarBytes, previous, stage: entryStage });
      if (guarded) {
        for (const { name, file } of transportAssets) transportDigests.set(name, await fileSha(file));
      }
    }
    const heldRequest = held && await fs.readFile(path.join(durable, requestName));
    const publishedRequest = guarded && onRelease.has(requestName) ? await requestOnRelease({ ghCommand, repo, tag, stage }) : null;
    check(!heldRequest || (!publishedRequest || heldRequest.equals(publishedRequest)), 'PREPARE_REQUEST_ON_RELEASE_DIFFERENT', requestName);
    const savedRequest = heldRequest ?? publishedRequest;
    // 1. Use the pinned candidate bytes on retry. A fresh candidate uses the kit and Source references of a verified sealed Release.
    const kitFromRelease = onRelease.has(kitName);
    const template = !savedRequest && !(deps.kitOf && deps.fleetMaterial)
      ? await sealedTemplate({ ghCommand, repo, tags: versionTags, version, stage, deps }) : null;
    const kitBytes = held ? await fs.readFile(path.join(durable, kitName))
      : kitFromRelease ? await fs.readFile(await downloadAsset(ghCommand, repo, tag, kitName, stage))
      : template?.kitBytes ?? Buffer.from(JSON.stringify(await deps.kitOf({ root })) + '\n');
    check(!template || template.kitBytes.equals(kitBytes), 'PREPARE_SEALED_TEMPLATE_REFUSED');
    if (!guarded) (deps.readKit ?? readKit)(kitBytes);
    let kit;
    try { kit = JSON.parse(kitBytes.toString('utf8')); } catch { fail('FIRST_INSTALL_KIT_NOT_JSON'); }
    // 2. the request: what this node carries into every acceptance; its Source from the build's own tar (the bytes step 0 checked and step 4
    //    puts on the Release; step 5 recomputes it on the Release's tar, this copy when GitHub's digest of that tar is this one's, else downloaded)
    let request;
    if (savedRequest) {
      request = readRequest(JSON.parse(savedRequest));
      check(request.version === version && request.commit === s.commit && request.repository === repo &&
        request.archive_sha256 === s.archive_sha256 && request.firstInstallKitSha256 === sha(kitBytes), 'PREPARE_REQUEST_ON_RELEASE_DIFFERENT', requestName);
    } else {
      const m = template ? null : await deps.fleetMaterial(root);
      const fleetRefs = template?.fleetRefs ?? Object.fromEntries(REQUEST_FLEET_REFS.map(k => [k, k === 'formalRoles' ? m?.formalRoles : m?.installed?.[k]]));
      request = { contract: REQUEST_CONTRACT, version, archive_sha256: s.archive_sha256, commit: s.commit, repository: repo,
        ciSourceManifestSha256: undefined, firstInstallKitSha256: sha(kitBytes), fleetRefs };
    }
    if (guarded) await (deps.verifyDeliveryTree ?? verifyDeliveryTree)(build.tarBytes, request, checkout);
    const source = await sourceOf({ tarFile: tarAsset.file, request, deps, now });
    check(!savedRequest || request.ciSourceManifestSha256 === source, 'ACCEPTANCE_SOURCE_NOT_THE_RELEASES');
    check(kit.config?.ciSourceManifestSha256 !== source, 'PREPARE_TEMPLATE_IS_THIS_SOURCE',
      { template: kit.config?.ciSourceManifestSha256 });
    request.ciSourceManifestSha256 = source;
    // the request becomes an acceptance every node reads (the five fields seal fills aside)
    try { validateAcceptance(acceptanceOf(request, DRILL_RESERVED), now); } catch (e) { fail('PREPARE_REQUEST_REFUSED', e?.detail ?? e?.code ?? String(e)); }
    // steps 3, 4 and 5 each print one line of when they started and ended, on stderr (Fable ruling 0e418483, node-install batch 3.3 B: what
    // prepare's 8-9 minutes are made of is not known yet)
    let lapAt = Date.now(); const lap = n => { const t = Date.now(); console.error(JSON.stringify({ prepareStep: n, startedAt: new Date(lapAt).toISOString(), endedAt: new Date(t).toISOString(), seconds: (t - lapAt) / 1000 })); lapAt = t; };
    // 3. the prerequisites by their pinned sha256 first (cheap, and every one missing is reported at once before any image is fetched), then
    //    every local role image: given, else by the sealed template's pin from this machine's cache (fetched from its Release when missing),
    //    else the previous Release's. One content-addressed cache holds both (candidate-preflight.mjs PREREQ_CACHE_ROOT).
    const cacheRoot = deps.prereqCacheRoot ?? prereqCacheRootFromEnv() ?? PREREQ_CACHE_ROOT;
    let prereqAt = null, prereqPins = [];
    if (guarded) {
      let prereqManifest = null;
      try { prereqManifest = JSON.parse(await fs.readFile(entry.find(a => a.name === `${tag}.prereq-manifest.json`).file, 'utf8')); } catch { prereqManifest = null; }
      // the shared store's copy of a pin, by its digest (step 4 keeps it complete): false when the store or the asset is not there as pinned
      let storeView = null;
      const fromStore = async (item, partial) => {
        storeView ??= viewReleaseOrNull(ghCommand, repo, PREREQ_STORE_TAG);
        const name = prereqStoreName(item.sha256);
        const asset = (await storeView)?.assets.find(x => x.name === name);
        if (!asset || (typeof asset.state === 'string' && asset.state !== 'uploaded') || asset.size !== item.bytes ||
          (assetDigest(asset) ?? item.sha256) !== item.sha256) return false;
        const file = await downloadAsset(ghCommand, repo, PREREQ_STORE_TAG, name, path.join(stage, 'prereq-store-read'), item.sha256);
        await fs.rename(file, partial).catch(async error => { if (error?.code !== 'EXDEV') throw error; await fs.copyFile(file, partial); });
        return true;
      };
      prereqAt = await fetchCandidatePrerequisites(prereqManifest, { root: cacheRoot, from: prereqDirectory, store: fromStore,
        ...(deps.downloadPrereq ? { download: deps.downloadPrereq } : {}), sleep: deps.sleep ?? sleepFor });
      prereqPins = [...prereqManifest.items, ...prereqManifest.debs];
    }
    const given = new Map();
    for (const f of images) { const mm = ROLE_IMAGE.exec(path.basename(f)); check(mm, 'FIRST_INSTALL_IMAGE_FILE_NAME_REFUSED', path.basename(f)); given.set(mm[1], f); }
    const ids = localImagesOf(kit);
    check([...given.keys()].every(id => ids.includes(id)), 'FIRST_INSTALL_KIT_IMAGES_NOT_THE_KITS', { kit: ids, given: [...given.keys()] });
    const files = new Map();
    const prevStage = path.join(stage, 'previous');
    await fs.mkdir(prevStage);
    for (const id of ids) {
      const name = `role-image-${id}.tar.gz`;
      const pin = template?.imageDigests.get(name);
      let f = held ? path.join(durable, name) : given.get(id);
      if (!f && template && HEX64.test(pin ?? '')) {
        const fromRelease = async partial => {
          const file = await downloadAsset(ghCommand, repo, template.tag, name, prevStage);
          await fs.rename(file, partial).catch(async error => { if (error?.code !== 'EXDEV') throw error; await fs.copyFile(file, partial); });
        };
        // the cache only saves the download: a cache this machine cannot write leaves the image downloaded into the stage, as before
        const taken = await takeByDigest({ root: cacheRoot, sha256: pin, name, download: fromRelease })
          .catch(error => { if (!error?.syscall) throw error; return null; });
        check(!taken?.problem, 'PREPARE_PREVIOUS_IMAGE_NOT_ITS_SUMS', { asset: name, from: template.tag });
        f = taken?.file;
        if (!f) {
          f = await downloadAsset(ghCommand, repo, template.tag, name, prevStage);
          check(await fileSha(f) === pin, 'PREPARE_PREVIOUS_IMAGE_NOT_ITS_SUMS', { asset: name, from: template.tag });
        }
      }
      if (!f && !template) f = await previousImage({ ghCommand, repo, tags: versionTags, version, id, stage: prevStage });
      check(f, 'PREPARE_IMAGE_MISSING', { id, asset: `role-image-${id}.tar.gz`, note: 'give it with --image; the previous Release has none of that id' });
      files.set(id, f);
    }
    let deliveryPreflight, stagedSums, stagedCandidate;
    if (guarded) {
      const material = path.join(stage, 'candidate');
      await fs.mkdir(material);
      const stageAsset = async (name, bytes) => {
        const file = path.join(material, name);
        await fs.writeFile(file, bytes, { flag: 'wx' });
        return { name, file };
      };
      const kitAsset = await stageAsset(kitName, kitBytes);
      const kitDigests = new Map([[kitName, request.firstInstallKitSha256]]);
      const imageAssets = [];
      for (const [id, file] of files) {
        const name = `role-image-${id}.tar.gz`;
        const staged = path.join(material, name);
        await fs.copyFile(file, staged);
        kitDigests.set(name, await fileSha(staged));
        imageAssets.push({ name, file: staged });
        files.set(id, staged);
      }
      stagedSums = Buffer.from(sumsText(kitDigests));
      const firstInstallSums = await stageAsset(`${tag}.first-install.SHA256SUMS`, stagedSums);
      const digests = new Map([...releaseDigests, ...kitDigests, [firstInstallSums.name, sha(stagedSums)]]);
      const manifestBytes = Buffer.from(sumsText(digests));
      const manifestSha256 = sha(manifestBytes);
      const receipt = Buffer.from(sumsText(new Map([...digests, ...transportDigests])));
      check(!held || held.equals(receipt), 'PREPARE_STAGED_ASSET_CHANGED', requestName);
      check(!savedRequest || request.deliveryAssetsSha256 === manifestSha256, 'PREPARE_STAGED_ASSET_CHANGED', requestName);
      request.deliveryAssetsSha256 = manifestSha256;
      const manifest = await stageAsset(deliveryAssetManifestName(version), manifestBytes);
      releaseAssets.push(manifest);
      digests.set(manifest.name, manifestSha256);
      stagedCandidate = { receipt, digests, materialAssets: [kitAsset, ...imageAssets, firstInstallSums] };
    }
    readRequest(request);
    const requestBytes = savedRequest ?? Buffer.from(JSON.stringify(request, null, 2) + '\n');
    const requestSha256 = sha(requestBytes);
    if (guarded) {
      const candidate = deliverySubject(request, requestSha256);
      join.staged?.({ candidate, requestBytes });
      check(!namesDrillReserved(request), 'PREPARE_REQUEST_REFUSED', requestName);
      checkDeliveryKit(kitBytes, candidate, deps.readKit);
      await checkStagedFiles([...releaseAssets, ...stagedCandidate.materialAssets], stagedCandidate.digests);
      await checkStagedFiles(transportAssets, transportDigests);
      await (deps.checkCandidateBytes ?? checkCandidateBytes)({
        assets: [...releaseAssets, ...stagedCandidate.materialAssets], request,
        acceptance: acceptanceOf(request, DRILL_RESERVED), directory: prereqAt, now,
      });
    }
    lap(3);
    // 4. The formal entry's production reconcile (started by prepareCommit beside the build and steps 0-3) is joined before any tag, Release
    //    or index write.
    const migrationAdmission = await beforePublish?.();
    // Before each write the commit must still be main's or one of its ancestors; main moving on is not a refusal (task 976a131c).
    const verifyMain = beforePublish && (() => checkCommitOnMain(ghCommand, repo, s.commit));
    if (numbered) {
      if (!verifyMain) await checkCommitOnMain(ghCommand, repo, s.commit);
      if (guarded) {
        if (!beforePublish) await admitFleetRelease({ repository: repo, commit: s.commit, admit: deps.admitRelease });
        const { receipt, digests, materialAssets } = stagedCandidate;
        const assets = [...releaseAssets, ...materialAssets];
        await checkStagedFiles(assets, digests);
        deliveryPreflight = await (join.registry ?? preflightStaged)({ candidate: deliverySubject(request, requestSha256), requestBytes, ghCommand, deps });
        await checkStagedFiles(assets, digests);
        await checkStagedFiles(transportAssets, transportDigests);
        if (!held) {
          await fs.mkdir(out, { recursive: true });
          const scratch = await fs.mkdtemp(path.join(out, '.fleet-candidate-'));
          try {
            for (const { name, file } of [...materialAssets, ...transportAssets]) await fs.copyFile(file, path.join(scratch, name));
            await fs.writeFile(path.join(scratch, requestName), requestBytes, { flag: 'wx' });
            await fs.writeFile(path.join(scratch, 'candidate.SHA256SUMS'), receipt, { flag: 'wx' });
            await fs.rename(scratch, durable);
          } finally {
            await fs.rm(scratch, { recursive: true, force: true });
          }
        }
        check(freshDeliveryTime(deliveryPreflight.observedAt, (deps.clock ?? Date.now)()),
          'FLEET_DELIVERY_PREFLIGHT_REFUSED', 'FLEET_PROJECTION_EXPIRED');
      }
      await reservePackageVersion(versionTags, s, verifyMain, { released: viewed !== null });
    }
    if (guarded) await ensurePrereqStore({ ghCommand, repo, commit: s.commit, pins: prereqPins, fileOf: prereqAt, stage, verifyMain });
    await ensureRelease({ ghCommand, repo, s, assets: [...releaseAssets, ...transportAssets], stage, verifyMain });
    lap(4);
    // 5. the directory, the kit and the images in it, what the Release lacks uploaded, the whole request held to the Release (the same check
    //    as seal's); 6. only then the request
    await fs.mkdir(out, { recursive: true });
    const kitFile = path.join(out, kitName);
    await writeAtomic(kitFile, kitBytes);
    const placed = [];
    for (const [id, f] of files) { const to = path.join(out, `role-image-${id}.tar.gz`); if (path.resolve(f) !== path.resolve(to)) await fs.copyFile(f, to); placed.push(to); }
    const attached = await attachFirstInstallKit({ version, kit: kitFile, images: placed, repo, ghCommand, resume: true, stagedSums });
    await checkRequestOnRelease({ ghCommand, repo, request, stage, kit: true, heldTar: tarAsset.file, deps, now });
    if (guarded) {
      await checkPublishedFiles({ names: [sums, ...entry, releaseAssets.at(-1)].map(a => a.name), digests: stagedCandidate.digests, ghCommand, repo, tag,
        stage: path.join(stage, 'verify-assets') });
      await checkPublishedFiles({ names: transportDigests.keys(), digests: transportDigests, ghCommand, repo, tag,
        stage: path.join(stage, 'verify-transport') });
    }
    lap(5);
    const requestFile = path.join(out, requestName);
    await putRequestOnRelease({ ghCommand, repo, tag, bytes: requestBytes, stage });
    await writeAtomic(requestFile, requestBytes);
    return { status: 'FLEET_ACCEPTANCE_REQUEST_WRITTEN', version, request: requestFile, directory: out,
      kitFrom: kitFromRelease || template ? 'release' : held ? 'staged' : 'fixture',
      ...(template ? { templateVersion: template.version } : {}),
      ...(deliveryPreflight ? { deliveryPreflight } : {}),
      firstInstallKitSha256: request.firstInstallKitSha256, ciSourceManifestSha256: request.ciSourceManifestSha256, images: attached.images,
      requestSha256, ...(migrationAdmission && { migrationAdmission: { commit: s.commit, ...migrationAdmission } }),
      ...(typeof migrationAdmission?.migrationReceiptRef === 'string' ? { migrationReceiptRef: migrationAdmission.migrationReceiptRef } : {}) };
  } finally {
    await fs.rm(stage, { recursive: true, force: true });
  }
}

// A candidate drill's receipt for this acceptance (blocking 4): one of DRILL_PASS_CONCLUSIONS, candidate true, and the three hashes of this
// acceptance; the drill cell (its conclusion and the receipt's sha256), or refused.
async function drillCellOf(file, a, readFile) {
  let bytes, r;
  try { bytes = await readFile(file); r = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, '')); } catch (e) {
    if (e?.code === 'FLEET_ACCEPTANCE_DEADLINE') throw e;
    fail('SEAL_DRILL_RECEIPT_REFUSED', 'not a JSON file');
  }
  check(r?.contract === DRILL_RECEIPT_CONTRACT && r.version === a.version, 'SEAL_DRILL_RECEIPT_REFUSED', { contract: r?.contract ?? null, version: r?.version ?? null });
  check(DRILL_PASS_CONCLUSIONS.includes(r.conclusion), 'SEAL_DRILL_RECEIPT_NOT_PASS', { conclusion: r.conclusion ?? null, pass: DRILL_PASS_CONCLUSIONS });
  check(r.candidate === true, 'SEAL_DRILL_RECEIPT_NOT_A_CANDIDATE', { candidate: r.candidate ?? null });
  const mine = { tarSha256: a.archive_sha256, ciSourceManifestSha256: a.ciSourceManifestSha256, firstInstallKitSha256: a.firstInstallKitSha256 };
  const theirs = Object.fromEntries(Object.keys(mine).map(k => [k, r[k] ?? null]));
  check(Object.keys(mine).every(k => theirs[k] === mine[k]), 'SEAL_DRILL_RECEIPT_NOT_THIS_PACKAGE', { receipt: theirs, acceptance: mine });
  return `${r.conclusion} receipt ${sha(bytes)}`;
}

// Only a package built from a commit already on main can be accepted (Fable renew-key ruling, supplement "one round exposes every error" (3)):
// branch candidates may be built, released, prepared and drilled to probe; seal is where they stop. Asked of GitHub, not of a local clone that
// may not have fetched: compare main...<commit> is "identical" or "behind" exactly when the commit is main's or one of its ancestors. An
// answer that cannot be read refuses as well, but only after runRetried has asked again for its whole budget (r3).
// `supersede` (the workflow mode, PLAN-51776de0 PR-B): an exact check that finds main already ahead of the commit (status behind: the commit is
// an ancestor of the tip) returns 'superseded' instead of refusing; the later push of the same chain publishes. ahead and diverged still refuse.
async function checkCommitOnMain(ghCommand, repo, commit, { exact = false, supersede = false } = {}) {
  const r = await gh(ghCommand, ['api', `repos/${repo}/compare/main...${commit}`], undefined, { step: 'compare-main' });
  let status = null;
  try { status = r.status === 0 ? JSON.parse(r.stdout).status : null; } catch { status = null; }
  check(typeof status === 'string' && ['identical', 'behind', 'ahead', 'diverged'].includes(status), 'SEAL_MAIN_UNREADABLE', { commit, exit: r.status, stderr: r.stderr });
  if (exact) {
    check(status === 'identical' || (supersede && status === 'behind'), 'FLEET_RELEASE_MAIN_CHANGED', { commit, status });
    return status === 'behind' ? 'superseded' : 'identical';
  }
  check(status === 'identical' || status === 'behind', 'SEAL_COMMIT_NOT_ON_MAIN', { commit, status });
  return status;
}

// The acceptance request on the Release (prepare's step 6, seal's last check before the door): its bytes there, or null when it has none.
// every top-level field of the request that differs from the Release's request, all at once (null: none on the Release; []: only the
// bytes differ; the Release's not JSON: its fields are those of an empty object)
function requestFieldsDiffering(releaseBytes, request) {
  if (releaseBytes === null) return null;
  let there = {};
  try { there = JSON.parse(releaseBytes.toString('utf8').replace(/^\uFEFF/, '')) ?? {}; } catch { there = {}; }
  if (typeof there !== 'object' || Array.isArray(there)) there = {};
  return [...new Set([...Object.keys(there), ...Object.keys(request)])].sort()
    .filter(key => JSON.stringify(there[key]) !== JSON.stringify(request[key]));
}
async function requestOnRelease({ ghCommand, repo, tag, stage }) {
  const name = `${tag}.acceptance-request.json`;
  if (!(await viewRelease(ghCommand, repo, tag)).assets.some(x => x.name === name)) return null;
  return fs.readFile(await downloadAsset(ghCommand, repo, tag, name, stage));
}
// prepare's step 6: the request goes up as a Release asset (never --clobber). The same bytes there are kept; other bytes are refused and never
// replaced (the door may already have opened a request on them); read back whole.
async function putRequestOnRelease({ ghCommand, repo, tag, bytes, stage }) {
  const name = `${tag}.acceptance-request.json`;
  const there = await requestOnRelease({ ghCommand, repo, tag, stage });
  if (there !== null) {
    check(there.equals(bytes), 'PREPARE_REQUEST_ON_RELEASE_DIFFERENT', { asset: name, release: sha(there), this: sha(bytes),
      note: 'the Release holds another acceptance request of this version; it is never replaced: build a new version' });
    return;
  }
  const dir = await fs.mkdtemp(path.join(stage, 'request-'));
  const file = path.join(dir, name);
  await fs.writeFile(file, bytes, { flag: 'wx' });
  const up = await uploadReleaseAsset({ ghCommand, repo, tag, file, bytes, differentCode: 'PREPARE_REQUEST_ON_RELEASE_DIFFERENT' });
  check(up.status === 0, 'PUBLISH_GH_RELEASE_UPLOAD_FAILED', { asset: name, stderr: up.stderr });
  const back = await requestOnRelease({ ghCommand, repo, tag, stage });
  check(back !== null && back.equals(bytes), 'PUBLISH_RELEASE_ASSET_MISSING', name);
}

// How seal reads the door (PLAN-accept-auto-seal-20261125 2.3; PLAN-accept-binding-20261125 section 3). --wait <minutes>: read again after
// 30 s, 60 s, then every 120 s, never past the wait nor past the request's expiry. A request seal opened: read every OPEN_STEP_MS for its
// link, up to OPEN_WAIT_MS after the run was dispatched, whatever the wait (the wait is for the Owner, this for the workflow: its
// fleet-accept job times out after 10 minutes, plus 5 for its queue; PLAN-accept-align-open-20261125 2.2). A read that fails: again after
// READ_RETRY_MS while there is time. An accepted_at at most CLOCK_SKEW_MAX_MS after this machine's clock: waited out once.
export const WAIT_STEPS_MS = Object.freeze([30_000, 60_000, 120_000]);
// 确认请求开出后通知是否已到的两行告知（PLAN-owner-confirm-notify-20261205 2.4）：读到第一次送达时间时再报一次，开出满 5 分钟仍为空
// 报一次。只告知：不改结果、不改退出码、不挡发布。
export const OWNER_NOTIFY_GRACE_MS = 5 * 60_000;
export const OWNER_NOTIFIED = 'FLEET_ACCEPTANCE_OWNER_NOTIFIED';
export const OWNER_NOT_NOTIFIED = 'FLEET_ACCEPTANCE_OWNER_NOT_NOTIFIED';
export const WAIT_MAX_MINUTES = 1440;
export const OPEN_WAIT_MS = 15 * 60_000;
export const OPEN_COMMAND_MS = 20 * 60_000;
export const CONFIRM_WAIT_MS = 45 * 60_000;
const CONFIRM_READBACK_MS = 30_000;
// Leave one minute inside the parent deadline for sealing, output and cleanup.
const OPEN_RESERVE_MS = 60_000;
const OPEN_OUTPUT_MS = 5_000;
export const OPEN_STEP_MS = 15_000;
export const READ_RETRY_MS = 30_000;
export const CLOCK_SKEW_MAX_MS = 120_000;
export const SEAL_UNREADABLE = 'FLEET_ACCEPTANCE_UNREADABLE';
export const READ_ACCEPTANCE_AGAIN = 'the final answer could not be read; run the same command again to read the door before opening any request';
// what seal opens a request on: none, or one that ran out; never rejected, the Owner's final answer (the door never opens it again)
const NOT_OPEN = ['none', 'expired'];
// Refusals that stop accept.mjs immediately (including a permanent door refusal or exhausted command budget). Other errors can
// be retried before dispatch or an observed request, within the same command and staging directory.
export const SEAL_INPUT_ERRORS = Object.freeze(['USAGE', 'REQUEST_REFUSED', 'REQUEST_FILE_NAME_REFUSED', 'PUBLISH_REPO_REFUSED', 'ACCEPTANCE_NOT_THIS_REPOSITORY',
  'ACCEPTANCE_REFUSED', 'ACCEPTANCE_IS_THE_DRILLS_STAND_IN', 'ACCEPTANCE_NOT_THIS_RELEASE',
  'SEAL_ANOTHER_ACCEPTANCE_IN_DIRECTORY', 'SEAL_REQUEST_REFUSED', 'SEAL_DRILL_RECEIPT_REFUSED', 'SEAL_DRILL_RECEIPT_NOT_A_CANDIDATE', 'SEAL_DRILL_RECEIPT_NOT_PASS',
  'SEAL_DRILL_RECEIPT_NOT_THIS_PACKAGE', 'ACCEPT_RESOURCE_REFUSED', 'ACCEPT_DOOR_NOT_CONFIGURED',
  'ACCEPT_DOOR_VERSION_ALREADY_ACCEPTED', 'ACCEPT_DOOR_REFUSED', 'ACCEPT_DOOR_ANSWER_REFUSED', 'FLEET_ACCEPTANCE_DEADLINE',
  'FLEET_DELIVERY_PREFLIGHT_REFUSED', 'FLEET_DELIVERY_SEAL_NOT_CONFIRMED']);

// The second half of an acceptance (see the head of this file). `deps` is for tests only (a stand-in for the archive's source-hash, the door's
// anonymous read, the clock and the sleep of --wait); the command line cannot reach it and reads the door with the repository's public
// configuration (accept-door.mjs statusReader); the request is opened with this file's gh.
export async function seal(options) {
  // the Decision record has no way in (PLAN 2.2): given, it is USAGE, before anything is read or asked
  check(!Object.hasOwn(options ?? {}, 'decisionRecord'), 'USAGE', { note: 'the acceptance is the Owner\'s fleet.accept Grant: seal asks the door, no Decision record goes in' });
  const { request, expectedRequestSha256, drillReceipt = null, repo = DEFAULT_REPO, ghCommand = ['gh'], now = Date.now(), wait = 0,
    deadline, waitDeadline, openOnly = false, packageDir, onPending, onNotice, deps = {} } = options ?? {};
  check(REPO.test(repo ?? ''), 'PUBLISH_REPO_REFUSED');
  check(wait === 0 || (Number.isInteger(wait) && wait >= 1 && wait <= WAIT_MAX_MINUTES), 'USAGE', { wait });
  const readStatus = deps.readStatus ?? statusReader();
  const clock = deps.clock ?? Date.now, sleep = deps.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const started = clock(), nowAt = () => now + (clock() - started);
  let end = deadline ?? started + (wait === 0 ? OPEN_COMMAND_MS : WAIT_MAX_MINUTES * 60_000);
  const until = waitDeadline ?? started + wait * 60_000;
  const boundedOpen = openOnly || (deadline === undefined && wait === 0);
  const remaining = limit => {
    const left = limit - clock();
    check(left > 0, 'FLEET_ACCEPTANCE_DEADLINE', 'the acceptance command ran out of time');
    return left;
  };
  const boundedGh = limit => Object.assign(async (args, timeout) => {
    // one attempt here: the retries are those of the one executor that calls this wrapper (gh() -> runRetried, PLAN-9a53e7c8 §3.1); a
    // second loop inside it would wait with seal's own (real) sleep and send a dispatch or an upload again without reconciling it (§3.2)
    const result = await gh(ghCommand, args, Math.min(timeout ?? Infinity, remaining(limit)),
      { remaining: () => remaining(limit), sleep, attempts: 1 });
    remaining(limit);
    return result;
    // A test's fake waits (`ghCommand.retry`) stay the executor's injection through this wrapper too (PLAN-9a53e7c8 §3.1): without this the
    // seal and preflight paths fall back to the caller's real sleep and a case that keeps failing would wait out the budget for real.
  }, { releaseLimits: { remaining: () => remaining(limit), sleep }, ...(ghCommand?.retry ? { retry: ghCommand.retry } : {}) });
  const boundedRead = limit => async file => {
    const signal = AbortSignal.timeout(remaining(limit));
    try {
      const bytes = await fs.readFile(file, { signal });
      remaining(limit);
      return bytes;
    } catch (e) {
      if (signal.aborted) fail('FLEET_ACCEPTANCE_DEADLINE', 'file read timed out');
      throw e;
    }
  };
  const readInput = file => boundedRead(boundedOpen ? end - OPEN_WAIT_MS - OPEN_RESERVE_MS : end)(file);
  let requestBytes, r;
  try { requestBytes = await readInput(request); r = JSON.parse(requestBytes.toString('utf8').replace(/^\uFEFF/, '')); } catch (e) {
    if (e?.code === 'FLEET_ACCEPTANCE_DEADLINE') throw e;
    fail('REQUEST_REFUSED', 'not a JSON file');
  }
  readRequest(r);
  const stagedRelease = versionOrderOf(r.version) >= STAGED_PREFLIGHT_VERSION;
  const preflightEnd = boundedOpen ? end - OPEN_WAIT_MS - OPEN_RESERVE_MS : end;
  let sealEnd = boundedOpen ? end - OPEN_OUTPUT_MS : end;
  check(expectedRequestSha256 === undefined || sha(requestBytes) === expectedRequestSha256, 'SEAL_REQUEST_NOT_ON_RELEASE');
  const tag = tagOf(r.version);
  check(path.basename(request) === `${tag}.acceptance-request.json`, 'REQUEST_FILE_NAME_REFUSED', path.basename(request));
  check(r.repository === repo, 'ACCEPTANCE_NOT_THIS_REPOSITORY', r.repository);
  // everything seal refuses on its own is refused before the Owner is asked: the acceptance the request becomes (its fleetRefs naming the
  // drill's stand-in; the contract every node reads, as prepare holds it), the drill receipt (its three hashes are the request's), the index
  // row, the commit on main, the request against the Release and the request asset the workflow reads
  check(!namesDrillReserved({ fleetRefs: r.fleetRefs }), 'ACCEPTANCE_IS_THE_DRILLS_STAND_IN', { note: 'the request\'s fleetRefs name the drill\'s stand-in' });
  try { validateAcceptance(acceptanceOf(r, DRILL_RESERVED), now); } catch (e) { fail('SEAL_REQUEST_REFUSED', e?.detail ?? e?.code ?? String(e)); }
  const drill = drillReceipt === null ? NOT_DRILLED : await drillCellOf(drillReceipt, r, readInput);
  const final = path.join(path.dirname(request), `${tag}.acceptance.json`);
  const preflightGh = boundedGh(preflightEnd);
  await checkCommitOnMain(preflightGh, repo, r.commit);
  if (versionOrderOf(r.version) !== null) {
    const claim = claimOf({ ...r, release_tag: tag });
    const tags = deps.versionTags ?? githubVersionTags(preflightGh, repo);
    check(sameClaim(await tags.read(tag), claim), 'PUBLISH_VERSION_CONFLICT', tag);
  }
  // the file goes up from a directory of its own; it is written next to the request only after the Release holds it
  const stage = packageDir ?? await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-seal-'));
  let ownsStage = packageDir === undefined;
  const clearStage = async () => {
    if (!ownsStage) return;
    ownsStage = false;
    await fs.rm(stage, { recursive: true, force: true });
  };
  let noRetry = false;
  try {
    await checkRequestOnRelease({ ghCommand: preflightGh, repo, request: r, stage, kit: true, tar: false, deps, now });
    const requestSha256 = sha(requestBytes);
    const onRelease = await requestOnRelease({ ghCommand: preflightGh, repo, tag, stage });
    check(onRelease !== null && onRelease.equals(requestBytes), 'SEAL_REQUEST_NOT_ON_RELEASE', { asset: `${tag}.acceptance-request.json`,
      release: onRelease === null ? null : sha(onRelease), request: requestSha256, fields: requestFieldsDiffering(onRelease, r),
      note: 'the release workflow reads the request from the Release: run the same prepare again' });
    const candidate = deliverySubject(r, requestSha256);
    const guarded = versionOrderOf(r.version) >= 25;
    const durable = candidateDirectory(path.dirname(request), tag);
    const workflow = limit => deps.fleetWorkflow ?? deliveryWorkflowClient({ runGh: boundedGh(limit), sleep });
    // the Owner's acceptance: one fleet.accept Grant on this request (accept-door.mjs), read anonymously; opened once when the door has none open
    const resource = acceptResourceOf({ repository: r.repository, version: r.version, archiveSha256: r.archive_sha256, requestSha256 });
    let answer = null, openedAt = null, seenOpen = false, skewWaited = false, waitStep = 0, readFailure = null, dispatchFailure = null, runId, dispatchId;
    let notifiedAt = null, notifyMissed = false, notifySince = null;
    const unreadable = () => ({ status: SEAL_UNREADABLE, code: SEAL_UNREADABLE, version: r.version, resource, next: READ_ACCEPTANCE_AGAIN });
    const openUntil = () => Math.min(sealEnd, openedAt + OPEN_WAIT_MS);
    const pendingUntil = () => Math.min(end, until, Date.parse(answer.expiresAt));
    const pause = async (step, limit) => {
      const left = limit - clock();
      if (left > 0) await sleep(Math.min(step, left > 1000 ? left - 1000 : left));
    };
    for (;;) {
      const opening = openedAt !== null && !seenOpen;
      const readEnd = opening ? openUntil() : answer?.kind === 'pending' ? pendingUntil()
        : skewWaited ? sealEnd : Math.min(preflightEnd, until > clock() ? until : end);
      if (readEnd <= clock()) {
        if (opening || answer?.kind === 'pending') break;
        if (readFailure) throw readFailure;
        remaining(readEnd);
      }
      let a, status;
      try {
        status = await readStatus(resource, { timeoutMs: remaining(readEnd) });
        a = readAnswer(status, { resource, requestSha256 });
        if (clock() > readEnd) { readFailure = { code: 'ACCEPT_DOOR_UNAVAILABLE' }; break; }
      } catch (e) {
        if (e?.code !== 'ACCEPT_DOOR_UNAVAILABLE') throw e;
        readFailure = e;
        if (!opening && answer?.kind !== 'pending' && (openOnly || until <= clock())) throw e;
        await pause(READ_RETRY_MS, readEnd);
        if (clock() >= readEnd && !opening && answer?.kind !== 'pending') throw e;
        continue;
      }
      readFailure = null;
      answer = a;
      if (a.kind === 'accepted') {
        noRetry = true;
        // the door's time is the server's: a few seconds ahead of this machine is waited out once, further ahead refused
        const ahead = a.acceptedAtMs - nowAt();
        if (ahead <= 0) break;
        check(ahead <= CLOCK_SKEW_MAX_MS && !skewWaited, 'ACCEPT_DOOR_ANSWER_REFUSED', { status: 'accepted', acceptedAt: a.acceptedAt, aheadMs: ahead,
          note: 'accepted_at is after this machine\'s clock' });
        skewWaited = true;
        await sleep(Math.min(ahead + 1000, remaining(sealEnd)));
        continue;
      }
      if (a.kind === 'pending') {
        noRetry = true;
        const valid = Date.parse(a.expiresAt) > clock();
        if (!seenOpen && valid) onPending?.({ confirmUrl: a.confirmUrl, expiresAt: a.expiresAt, resource });
        notifySince ??= openedAt ?? clock();
        seenOpen = true;
        // 通知已到：第一次读到送达时间时再报一次 WAITING_OWNER，并写一行 OWNER_NOTIFIED；一直没到：开出满 5 分钟写一次 NOT_NOTIFIED。
        if (a.ownerNotifiedAt) {
          if (notifiedAt === null) {
            notifiedAt = a.ownerNotifiedAt;
            onPending?.({ confirmUrl: a.confirmUrl, expiresAt: a.expiresAt, resource, ownerNotifiedAt: a.ownerNotifiedAt });
            onNotice?.({ status: OWNER_NOTIFIED, version: r.version, resource, ownerNotifiedAt: a.ownerNotifiedAt });
          }
        } else if (notifiedAt === null && !notifyMissed && clock() - notifySince >= OWNER_NOTIFY_GRACE_MS) {
          notifyMissed = true;
          onNotice?.({ status: OWNER_NOT_NOTIFIED, version: r.version, resource, waitedMs: clock() - notifySince });
        }
        await pause(WAIT_STEPS_MS[Math.min(waitStep++, WAIT_STEPS_MS.length - 1)], pendingUntil());
        continue;
      }
      // rejected: the Owner's final answer, whenever it is read; nothing is opened again
      if (a.kind === 'rejected') break;
      // none or expired: the end of a request this seal saw open; otherwise no request is open, so it is opened, once
      if (seenOpen) {
        check(a.kind !== 'none', 'ACCEPT_DOOR_ANSWER_REFUSED', { status: 'none', note: 'the door forgot a request it had open' });
        break;
      }
      if (openedAt === null) {
        // An expired request has its own id, so renewal never replays the
        // initial dispatch or a possibly in-flight renewal of that request.
        const epoch = a.kind === 'expired' && UUID.test(status.request_id ?? '') ? status.request_id : a.kind;
        const subject = { repository: r.repository, version: r.version, requestSha256 };
        const { prior, next: marker } = stagedRelease ? await priorOpenAttempt(durable, subject, epoch, clock) : {};
        const mayRetry = prior?.runId && await openRunFailed({ runGh: preflightGh, repository: r.repository, runId: prior.runId });
        // 派出结果不明（槽位有键、无运行号）：先按键查回（§4.2）。查到就认领这个运行号；查不到就当作没派出，允许重派。
        const claimed = stagedRelease && prior && !prior.runId && isDispatchKey(prior.key)
          ? await findRunByKey({ runGh: preflightGh, repository: r.repository, workflow: RELEASE_WORKFLOW, key: prior.key }) : null;
        const unresolved = Boolean(stagedRelease && prior && !prior.runId && isDispatchKey(prior.key) && claimed === null);
        if (claimed && prior.dispatchId) {
          await writeAtomic(path.join(durable, prior.dispatchId + '.json'), JSON.stringify({ ...prior, runId: claimed }));
        }
        if (mayRetry || (stagedRelease && (!prior || unresolved))) {
          const current = await readStatus(resource, { timeoutMs: remaining(preflightEnd) });
          const latest = readAnswer(current, { resource, requestSha256 });
          if (latest.kind !== a.kind || current.request_id !== status.request_id) continue;
        }
        openedAt = prior?.at ?? clock();
        runId = prior?.runId ?? claimed ?? undefined;
        dispatchId = prior?.dispatchId;
        let dispatch = !prior || mayRetry || unresolved;
        noRetry = true;
        // 派出前先把运行键落进槽位：派出结果不明时，之后每次运行都按键查回，不再只能手删文件。
        // 槽位里已有键、只是还没拿到运行号（unresolved）时用同一个键重派（§4.2 第 4 步）：这样下一次运行
        // 仍能认出“其实已经建好”的那个运行，而不是在并发组里多排一个。
        const dispatchKey = dispatch
          ? (prior && !prior.runId && isDispatchKey(prior.key) ? prior.key : randomUUID())
          : undefined;
        const state = { ...subject, epoch, at: clock(), dispatchId: marker && path.basename(marker, '.json'),
          ...(dispatchKey ? { key: dispatchKey } : {}) };
        if (dispatch && marker) {
          // Claim this slot before POST; a missing response leaves the slot unresolved.
          remaining(preflightEnd);
          try { await fs.writeFile(marker, JSON.stringify(state), { flag: 'wx' }); }
          catch (error) { if (error.code !== 'EEXIST') throw error; dispatch = false; }
        }
        if (dispatch) {
          openedAt = state.at;
          dispatchId = state.dispatchId;
          runId = undefined;
          remaining(preflightEnd);
          try {
            const opened = await (deps.workflow?.open ?? openRequest)({ runGh: preflightGh, sleep, now: clock, repository: subject.repository,
              version: subject.version, requestSha256: subject.requestSha256, key: dispatchKey });
            if (opened.runId) {
              runId = opened.runId;
              if (marker) await writeAtomic(marker, JSON.stringify({ ...state, runId }));
            }
          } catch (e) {
            // An explicit refusal is final for this attempt. A lost response may still have queued the run.
            // 403 只在措辞不是限流时才算明确拒绝（§4.1）：限流的 403 是“这次读失败”，槽位留着、下一次按键重派。
            const refused = e?.code === 'ACCEPT_DOOR_OPEN_FAILED' && refusedNow(e.detail?.stderr);
            if (refused && marker) await fs.unlink(marker);
            if (refused || !['ACCEPT_DOOR_OPEN_FAILED', 'FLEET_ACCEPTANCE_DEADLINE'].includes(e?.code)) throw e;
            dispatchFailure = e.code;
          }
          if (!marker) openedAt = clock();
        }
      }
      const left = openUntil() - clock();
      if (left <= 0) break;
      await pause(OPEN_STEP_MS, openUntil());
    }
    if (answer === null) return unreadable();
    if (answer.kind === 'pending') {
      await clearStage();
      if (readFailure || Date.parse(answer.expiresAt) <= clock()) return unreadable();
      return { status: 'FLEET_ACCEPTANCE_WAITING_OWNER', version: r.version, opened: true, confirmUrl: answer.confirmUrl, expiresAt: answer.expiresAt, resource,
        next: 'the Owner approves on confirmUrl; then the same seal again (--wait <minutes> waits for it)' };
    }
    if (NOT_OPEN.includes(answer.kind) && !seenOpen) {
      // The gate has no request. Without a verified terminal failure the journal prevents another dispatch.
      return { status: 'FLEET_ACCEPTANCE_NOT_OPENED', version: r.version, resource, dispatchedAt: new Date(now + (openedAt - started)).toISOString(), waitedMs: clock() - openedAt,
        ...(dispatchFailure ? { dispatchFailure } : {}), ...(dispatchId ? { dispatchId } : {}), ...(runId ? { runId } : {}),
        next: !stagedRelease || runId
          ? 'the release workflow (mode fleet-accept) did not open the request: check the dispatched run, fix the failure, then run the same command again'
          : 'the exact dispatch result is unknown: run the same command again to read the acceptance door' };
    }
    if (answer.kind !== 'accepted') {
      return { status: 'FLEET_ACCEPTANCE_REJECTED', version: r.version, answer: answer.kind, resource,
        next: answer.kind === 'expired' ? 'the request ran out: the same seal again opens a new one'
          : 'the Owner rejected this candidate, which is final (never asked again); nothing was written: to accept, publish a new version' };
    }
    // the candidate whose bytes the door sealed (the sealed hash names them); a new seal writes whimwren
    const candidates = acceptanceCandidatesOf(r, { decision: answer.grantId, receipt: answer.receiptId, acceptedAt: answer.acceptedAt });
    const a = candidates.find(c => answer.sealedAcceptanceSha256 != null && sha(acceptanceBytes(c)) === answer.sealedAcceptanceSha256) ?? candidates[0];
    check(!namesDrillReserved(a), 'ACCEPTANCE_IS_THE_DRILLS_STAND_IN', { grant: answer.grantId, receipt: answer.receiptId });
    try { validateAcceptance(a, nowAt()); } catch (e) { fail('ACCEPTANCE_REFUSED', e?.detail ?? e?.code ?? String(e)); }
    const bytes = acceptanceBytes(a);
    const there = await readOrNull(final);
    check(there === null || there.equals(bytes), 'SEAL_ANOTHER_ACCEPTANCE_IN_DIRECTORY', final);
    const acceptanceSha256 = sha(bytes);
    check(!guarded || answer.sealedAcceptanceSha256 == null || answer.sealedAcceptanceSha256 === acceptanceSha256,
      'FLEET_DELIVERY_SEAL_NOT_CONFIRMED', 'the acceptance door sealed different bytes');
    const alreadySealed = guarded && answer.sealedAcceptanceSha256 === acceptanceSha256;
    if (stagedRelease && !alreadySealed && deadline === undefined) {
      // A queued confirmation run and the final readback have their own budgets.
      sealEnd = Math.max(sealEnd, clock() + CONFIRM_WAIT_MS + CONFIRM_READBACK_MS + OPEN_OUTPUT_MS);
    }
    const staged = path.join(stage, 'up', `${tag}.acceptance.json`);
    remaining(sealEnd);
    await fs.mkdir(path.dirname(staged));
    await fs.writeFile(staged, bytes, { flag: 'wx' });
    const confirmUploaded = guarded && !alreadySealed ? async () => {
      const details = { grantId: answer.grantId, receiptId: answer.receiptId, acceptanceSha256 };
      const confirmEnd = Math.min(sealEnd - CONFIRM_READBACK_MS, clock() + CONFIRM_WAIT_MS);
      const marker = stagedRelease ? path.join(durable, `confirm-${acceptanceSha256}`) : null;
      const dispatch = await beginDispatch(marker, clock);
      let runId = dispatch.runId, key = dispatch.key, terminalFailure = false, reason = 'FLEET_CONFIRM_DISPATCH_UNRESOLVED', annotation = null;
      // marker 有键无运行号：派出结果不明。先按键查回（§4.2）；查到就认领，查不到就当作没派出，重新派——不再只能手删 marker。
      if (!dispatch.fresh && runId === undefined && isDispatchKey(key)) {
        const claimed = await findRunByKey({ runGh: preflightGh, repository: repo, workflow: RELEASE_WORKFLOW, key });
        if (claimed) {
          runId = claimed;
          if (marker) await writeAtomic(marker, JSON.stringify({ at: dispatch.at, key, runId }));
        }
      }
      const redispatch = dispatch.fresh || (runId === undefined && isDispatchKey(key));
      if (redispatch) {
        try {
          const confirmed = await workflow(confirmEnd)('confirm', candidate, details, {
            signal: AbortSignal.timeout(remaining(confirmEnd)),
            ...(isDispatchKey(key) ? { key } : {}),
            onIntent: async intentKey => {
              key = intentKey;
              if (marker) await writeAtomic(marker, JSON.stringify({ at: dispatch.at, key: intentKey }));
            },
            onDispatch: async id => {
              runId = id;
              if (marker) await writeAtomic(marker, JSON.stringify({ at: dispatch.at, key, runId }));
            },
          });
          check(confirmed?.status === 'sealed' && Object.entries(details).every(([key, value]) => confirmed[key] === value),
            'FLEET_DELIVERY_SEAL_NOT_CONFIRMED', details);
          return;
        } catch (error) {
          terminalFailure = runId === undefined && error.workflowCompleted === true;
          reason = error?.code ?? error?.message;
        }
      }
      if (runId !== undefined) {
        try {
          const runCheckEnd = Math.min(sealEnd - 10_000, clock() + 10_000);
          terminalFailure = await openRunFailed({ runGh: boundedGh(runCheckEnd), repository: repo, runId });
        } catch (error) { reason = error?.code ?? error?.message; }
      }
      // 53326f79：运行终态失败时 reason 不再停在 UNRESOLVED，并把失败 job 的 error 级注解放进 detail；注解读不到只是不做。
      if (terminalFailure && runId !== undefined) {
        reason = 'FLEET_CONFIRM_RUN_FAILED';
        // 53326f79 审查第 3b 条：注解读取单独定界——不占 readback 预算，open 模式过预检界限后也读得到；
        // 读不到只是不做，不改判定。
        try {
          annotation = await runFailureAnnotations({ runGh: boundedGh(Math.min(sealEnd - CONFIRM_READBACK_MS, clock() + 10_000)), repository: repo, runId });
        } catch { /* 注解只是补充说明，读不到就不做。 */ }
      }
      if (!stagedRelease) fail('FLEET_DELIVERY_SEAL_NOT_CONFIRMED', { ...details, reason, ...(annotation ? { annotation } : {}) });
      // An unreadable reply can follow a committed seal. Reconcile the exact request before any index update or redispatch.
      const back = await Promise.resolve().then(() => readStatus(resource, { timeoutMs: remaining(sealEnd) }))
        .then(value => readAnswer(value, { resource, requestSha256 })).catch(() => null);
      const sameGrant = back?.kind === 'accepted' && back.grantId === details.grantId && back.receiptId === details.receiptId &&
        back.acceptedAt === answer.acceptedAt;
      if (sameGrant && terminalFailure && back.sealedAcceptanceSha256 == null) await fs.unlink(marker);
      check(sameGrant && back.sealedAcceptanceSha256 === acceptanceSha256,
        'FLEET_DELIVERY_SEAL_NOT_CONFIRMED', { ...details, reason, ...(runId ? { runId } : {}), ...(annotation ? { annotation } : {}) });
    } : null;
    const attached = await attachAcceptance({ version: r.version, acceptance: staged, repo, drill,
      confirmUploaded: stagedRelease ? confirmUploaded : null,
      ghCommand: boundedGh(sealEnd), checkTime: () => remaining(sealEnd), readFile: boundedRead(sealEnd) });
    if (!stagedRelease) await confirmUploaded?.();
    remaining(sealEnd);
    if (there === null) await writeAtomic(final, bytes);
    if (packageDir) {
      await fs.writeFile(path.join(stage, `${tag}.acceptance.json`), bytes, { flag: 'wx' });
      await fs.writeFile(path.join(stage, 'SHA256SUMS'), sumsText([[`${tag}.tar`, r.archive_sha256]]), { flag: 'wx' });
    }
    return { ...attached, status: 'FLEET_ACCEPTANCE_SEALED', acceptance: final, grantId: answer.grantId, receiptId: answer.receiptId,
      ...(guarded ? { acceptanceSha256 } : {}),
      ...(packageDir ? { packageDir } : {}) };
  } catch (error) {
    if (noRetry) error.noSealRetry = true;
    throw error;
  } finally {
    await clearStage();
  }
}

// The command line's exit code of a seal or prepare that answered: non-zero only for an Owner's rejection, an expired request or a request
// the workflow did not open (a refusal throws and exits 1 as well); waiting for the Owner is not a failure.
export const exitCodeOf = r => (['FLEET_ACCEPTANCE_REJECTED', 'FLEET_ACCEPTANCE_NOT_OPENED', SEAL_UNREADABLE].includes(r?.status) ? 1 : 0);
// The workflow mode's exit code (PLAN-51776de0 PR-B), the one place the rule is written: the job never waits for the Owner, so only a sealed
// package or a push that yielded to a later one is success; every other end (waiting for the Owner, attached, rejected, nothing) fails the job.
export const WORKFLOW_SUCCESS = Object.freeze(['FLEET_ACCEPTANCE_SEALED', 'FLEET_RELEASE_SUPERSEDED']);
export const workflowExitCodeOf = r => (WORKFLOW_SUCCESS.includes(r?.status) ? 0 : 1);

// A completed prepare can resume against its tag, Release and acceptance door
// even when main has advanced. A new prepare still needs exact-main admission.
export async function publishCommit({ commit, dir, out, images, transportBase, prereqDirectory, repo =DEFAULT_REPO, wait = WAIT_MAX_MINUTES,
  ghCommand = ['gh'], onPending, onNotice, deps = {} }) {
  const subjectChecks = checksOf([   // 逐项报全（任务 9d29171f）
    [REPO.test(repo ?? ''), 'PUBLISH_SUBJECT_REFUSED', 'repo', repo, 'owner/name'],
    [HEX40.test(commit ?? ''), 'PUBLISH_SUBJECT_REFUSED', 'commit', commit, '40 lowercase hex'],
  ]);
  check(!subjectChecks.length, 'PUBLISH_SUBJECT_REFUSED', { checks: subjectChecks });
  check(Number.isInteger(wait) && wait >= 1 && wait <= WAIT_MAX_MINUTES, 'USAGE', { wait });
  const build = await fs.stat(dir).catch(error => { if (error.code !== 'ENOENT') throw error; return null; });
  let prepared;
  if (build) {
    const { release: { source } } = await readBuild(dir);
    check(source.commit === commit && versionOrderOf(source.version) >= STAGED_PREFLIGHT_VERSION, 'PREPARE_BUILD_NOT_THIS_COMMIT', source.commit);
    const request = path.join(out, `${source.release_tag}.acceptance-request.json`);
    const bytes = await readOrNull(request);
    if (bytes) {
      const saved = readRequest(JSON.parse(bytes));
      check(saved.archive_sha256 === source.archive_sha256 && saved.version === source.version && saved.commit === commit && saved.repository === repo,
        'PREPARE_REQUEST_ON_RELEASE_DIFFERENT', path.basename(request));
      prepared = { request, requestSha256: sha(bytes) };
    }
  }
  const clock = deps.clock ?? Date.now;
  prepared ??= await (deps.prepareCommit ?? prepareCommit)({ commit, dir, out, images, transportBase, prereqDirectory, repo, ghCommand, deps, now: clock(), requireDelivery: true });
  // main moved on before this push built anything: the later push publishes (workflow mode only; see prepareCommit)
  if (prepared.status === 'FLEET_RELEASE_SUPERSEDED') return prepared;
  // the workflow mode never waits for the Owner: the door is read once, and not approved on the spot ends as WAITING_OWNER (a failed job)
  const sealed = await (deps.seal ?? seal)({ request: prepared.request, expectedRequestSha256: prepared.requestSha256, repo, ghCommand,
    wait: deps.workflowMode ? 0 : wait, onPending, onNotice, deps, now: clock() });
  return { ...sealed, request: prepared.request, requestSha256: prepared.requestSha256,
    ...(prepared.deliveryPreflight ? { preparePreflight: prepared.deliveryPreflight } : {}),
    ...(prepared.migrationAdmission ? { migrationAdmission: prepared.migrationAdmission } : {}),
    ...(prepared.migrationReceiptRef ? { migrationReceiptRef: prepared.migrationReceiptRef } : {}) };
}

const refusalOf = e => ({ code: e?.code ?? null, ...(e?.detail !== undefined ? { detail: e.detail } : {}),
  ...(e?.code ? {} : { message: String(e?.message ?? e).slice(0, 300) }) });
const RING_PASS = Object.freeze({ status: 'PASS' });
const ringRefused = e => ({ status: 'REFUSED', ...refusalOf(e) });
const ringNotJudged = because => ({ status: 'NOT_JUDGED', because });

const PRODUCTION_RINGS = ['admission', 'previous-interfaces', 'migrations'];
// The one refusal of the production side, from its rings: the first REFUSED ring in the join's order; a ring neither PASS nor REFUSED
// with none refused still refuses (nothing unread is ever PASS); null only when all three passed.
function releaseRefusalOf({ rings, error }) {
  if (error) return error;
  const refused = PRODUCTION_RINGS.map(name => rings?.[name]).find(ring => ring?.status === 'REFUSED');
  if (refused) return refused.code ? refusal(refused.code, refused.detail) : Object.assign(refusal(null, refused.detail), { message: refused.message ?? 'null' });
  return PRODUCTION_RINGS.every(name => rings?.[name]?.status === 'PASS') ? null : refusal('FLEET_RELEASE_ADMISSION_REFUSED');
}

export async function prepareCommit({ commit, dir, out, repo = DEFAULT_REPO, ghCommand = ['gh'], deps = {}, requireDelivery = false, ...options }) {
  check(REPO.test(repo ?? ''), 'PUBLISH_REPO_REFUSED');
  check(HEX40.test(commit ?? ''), 'COMMIT_MUST_BE_40_LOWERCASE_HEX');
  const onMain = await checkCommitOnMain(ghCommand, repo, commit, { exact: true, supersede: deps.workflowMode === true });
  if (onMain === 'superseded') return { status: 'FLEET_RELEASE_SUPERSEDED', commit, note: 'main has moved past this commit: the later push publishes' };
  // The production reconcile (release admission, the preflight run, the migrations production lacks, all inside reconcileFleetRelease in
  // their order) depends only on the repository and this exact main commit: it starts here and runs beside the build and prepare's steps
  // 0-3, and prepare's step 4 joins it before any tag, Release or index write, as before (468e0afd A1). Either side failing waits for the
  // other to settle (a migration run is never left running unreported) and both are reported at once. The one difference: a local staging
  // failure may now come after a migration reached production; what it applies depends only on this merged, green main commit, and the
  // next publish reconciles the same way.
  // reconcileFleetRelease judges every production ring itself and returns them ({ rings, evidence }); the join only reads them. The one
  // switch that may say "admitted, so all three PASS" is deps.admitRelease (ruling 6). A throw is no judged outcome (an admitRelease
  // refusal, or a defect): it is the admission ring's refusal with the other two unjudged, never PASS.
  const reconciled = (async () => {
    if (deps.admitRelease) {
      const evidence = await admitFleetRelease({ repository: repo, commit, admit: deps.admitRelease });
      return { rings: { admission: RING_PASS, 'previous-interfaces': RING_PASS, migrations: RING_PASS }, evidence };
    }
    return reconcileFleetRelease(deps.release ?? fleetReleaseWorkflow({
      repository: repo, commit, runGh: (args, timeout) => gh(ghCommand, args, timeout),
    }));
  })().catch(error => ({ rings: { admission: ringRefused(error), 'previous-interfaces': ringNotJudged('admission'),
    migrations: ringNotJudged('admission') }, evidence: null, error }))
    .then(outcome => ({ rings: outcome.rings, evidence: outcome.evidence, error: releaseRefusalOf(outcome) }));   // never rejects
  // The registry (step 4) is judged once per prepare: at step 4, or at the join below when another ring refused first.
  let order = null, localPassed = false, staged = null, registry = null;
  let versionInfo = null;   // 前缀读取结果（任务 b886f783 PR-D）：只在清单处于时间串阶段且本次要构建时才有
  const judgeRegistry = args => (registry ??= preflightStaged(args).then(value => ({ value }), error => ({ error })));
  const join = {
    staged: value => { staged = value; },
    registry: async args => {
      const { value, error } = await judgeRegistry(args);
      if (error) throw error;
      return value;
    },
  };
  try {
    const versionTags = deps.versionTags ?? githubVersionTags(ghCommand, repo);
    const existing = await fs.stat(dir).catch(error => { if (error.code !== 'ENOENT') throw error; return null; });
    if (!existing) {
      // 只在清单已处于时间串阶段才读前缀（任务 b886f783 PR-D）：读失败一律退 g，绝不抛；编号段发布不多这一次网络读。
      const inventory = await packageInventory(versionTags);
      const versionPrefix = inventory.stamped ? await (deps.versionPrefix ?? versionPrefixReader)() : null;
      versionInfo = versionPrefix;
      const version = await allocatePackageVersion(versionTags, { now: deps.clock ?? Date.now, prefix: versionPrefix?.prefix ?? 'g',
        ...(deps.isAncestor ? { isAncestor: deps.isAncestor } : {}) });
      await fs.mkdir(path.dirname(dir), { recursive: true });
      const scratch = await fs.mkdtemp(path.join(path.dirname(dir), '.fleet-build-'));
      const built = path.join(scratch, 'build');
      try {
        await (deps.buildUniversal ?? buildUniversal)({ repo: checkout, commit, version, out: built });
        await fs.rename(built, dir);
      } finally {
        await fs.rm(scratch, { recursive: true, force: true });
      }
    }
    const meta = (await fs.readdir(dir)).filter(n => new RegExp(`^fleet-node-(?:${VERSION_BODY}|${LEGACY_VERSION_BODY})\\.release\\.json$`).test(n));
    check(meta.length === 1, 'PUBLISH_BUILD_DIR_REFUSED');
    const { release } = await readBuild(dir);
    const s = release.source;
    order = versionOrderOf(s.version);
    check(!requireDelivery || versionOrderOf(s.version) >= STAGED_PREFLIGHT_VERSION, 'FLEET_DELIVERY_VERSION_REFUSED');
    check(s.commit === commit && versionOrderOf(s.version) > BASELINE_VERSION, 'PREPARE_BUILD_NOT_THIS_COMMIT', s.commit);
    const beforePublish = async () => {
      localPassed = true;
      const { evidence, error: refused } = await reconciled;
      if (refused) throw refused;   // any production ring not PASS stops here, before any tag, Release or index write
      if (deps.admitRelease || versionOrderOf(s.version) < STAGED_PREFLIGHT_VERSION) return evidence;
      // 逐项报全（任务 9d29171f）；dispatched 不是数组时只报它自己，migrationRunId 那一行无从比对。
      const code = 'FLEET_RELEASE_ADMISSION_REFUSED', dispatched = Array.isArray(evidence?.dispatched) ? evidence.dispatched : null;
      const checks = checksOf([
        [HEX64.test(evidence?.requirementsSha256 ?? ''), code, 'requirementsSha256', evidence?.requirementsSha256, '64 lowercase hex'],
        [OPEN_RUN_ID.test(evidence?.readRunId ?? ''), code, 'readRunId', evidence?.readRunId, 'run id'],
        [dispatched !== null, code, 'dispatched', evidence?.dispatched, 'array'],
        [dispatched === null || (dispatched.length ? OPEN_RUN_ID.test(evidence.migrationRunId ?? '') : evidence.migrationRunId === null),
          code, 'migrationRunId', evidence?.migrationRunId, dispatched?.length ? 'run id' : null],
      ]);
      check(!checks.length, code, { checks });
      return { ...evidence, repository: repo, commit, status: 'PASS' };
    };
    const prepared = await prepare({ ...options, version: s.version, dir, out, repo, ghCommand, deps: { ...deps, versionTags } }, beforePublish, join);
    return versionInfo === null ? prepared : { ...prepared, versionPrefix: versionInfo };
  } catch (error) {
    const { rings: production, evidence, error: releaseError } = await reconciled;
    const judged = registry && await registry;
    // A package before the staged preflight, and a failure past the join (the registry judged and passed, or no ring of the join at
    // fault), are reported as before.
    if ((order !== null && order < STAGED_PREFLIGHT_VERSION) || (localPassed && error !== releaseError && error !== judged?.error)) {
      if (!releaseError || releaseError === error) throw error;
      fail('FLEET_PREPARE_AND_RELEASE_FAILED', { prepare: refusalOf(error), release: refusalOf(releaseError) });
    }
    // The join (PLAN-seal-preflight-dryrun-20261204 3.3): both sides settled, one refusal carries every ring: PASS, REFUSED (code and
    // detail) or NOT_JUDGED (because: admission, migrations, previous-interfaces or local; README 4.1). The production rings are the
    // reconcile's own; the registry is judged whenever the candidate request is computed and the release gate passed, unless a migration
    // this candidate knows production lacks was not applied (ruling 1, the one predicate): rings.migrations.status === 'REFUSED' &&
    // (rings.migrations.code === 'FLEET_MIGRATION_INCOMPLETE' || this reconcile reached migrate), the last read from evidence.dispatched.
    const localError = error === releaseError || error === judged?.error ? null : error;
    const migrationsUnapplied = production.migrations?.status === 'REFUSED'
      && (production.migrations.code === 'FLEET_MIGRATION_INCOMPLETE' || evidence?.dispatched?.length > 0);
    let registryError = null, registryRing;
    if (!judged && production.admission?.status === 'REFUSED') registryRing = ringNotJudged('admission');
    else if (!judged && migrationsUnapplied) registryRing = ringNotJudged('migrations');
    else if (!judged && !staged) registryRing = ringNotJudged('local');
    else {
      registryError = (judged || await judgeRegistry({ ...staged, ghCommand, deps })).error ?? null;
      registryRing = registryError ? ringRefused(registryError) : RING_PASS;
    }
    const rings = { local: localError ? ringRefused(localError) : RING_PASS, admission: production.admission,
      'previous-interfaces': production['previous-interfaces'], migrations: production.migrations, registry: registryRing };
    const prepareError = localError ?? registryError;
    const thrown = prepareError && releaseError
      ? refusal('FLEET_PREPARE_AND_RELEASE_FAILED', { prepare: refusalOf(prepareError), release: refusalOf(releaseError) })
      : prepareError ?? releaseError ?? error;
    throw Object.assign(thrown, { rings });
  }
}

// ---- the workflow execution mode (PLAN-51776de0 PR-A): `--workflow`, inside the push chain's own job ----
// The job's own GITHUB_TOKEN is the one credential (gh gets it as GH_TOKEN, ghCommand.token); nothing is dispatched: the admission is the
// push-chain subject (release-admission.mjs fleetSubject) plus the same main and required-checks judgment, and each ring that the
// dispatched workflow ran (open, project, confirm) runs here as the same two commands the workflow ran (clued-fleet-accept.mjs input,
// then delivery), its reply sealed to a key of this process. The checkout is the job's (GITHUB_WORKSPACE); scripts/ci is read there at
// run time, never imported (this file ships in the package, scripts/ci does not).
const FLEET_CONFIRM_ORIGIN = 'https://whimwren.com';
const runNode = ({ args, env, input, cwd }) => new Promise((resolve, reject) => {
  const child = spawn(process.execPath, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const out = [], err = [];
  child.stdout.on('data', d => out.push(d));
  child.stderr.on('data', d => err.push(d));
  child.on('error', reject);
  child.on('close', status => resolve({ status, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') }));
  child.stdin.on('error', () => {});
  child.stdin.end(input ?? '');
});
// The database address the workflow derives from its secret (whimwren-cloud-production-release.yml, "Open the Owner request"): the same two edits.
export function fleetDatabaseUrl(value) {
  let url;
  try { url = new URL(value); } catch { return fail('FLEET_WORKFLOW_DATABASE_URL_REFUSED'); }
  url.searchParams.delete('uselibpqcompat');
  if (url.searchParams.get('sslmode') === 'no-verify') url.searchParams.set('sslmode', 'require');
  return url.toString();
}
// ::error:: 行的消息，加上它之后直到下一个以 :: 开头的行之前、以拒绝码开头的续行（一次报全的明细行；值已转义，不会形成工作流命令；
// 其他行，如 stderr 里的杂项，不并入）
const errorLines = text => {
  const out = [];
  let inError = false;
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const m = /^::error[^:]*::(.*)$/.exec(line);
    if (m) { out.push(m[1]); inError = true; } else if (line.startsWith('::')) inError = false; else if (inError && /^[A-Z][A-Z0-9_]+ /.test(line)) out.push(line);
  }
  return out.join('\n');
};

// The job's checkout predates the version tag (the tag is created through the API during the job): fetch exactly that tag before the input step
// reads it with git cat-file (clued-fleet-accept.mjs pinnedVersion). The staged preflight precedes the tag and does not fetch (ring needsTag). Force-update is safe: the local ref is only ever this fetch's copy.
const fetchVersionTag = ({ root, tag, env }) => new Promise(resolve => {
  const child = spawn('git', ['fetch', '--no-tags', 'origin', `+refs/tags/${tag}:refs/tags/${tag}`], { cwd: root, env: { ...env, GIT_TERMINAL_PROMPT: '0' },
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout: 120_000 });
  const err = [];
  child.stderr.on('data', d => err.push(d));
  child.stdout.on('data', () => {});
  child.on('error', e => resolve({ status: null, stderr: String(e?.message ?? e) }));
  child.on('close', status => resolve({ status, stderr: Buffer.concat(err).toString('utf8') }));
});

export function inProcessWorkflow({ env = process.env, run = runNode, fetchTag = fetchVersionTag } = {}) {
  const root = env.GITHUB_WORKSPACE || process.cwd();
  const script = path.join(root, 'scripts', 'ci', 'clued-fleet-accept.mjs');
  // the run's own environment, as the workflow gave each step: no secret reaches the input step; the delivery step gets the database address only
  const base = { ...env, NODE_OPTIONS: '' };
  for (const k of ['WHIMWREN_MIGRATION_DATABASE_URL', 'CLUED_MIGRATION_DATABASE_URL', 'WHIMWREN_FLEET_DATABASE_URL', 'CLUED_FLEET_DATABASE_URL']) delete base[k];
  // Whimwren rename: the new name first, the old one while callers still set it.
  const migrationDatabaseUrl = env.WHIMWREN_MIGRATION_DATABASE_URL || env.CLUED_MIGRATION_DATABASE_URL;
  const refused = (what, result) => Object.assign(new Error('FLEET_DELIVERY_WORKFLOW_REFUSED'),
    { workflowCompleted: true, step: what, ...(errorLines(result.stderr) ? { annotation: errorLines(result.stderr) } : {}) });
  // needsTag=false only for the staged preflight (operation 'preflight': FLEET_OPERATION=project with a "." staged key, clued-fleet-accept.mjs stagedInput):
  // it runs before the version tag exists and never reads it, so no fetch there. open, confirm and a released project read the tag and fetch it.
  const ring = async (fields, { needsTag = true } = {}) => {
    if (needsTag) {
      const tag = `fleet-node-${fields.FLEET_VERSION}`;
      const fetched = await fetchTag({ root, tag, env: base });
      if (fetched.status !== 0) {
        throw Object.assign(new Error('FLEET_DELIVERY_TAG_FETCH_REFUSED'),
          { workflowCompleted: true, step: 'fetch-tag', annotation: String(fetched.stderr ?? '').trim().split(/\r?\n/).slice(-3).join(' | ').slice(0, 300) });
      }
    }
    const input = await run({ args: [script, 'input'], cwd: root, env: { ...base, ...fields } });
    if (input.status !== 0) throw refused('input', input);
    let delivery = false;
    try { delivery = Boolean(JSON.parse(input.stdout).delivery); } catch { throw refused('input', input); }
    check(delivery, 'FLEET_WORKFLOW_MODE_REFUSED', { note: 'this version has no delivery input: the workflow mode has no psql branch' });
    check(migrationDatabaseUrl, 'FLEET_WORKFLOW_MODE_REFUSED', { note: 'WHIMWREN_MIGRATION_DATABASE_URL is not set' });
    const done = await run({ args: [script, 'delivery'], cwd: root, input: input.stdout,
      // Whimwren 改名 B4: the delivery address under both names; a clued-fleet-accept.mjs that predates the rename reads only the old one.
      env: { ...base, ...fields, WHIMWREN_FLEET_DATABASE_URL: fleetDatabaseUrl(migrationDatabaseUrl),
        CLUED_FLEET_DATABASE_URL: fleetDatabaseUrl(migrationDatabaseUrl), WHIMWREN_CONFIRM_ORIGIN: FLEET_CONFIRM_ORIGIN } });
    if (done.status !== 0) throw refused('delivery', done);
    return done;
  };
  return {
    // the open run: the delivery command itself reports the door's answer
    open: async ({ version, requestSha256 }) => { await ring({ FLEET_VERSION: version, FLEET_REQUEST_SHA256: requestSha256 }); return {}; },
    // project, confirm and the staged preflight: a sealed reply, opened and held to the candidate as the dispatched client does
    fleetWorkflow: async (operation, candidate, details) => {
      const { requestSha256, version } = candidate;
      const { publicKey, privateKey } = generateKeyPairSync('x25519');
      const deliveryKey = publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
      let input = deliveryKey;
      if (operation === 'preflight') {
        const { requestBytes } = details;
        if (requestBytes.length > STAGED_REQUEST_MAX_BYTES) throw new Error('FLEET_DELIVERY_STAGED_INPUT_TOO_LARGE');
        const payload = Buffer.from(JSON.stringify({ request: requestBytes.toString('base64url') })).toString('base64url');
        if (payload.length > STAGED_PAYLOAD_MAX_LENGTH) throw new Error('FLEET_DELIVERY_STAGED_INPUT_TOO_LARGE');
        input = `${deliveryKey}.${payload}`;
      }
      const done = await ring({ FLEET_VERSION: version, FLEET_REQUEST_SHA256: requestSha256,
        FLEET_OPERATION: operation === 'preflight' ? 'project' : operation, FLEET_DELIVERY_KEY: input,
        ...(operation === 'confirm' ? { FLEET_ACCEPTANCE_SHA256: details.acceptanceSha256 } : {}) }, { needsTag: operation !== 'preflight' });
      const value = openPacket(done.stdout, privateKey, requestSha256);
      if (value.operation !== operation || !deliveryBound(value.candidate, candidate)) throw new Error('FLEET_DELIVERY_SUBJECT_CHANGED');
      return value.result;
    },
  };
}

// The admission's reads of GitHub go through the one executor like every other gh call (gh() -> runRetried, 30 s a try), the same transport
// as the manual release (release-migration-workflow.mjs); a read that is still unreadable refuses with command, exit, attempts (PLAN-51776de0).
const ghApi = ghCommand => async endpoint => {
  const args = ['api', endpoint, '--hostname', 'github.com'];
  const command = args.slice(0, 3).join(' ');
  let result;
  try { result = await gh(ghCommand, args, 30_000, { step: 'admission-read' }); } catch (error) {
    fail('FLEET_RELEASE_GITHUB_UNREADABLE', { command, message: String(error?.message ?? error).slice(-300) });
  }
  if (result?.status !== 0) fail('FLEET_RELEASE_GITHUB_UNREADABLE', { command, exit: result?.status ?? null, stderr: String(result?.stderr ?? '').slice(-300),
    ...(result?.attempts !== undefined ? { attempts: result.attempts } : {}), ...(result?.classification?.kind ? { kind: result.classification.kind } : {}) });
  try { return JSON.parse(String(result.stdout)); } catch { return fail('FLEET_RELEASE_GITHUB_UNREADABLE', { command, exit: 0, stderr: 'not JSON' }); }
};

// deps for `--workflow`: only inside the job (GITHUB_ACTIONS), only with the job's token; a dep a caller gave stays (tests).
export function workflowDeps(deps = {}, env = process.env) {
  const token = env.GITHUB_TOKEN || env.GH_TOKEN;
  check(env.GITHUB_ACTIONS === 'true' && token, 'FLEET_WORKFLOW_MODE_REFUSED', { actions: env.GITHUB_ACTIONS ?? null, token: token ? 'set' : 'missing' });
  const executor = inProcessWorkflow({ env });
  const ghCommand = deps.ghCommand ?? Object.assign(['gh'], { token });
  return { ...deps,
    workflowMode: true,
    ghCommand,
    admitRelease: deps.admitRelease ?? (async ({ repository, commit }) => {
      const subject = fleetSubject({ ...env, GH_TOKEN: token });
      check(subject.commit === commit, 'FLEET_RELEASE_WORKFLOW_SUBJECT_REFUSED', { commit, run: subject.commit });
      await admitFleetReleaseOnGithub({ repository, commit, api: ghApi(ghCommand), behind: true });
      return { status: 'PASS', repository, commit };
    }),
    workflow: deps.workflow ?? { open: executor.open },
    fleetWorkflow: deps.fleetWorkflow ?? executor.fleetWorkflow };
}

export async function main(argv, deps = {}) {
  const [sub, ...rest] = argv;
  let parsed;
  try {
    parsed = parseArgs({ args: rest, allowPositionals: true, options: { dir: { type: 'string' }, repo: { type: 'string' },
      commit: { type: 'string' }, image: { type: 'string', multiple: true }, out: { type: 'string' }, request: { type: 'string' },
      'drill-receipt': { type: 'string' }, 'transport-base': { type: 'string' },
      'prereq-directory': { type: 'string' }, wait:{ type: 'string' }, workflow: { type: 'boolean' } } });
  } catch { fail('USAGE'); }   // an option no command has (the old entry's --base, --kit, --acceptance; seal's old --decision, --receipt, --accepted-at
  //                              and --decision-record: the acceptance is the Owner's fleet.accept Grant, PLAN-accept-auto-seal-20261125 2.2)
  // the release command is gone (prepare makes the Release): `release`, with or without options, ends in USAGE below like any unknown command
  const { values, positionals } = parsed;
  check(positionals.length === 0, 'USAGE');
  const inWorkflow = values.workflow === true;
  if (values.workflow) {
    check(['prepare', 'publish', 'seal'].includes(sub), 'USAGE');
    deps = workflowDeps(deps);
    delete values.workflow;
  }
  // 发布只有一个入口：main 推送触发的发布工作流（publish.mjs publish --workflow）；本机的 publish、prepare 已删（任务 51776de0 PR-D）
  check(inWorkflow || (sub !== 'prepare' && sub !== 'publish'), 'USAGE', { note: '出包只走 main 推送：本机不再发布，publish、prepare 只在发布工作流里以 --workflow 运行' });
  const only = (...allowed) => check(Object.keys(values).every(k => allowed.includes(k)), 'USAGE');
  const wait = () => {
    check(values.wait === undefined || (/^[0-9]{1,4}$/.test(values.wait) && Number(values.wait) >= 1 && Number(values.wait) <= WAIT_MAX_MINUTES), 'USAGE', { wait: values.wait });
    return values.wait === undefined ? undefined : Number(values.wait);
  };
  if (sub === 'prepare' || sub === 'publish') {
    only('commit', 'dir', 'out', 'image', 'transport-base', 'prereq-directory', 'repo', ...(sub === 'publish' ? ['wait'] : []));
    check(values.commit && values.dir && values.out, 'USAGE');
    const transportBase = values['transport-base'] ? path.resolve(values['transport-base']) : undefined;
    const prereqDirectory = values['prereq-directory'] && path.resolve(values['prereq-directory']);
    if (sub === 'publish') return publishCommit({ commit: values.commit, dir: path.resolve(values.dir), out: path.resolve(values.out),
      images: values.image ?? [], transportBase, prereqDirectory, repo: values.repo, wait: wait(), ghCommand: deps.ghCommand,
      onPending: deps.onPending, onNotice: deps.onNotice, deps });
    return (deps.prepareCommit ?? prepareCommit)({ commit: values.commit, dir: path.resolve(values.dir), out: path.resolve(values.out), images: values.image ?? [],
      transportBase, prereqDirectory, repo: values.repo, ghCommand: deps.ghCommand, deps });
  }
  if (sub === 'seal') {
    only('request', 'drill-receipt', 'wait', 'repo');
    check(values.request, 'USAGE');
    // --wait <minutes>: a whole number from 1 to WAIT_MAX_MINUTES; without it the door is asked once
    return seal({ request: path.resolve(values.request), drillReceipt: values['drill-receipt'] ? path.resolve(values['drill-receipt']) : null,
      wait: wait() ?? 0, repo: values.repo, ghCommand: deps.ghCommand, onPending: deps.onPending, onNotice: deps.onNotice, deps });
  }
  return fail('USAGE');
}

// The entry's refusal line: the step and the child's annotation ride along when the error has them (a failed ring says which step and why).
export const entryRefusalOf = e => ({ status: 'FLEET_RELEASE_REFUSED', code: e?.code ?? 'FLEET_RELEASE_FAILED', detail: e?.detail ?? String(e?.message ?? e).slice(0, 300),
  ...(e?.rings ? { rings: e.rings } : {}), ...(e?.step ? { step: e.step } : {}), ...(e?.annotation ? { annotation: e.annotation } : {}) });

if (import.meta.main) {
  const onPending = pending => console.log(JSON.stringify({ status: 'FLEET_ACCEPTANCE_WAITING_OWNER', ...pending }));
  // 通知是否已到的两行告知原样打一行 JSON（PLAN-owner-confirm-notify-20261205 2.4）：只告知，不改退出码。
  const onNotice = notice => console.log(JSON.stringify(notice));
  const exitCode = process.argv.includes('--workflow') ? workflowExitCodeOf : exitCodeOf;
  main(process.argv.slice(2), { onPending, onNotice }).then(r => { console.log(JSON.stringify(r)); process.exitCode = exitCode(r); }, e => {
    console.log(JSON.stringify(entryRefusalOf(e)));
    process.exitCode = 1;
  });
}
