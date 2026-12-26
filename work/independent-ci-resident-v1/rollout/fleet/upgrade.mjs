// The node side of a universal-package IN-PLACE UPGRADE (ADR 0030): from the same accepted universal package and the same acceptance
// file a reinstall takes (install.mjs prepare), and from nothing but what is installed on this node, the node's /4 upgrade package,
// the installed upgrader's ACCEPT run beforehand (the archive's precheck.mjs), and ONE request file in the installed upgrade inbox,
// written by the INSTALLED request-upgrade.ps1. Everything after that is the installed upgrader's (WhimwrenCIUpgrader): the Grant, the
// drain, both sides' switch, the verify, the rollback. NON-elevated, Owner session; no UAC anywhere; writes only under a new work
// directory of its own under --work (run-*, one per run that assembles a package: the same --work can be given again), that one
// inbox file, and the Owner's %USERPROFILE%\.wslconfig: only the [wsl2] memory= value, from the node's capacity profile in the
// package, after a backup next to it (wsl-capacity.mjs; ADR 0030 revision 1); no Python, no git, no WSL, no network.
//
//   node upgrade.mjs fetch --version <v> --work <new dir> [--from <dir>] [--repo <owner/name>] [--no-request] [--allow-active-upgrade]
//        the whole node step in ONE command: fetch.mjs takes fleet-node-<v>.tar, its acceptance and SHA256SUMS from the release (resumed
//        after a dropped connection, retried with backoff, one total deadline) or from the files in --from, and trusts only the sha256;
//        only a tar that matches is unpacked (<work>/unpacked) and the UNPACKED upgrade.mjs below is run on it (--work <work>/upgrade).
//        Run it again with the same --work after a failure: the part file is continued. Any copy of upgrade.mjs + fetch.mjs will do
//        for this step (the previous unpacked package has them); the package's own copy is what runs the upgrade.
//   node <unpacked>/tree/work/independent-ci-resident-v1/rollout/fleet/upgrade.mjs
//        --artifact <fleet-node-<v>.tar> --artifact-sha <hex> --acceptance <fleet-node-<v>.acceptance.json> --work <dir>
//        [--no-request] [--allow-active-upgrade]
//
// The command is the same on every node and safe to run again: it answers FLEET_NODE_UPGRADE_IN_PROGRESS while the upgrader has an
// operation open, FLEET_NODE_ALREADY_AT_THIS_PACKAGE once both sides run this package, and otherwise requests the upgrade.
// A node this package cannot upgrade in place (the frozen channel or a Source-entering fleet reference changed, or the two sides are
// not one package) is answered FLEET_NODE_UPGRADE_NEEDS_REINSTALL before anything is requested: its way is install.mjs prepare with the
// same three files (the node has two ways only, Decision b5d041d2).
//
//   1. the acceptance and the archive (install.mjs readArchive); this file and the modules it imports are the archive's bytes.
//      The Owner's WSL memory limit (wsl-capacity.mjs) is written only by a run that requests the upgrade (after the request) or finds
//      the node already at this package; every other answer (--no-request, an open operation, a reinstall, a hand-over) writes nothing
//      and says skipped NOT_REQUESTED; a refusal writes nothing. So a write is always in the answer's wslCapacity; it never refuses.
//   2. the upgrader's status (an open operation ends here), current.json and the Linux facts (already this package ends here).
//   3. the node (install.mjs readNode); the two sides must be one Source.
//   4. the channel: the archive's upgrader manifest is the receipt's, its Linux upgrade tool the facts', the installed Source-entering
//      references (sourceAcceptanceRef, hostQualificationRef, formalRoles) the acceptance's.
//   5. the record with the INSTALLED references (Decision b1dd8a84: the node identity pins every one of them and the Owner's decision)
//      and this commit's Source: its hash is the acceptance's ciSourceManifestSha256. Policy and companion inputs from the installed
//      ones, ownerAcceptance = the acceptance's decision and receipt; the Linux external pins of the package's units (as a reinstall);
//      the three role hashes the frozen Linux tool will derive (ports.rolesDerived); stateCompat the archive's, else the installed one.
//   6. <work>\package\ (the archive's build-package.mjs, twice: the same sha; the universal values the archive's; identity and profile
//      the installed ones).
//   7. the archive's precheck.mjs (the installed generation's own staged package, where the node still has one, as --installed-package).
//   8. a node that holds ci-admission now is not requested (FLEET_NODE_UPGRADE_HAND_OVER_FIRST: the standbys go first, the holder last,
//      rollout/README.md section 4) unless --allow-active-upgrade says the Owner accepted the CI pause of its upgrade. ci-admission is
//      never handed to an upgraded node while the holder runs the older Source (the server refuses it, migration 20261114120000).
//   9. the installed resident\<sha>\windows\request-upgrade.ps1; one JSON line.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { CLOSURE, PREPARE_RECORD, RESIDENT, universalFilesSha256 } from './facts.mjs';
import { DEFAULT_ROOT, FLEET_REF_KEYS, FORMAL_ROLES, OWN_MODULES, configInputsFor, defaultHostname, judgeNode, linuxExternalPins, readArchive, readNodeFacts, resolveInstalledRoot,
  recordInputsFor, validateAcceptance } from './install.mjs';
import { Refused, TOOL_PATH, rolesDerived } from './ports.mjs';
import { pyCanonical, pyDumps } from './pyjson.mjs';
import { DEFAULT_REPO, fetchPackage } from './fetch.mjs';
import { versionOrderOf, parseInstalledPackage } from '../../src/selfcheck.mjs';
import { sourceRefsOf } from '../../src/fleet-delivery-evidence.mjs';
import { ownInstallHold } from '../../src/install-hold.mjs';
import { readUpgradeOps } from '../../src/upgrade-ops.mjs';
import { brandOfRoot, nodeName } from '../../src/node-names.mjs';
import { extractTar } from './tar.mjs';
import { BUNDLE_NAME, bundleHeads } from './universal.mjs';
import { defaultWslConfigPath, wslCapacityNotApplied, wslCapacityOfArchive } from './wsl-capacity.mjs';

export const UPGRADE_CONTRACT = 'whimwren.independent-ci.fleet-node-upgrade/1';
// upgrade\status.json op states in which the upgrader still owns an operation (rollout/precheck.mjs OP_MOVING)
export const OP_MOVING = Object.freeze(['WAITING_GRANT', 'WAITING_DRAIN', 'DEFERRED', 'RUNNING', 'ROLLING_BACK']);
// precheck refusals no in-place upgrade can mend: the node's way is the reinstall
const PRECHECK_REINSTALL = Object.freeze(['UPGRADE_CHANNEL_CHANGE_NEEDS_REINSTALL', 'LINUX_LIVE_NOT_THE_CURRENT_UPGRADE_ORDINAL', 'COMPANION_RELAY_PARENT_ACL_REFUSED',
  'COMPANION_RELAY_PARENT_ACL_MISSING_TARGET_DOES_NOT_ADD_IT', 'COMPANION_ACCOUNT_RECORD_REFUSED']);
const SOURCE_REFS = Object.freeze(['sourceAcceptanceRef', 'hostQualificationRef']);
const HEX64 = /^[0-9a-f]{64}$/;
const POWERSHELL = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEADLINE_ENV = 'FLEET_UPGRADE_DEADLINE_MS';
const sha = b => createHash('sha256').update(b).digest('hex');
const need = (ok, code, detail) => { if (!ok) throw new Refused(code, detail); };
const timeLeft = deadline => {
  if (deadline === undefined) return undefined;
  const left = deadline - Date.now();
  need(Number.isSafeInteger(left) && left > 0, 'FLEET_ACCEPTANCE_DEADLINE');
  return left;
};
const jsonOf = b => JSON.parse(Buffer.from(b).toString('utf8').replace(/^\uFEFF/, ''));
const parsed = s => { try { return JSON.parse(s); } catch { return null; } };
// What a failed child said, never empty: its exit status, the end of its stderr, the end of its stdout.
const failureOf = r => ({ exit: r.status, stderr: r.stderr.slice(-400), stdout: r.stdout.trim().slice(-400) });
async function readOrNull(file) {
  try { return await fs.readFile(file); } catch (e) { if (e?.code === 'ENOENT') return null; throw e; }
}
function run(exe, args, { cwd, deadline, env } = {}) {
  const r = spawnSync(exe, args, { cwd, env, timeout: timeLeft(deadline), killSignal: 'SIGKILL', maxBuffer: 1 << 26, windowsHide: true });
  need(r.error?.code !== 'ETIMEDOUT', 'FLEET_ACCEPTANCE_DEADLINE');
  const stdout = String(r.stdout ?? '');
  return { status: r.status, stdout, last: stdout.split(/\r?\n/).filter(l => l.trim()).at(-1) ?? null, stderr: String(r.stderr ?? r.error ?? '').trim().slice(-600) };
}

// The Source-entering part of the installed record (what an acceptance file's fleetRefs must carry for this package to upgrade in place).
export function installedSourceRefs(node) {
  return sourceRefsOf(node.acc, node.man);
}

// The installed record as recordInputsFor takes an acceptance: every reference, the Owner's decision and its time are the installed
// ones (Decision b1dd8a84), only the commit is new.
export function carriedRecord(node, commit) {
  const { acc } = node;
  return { commit, acceptedAt: acc.acceptedAt, validUntil: acc.validUntil ?? null,
    fleetRefs: { ...Object.fromEntries(FLEET_REF_KEYS.map(k => [k, acc[k]])), ...installedSourceRefs(node) } };
}

// The installed request-upgrade.ps1 (Owner session, not elevated): one create-only file in upgrade\inbox; its JSON answer.
export function defaultRequest({ script, packageDir, packageManifestSha256, decisionRef, deadline }) {
  const r = run(POWERSHELL, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-PackageRoot', packageDir,
    '-ExpectedPackageManifestSha256', packageManifestSha256, '-AcceptanceDecisionRef', decisionRef], { deadline });
  const answer = parsed(r.stdout.trim());
  need(r.status === 0 && answer?.status === 'UPGRADE_REQUESTED', 'UPGRADE_REQUEST_FAILED', { stderr: r.stderr, stdout: r.stdout.trim().slice(-300) });
  return answer;
}

async function matchesInstalledPackage(policyFile, cur, receipt, expected, fleetRefs) {
  if (!expected || receipt.packageManifestSha256 !== cur.packageManifestSha256) return false;
  const bytes = await readOrNull(policyFile);
  if (!bytes || sha(bytes) !== cur.policySha256 || receipt.policySha256 !== cur.policySha256) return false;
  const accepted = parsed(bytes.toString('utf8'))?.ownerAcceptance;
  if (!accepted || accepted.decisionRef !== fleetRefs.ownerDecisionRef || accepted.installReceiptRef !== fleetRefs.installationReceiptRef) return false;
  // The upgrader inherits the original install receipt's fields but pins its
  // own package identity in the new policy. A debug install has neither proof.
  if (cur.opId && (receipt.upgrade?.opId !== cur.opId || receipt.upgrade.decisionRef !== accepted.decisionRef)) return false;
  const identity = parseInstalledPackage(cur.opId ? accepted.installedPackage : receipt.installedPackage);
  return identity !== null && Object.keys(expected).every(key => identity[key] === expected[key]);
}

export async function upgradeNode({ artifactPath, artifactSha256, acceptance, root = (resolveInstalledRoot() ?? DEFAULT_ROOT), workDir, now = Date.now(), node: nodeBin = process.execPath,
  request = defaultRequest, noRequest = false, allowActiveUpgrade = false, selfDir = HERE, hostname = defaultHostname,
  wslConfigPath = defaultWslConfigPath(), deadline }) {
  timeLeft(deadline);
  validateAcceptance(acceptance, now);
  need(typeof workDir === 'string', 'USAGE');   // the package directory's shape is the installed request tool's to judge (A3)
  const { entries, universal, installedPackage } = readArchive(await fs.readFile(artifactPath), artifactSha256, acceptance);
  const byPath = new Map(entries.map(e => [e.path, e.data]));
  for (const n of ['upgrade.mjs', ...OWN_MODULES]) {
    const want = byPath.get(`tree/${RESIDENT}/rollout/fleet/${n}`);
    need(want && want.equals(await fs.readFile(path.join(selfDir, n))), 'FLEET_UPGRADER_NOT_THE_ARCHIVES', n);
  }
  const at = (...p) => path.join(root, ...p);
  const accepted = acceptance.ciSourceManifestSha256;
  // the Owner's WSL memory limit from this package's capacity profile: a file write only (no WSL, no restart; the limit takes effect when
  // the Owner's WSL VM next starts), by a run that goes on (requested, or already at this package) and nothing before it can refuse;
  // a host it cannot place is skipped, never refused. Every other answer: not written (a drill's --no-request writes nothing).
  const host = hostname();
  const applyWslCapacity = () => {
    timeLeft(deadline);
    return wslCapacityOfArchive(byPath, { hostname: host, configPath: wslConfigPath, now });
  };
  const base = { contract: UPGRADE_CONTRACT, version: universal.version, commit: universal.commit, ciSourceManifestSha256: accepted, statusFile: at('upgrade', 'status.json'),
    wslCapacity: wslCapacityNotApplied(byPath, { hostname: host, reason: 'NOT_REQUESTED' }) };
  const route = (code, result = base) => ({ ...result, status: 'FLEET_NODE_UPGRADE_NEEDS_REINSTALL', code, reinstall: REINSTALL_HINT });

  // 2. safe to run again: an operation the upgrader still owns, or both sides already this package
  let op = null;
  let statusAt = null;
  try {
    const status = jsonOf(await fs.readFile(at('upgrade', 'status.json')));
    op = status?.op ?? null;
    statusAt = status?.writtenAt ?? null;
  } catch { /* installed status is optional */ }
  if (op?.state === 'ROLLBACK_FAILED') return route('NODE_UPGRADE_WITHOUT_TRUSTED_TERMINAL');
  // 281ec901: the upgrader writes its terminal and leaves status.json with op = null (the result is only in recent and in the operation
  // log), so the rollback failure is read where it lives: the same classifier every node-side reader of upgrade\ops uses. A current
  // ROLLBACK_FAILED (no later successful upgrade) goes to the reinstall; one a later success superseded does not.
  if (((await readUpgradeOps(root).catch(() => null)) ?? []).some(o => o.class === 'held' && o.code === 'ROLLBACK_FAILED')) return route('NODE_UPGRADE_ROLLBACK_FAILED');
  if (OP_MOVING.includes(op?.state)) {
    return { ...base, status: 'FLEET_NODE_UPGRADE_IN_PROGRESS', statusAt, op: { opId: op.opId ?? null, state: op.state, phase: op.phase ?? null, code: op.code ?? null, confirmUrl: op.grant?.confirmUrl ?? null } };
  }
  const currentBytes = await readOrNull(at('upgrade', 'current.json'));
  need(currentBytes !== null, 'NODE_HAS_NO_INSTALL_FIRST_INSTALL_PATH', 'no upgrade\\current.json: a first install follows reinstall/README.md section 8c');
  const cur = parsed(currentBytes.toString('utf8'));
  if (!cur || !HEX64.test(cur.installReceiptSha256 ?? '')) return route('NODE_CURRENT_POINTER_INVALID');
  const receiptBytes = await readOrNull(at('install', 'install-receipt.json'));
  const supervisorSource = byPath.get('tree/' + RESIDENT + '/windows/CompanionSupervisor.cs');
  need(supervisorSource, 'FLEET_ARCHIVE_REFUSED', 'no companion supervisor source');
  // B7-4b: the installed executable names follow the node's brand, read off the node root being upgraded.
  const nodeBrand = brandOfRoot(root);
  const supervisor = await readOrNull(at('bin', nodeName('WhimwrenCompanionSupervisor.exe', nodeBrand)));
  const receiptMatches = receiptBytes && sha(receiptBytes) === cur.installReceiptSha256;
  if (!receiptMatches) return route('NODE_RECEIPT_NOT_THE_CURRENT_UPGRADE_ORDINAL', base);
  const receipt = parsed(receiptBytes.toString('utf8'));
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) return route('NODE_INSTALL_RECEIPT_INVALID');
  // The node's own hold-after-install left by an install that died before its return step is stale: the upgrader would
  // only stop at it, so route to the reinstall, whose cleanup removes it. Any other pause goes on as before.
  if ((await ownInstallHold(root)).own) return route('NODE_INSTALL_HOLD_NOT_RETURNED');
  const exePin = receipt.companionSupervisorSha256;
  if (exePin !== undefined && (!HEX64.test(exePin) || !supervisor || exePin !== sha(supervisor))) {
    return route('COMPANION_SUPERVISOR_EXE_CHANGED', base);
  }
  const sourcePin = receipt.companionSupervisorSourceSha256;
  need(sourcePin === undefined || HEX64.test(sourcePin), 'COMPANION_SUPERVISOR_RECEIPT_REFUSED');
  const companionSupervisor = sourcePin === undefined || exePin === undefined ? 'UNPROVEN'
    : sourcePin === sha(supervisorSource) ? 'SATISFIED' : 'NEEDS_REPLACEMENT';
  // The runner slot supervisor (WhimwrenRunnerSlots, a LocalSystem service: cbe653ca step 3) arrives only by the reinstall that installs
  // the service; its receipt pins the exe it compiled and the sources it compiled it from (RunnerSlotSupervisor.cs with
  // CompanionJobHost.cs, runnerSlotSourcesSha256). A package without it asks for nothing.
  const slotSupervisorSource = byPath.get('tree/' + RESIDENT + '/windows/RunnerSlotSupervisor.cs');
  let runnerSlots = 'NOT_IN_PACKAGE';
  if (slotSupervisorSource) {
    const jobHostSource = byPath.get('tree/' + RESIDENT + '/windows/CompanionJobHost.cs');
    need(jobHostSource, 'FLEET_ARCHIVE_REFUSED', 'no companion job host source');
    const slotExePin = receipt.runnerSlotSupervisorSha256;
    if (slotExePin !== undefined) {
      const slotExe = await readOrNull(at('bin', nodeName('WhimwrenRunnerSlots.exe', nodeBrand)));
      if (!HEX64.test(slotExePin) || !slotExe || slotExePin !== sha(slotExe)) return route('RUNNER_SLOT_SUPERVISOR_EXE_CHANGED', base);
    }
    const slotSourcePin = receipt.runnerSlotSupervisorSourceSha256;
    need(slotSourcePin === undefined || HEX64.test(slotSourcePin), 'RUNNER_SLOT_SUPERVISOR_RECEIPT_REFUSED');
    runnerSlots = slotSourcePin === undefined || slotExePin === undefined ? 'UNPROVEN'
      : slotSourcePin === runnerSlotSourcesSha256(slotSupervisorSource, jobHostSource) ? 'SATISFIED' : 'NEEDS_REPLACEMENT';
  }
  const runnerSlotsReady = runnerSlots === 'SATISFIED' || runnerSlots === 'NOT_IN_PACKAGE';
  base.capabilities = { companionSupervisor, runnerSlots, complete: companionSupervisor === 'SATISFIED' && runnerSlotsReady };
  if (!runnerSlotsReady) return route('RUNNER_SLOT_SUPERVISOR_NEEDS_REINSTALL', base);
  if (!base.capabilities.complete) {
    if (versionOrderOf(acceptance.version) >= 25) return route('COMPANION_SUPERVISOR_NEEDS_REINSTALL', base);
  }
  let liveFacts = null;
  try { liveFacts = jsonOf(await fs.readFile(at('upgrade', 'mailbox', 'responses', 'version-facts.json'))); } catch { liveFacts = null; }
  if (cur.ciSourceManifestSha256 === accepted && cur.residentManifestSha256 === universal.facts.residentManifestSha256
    && cur.linux?.ciSourceManifestSha256 === accepted && liveFacts?.ciSourceManifestSha256 === accepted && liveFacts.staged === null) {
    if (!base.capabilities.complete) return route('COMPANION_SUPERVISOR_NEEDS_REINSTALL');
    if (await matchesInstalledPackage(at('config', 'policy.json'), cur, receipt, installedPackage, acceptance.fleetRefs)) {
      return { ...base, status: 'FLEET_NODE_ALREADY_AT_THIS_PACKAGE', upgradeOrdinal: cur.upgradeOrdinal, packageManifestSha256: cur.packageManifestSha256, wslCapacity: applyWslCapacity() };
    }
  }

  // 3. the node, as a reinstall reads it (readNodeFacts, judgeNode); an upgrade also needs its two sides to be one Source. The first need
  // decides, as readNode's one error did: a node this upgrade cannot confirm goes to the reinstall, told every need at once (detail.needs)
  const { needs, node } = judgeNode(await readNodeFacts({ root }), { now });
  if (needs.length) {
    const { error } = needs[0];
    if (error instanceof SyntaxError || error?.code === 'ENOENT' || /^(NODE_|LINUX_VERSION_FACTS_)/.test(error?.code ?? '')) {
      return route('NODE_INSTALLED_UPGRADE_ORDINAL_UNCONFIRMED', { ...base, detail: { needs: needs.map(({ code, detail }) => ({ code, detail })) } });
    }
    throw Object.assign(error, { needs: needs.map(({ code, detail }) => ({ code, detail })) });
  }
  need(acceptance.repository === node.inst.repository, 'FLEET_ACCEPTANCE_NOT_THIS_REPOSITORY', { accepted: acceptance.repository, installed: node.inst.repository });
  if (node.facts.ciSourceManifestSha256 !== node.current.ciSourceManifestSha256 || node.facts.upgradeOrdinal !== node.current.linux?.upgradeOrdinal) {
    return route('NODE_SIDES_NOT_ONE_PACKAGE', { ...base, detail: { windows: node.current.ciSourceManifestSha256, linux: node.facts.ciSourceManifestSha256 } });
  }

  // 4. the channel is the installed one, and the Source-entering references are the acceptance's
  if (node.receipt.upgrader?.manifestSha256 !== universal.facts.upgraderManifestSha256) {
    return route('UPGRADE_CHANNEL_CHANGE_NEEDS_REINSTALL',
      { ...base, detail: { what: 'upgrader', installed: node.receipt.upgrader?.manifestSha256 ?? null, package: universal.facts.upgraderManifestSha256 } });
  }
  const toolBytes = byPath.get(`tree/${TOOL_PATH}`);
  need(toolBytes, 'FLEET_ARCHIVE_REFUSED', 'no Linux upgrade tool');
  const toolSha256 = sha(toolBytes);
  if (toolSha256 !== node.facts.upgradeToolSha256) {
    return route('UPGRADE_CHANNEL_CHANGE_NEEDS_REINSTALL',
      { ...base, detail: { what: 'linux-upgrade-tool', installed: node.facts.upgradeToolSha256 ?? null, package: toolSha256 } });
  }
  const installedRefs = installedSourceRefs(node);
  const changed = [...SOURCE_REFS.filter(k => installedRefs[k] !== acceptance.fleetRefs[k]),
    ...(pyCanonical(installedRefs.formalRoles) === pyCanonical(acceptance.fleetRefs.formalRoles) ? [] : ['formalRoles'])];
  if (changed.length) return route('FLEET_SOURCE_REFS_CHANGED_NEEDS_REINSTALL', { ...base, detail: { changed } });

  // The same --work again (to see where the node is, or after a refusal; field 2026-11-16: EEXIST): every run that assembles a package
  // does it in a new directory of its own under it, so nothing an earlier run wrote (a package a request names) is touched or reused.
  await fs.mkdir(path.resolve(workDir), { recursive: true });
  const work = await fs.mkdtemp(path.join(path.resolve(workDir), 'run-'));
  const x = path.join(work, 'x');
  await extractTar(entries, x);
  const tree = path.join(x, 'tree');
  const R = path.join(tree, ...RESIDENT.split('/'));
  const listedTree = new Set(universal.files.filter(e => e.path.startsWith('tree/')).map(e => e.path.slice(5)));
  const readSourceFile = rel => (listedTree.has(rel) ? fsSync.readFileSync(path.join(tree, ...rel.split('/'))) : null);
  const readTreeFile = rel => { const b = readSourceFile(rel); need(b !== null, 'PINNED_FILE_MISSING_IN_NEW_COMMIT', { path: rel }); return b; };
  const inputs = path.join(work, 'inputs');
  await fs.mkdir(inputs);
  const writeNew = (name, data) => fs.writeFile(path.join(inputs, name), data, { flag: 'wx' });

  // 5. the record: the installed references, this commit's Source
  await writeNew('record-inputs.json', pyCanonical(recordInputsFor(node, carriedRecord(node, universal.commit))) + '\n');
  const record = path.join(inputs, 'record');
  const closure = path.join(tree, ...CLOSURE.split('/'));
  const prep = run(nodeBin, [path.join(tree, ...PREPARE_RECORD.split('/')), '--inputs', path.join(inputs, 'record-inputs.json'), '--source-root', tree, '--closure', closure, '--out', record]);
  need(prep.status === 0, 'PREPARE_RECORD_FAILED', failureOf(prep));
  const chk = run(nodeBin, [path.join(R, 'reinstall', 'tools', 'check-record.mjs'), tree, record]);
  need(chk.status === 0, 'RECORD_V2_REFUSED_BY_RUNTIME_VALIDATOR', parsed(chk.last)?.code ?? chk.stderr);
  const manifestBytes = await fs.readFile(path.join(record, 'source-manifest.json'));
  const ciSourceManifestSha256 = sha(manifestBytes);
  need(ciSourceManifestSha256 === accepted, 'FLEET_SOURCE_NOT_THE_ACCEPTED_ONE', { node: ciSourceManifestSha256, accepted });
  await writeNew('source-files.txt', JSON.parse((await fs.readFile(closure)).toString('utf8')).paths.join('\n') + '\n');

  const ni = configInputsFor(node, acceptance);
  // The accepted archive's public identity is part of the policy bytes pinned in this node's package.
  if (installedPackage) ni.policy.ownerAcceptance.installedPackage = installedPackage;
  await writeNew('policy.input.json', installedPackage ? pyCanonical(ni.policy) : ni.policyBytes);
  await writeNew('companion.input.json', ni.companionBytes);
  const pins = linuxExternalPins({ residentTree: R, readTreeFile, toolchainNodeSha256: node.linuxHost.toolchainNodeSha256 });
  await writeNew('linux-external-pins.json', pyDumps(pins, { indent: 2 }) + '\n');
  const bundle = path.join(x, ...BUNDLE_NAME.split('/'));
  const heads = bundleHeads(await fs.readFile(bundle));
  need(heads.length === 1 && heads[0] === `${universal.commit} refs/heads/accepted`, 'BUNDLE_NOT_ONLY_THE_ACCEPTED_COMMIT', heads);
  const roles = rolesDerived({ toolBytes, readSourceFile, manifestBytes, ciSha: ciSourceManifestSha256, factsBytes: node.factsBytes,
    rolesPublic: await readOrNull(at('upgrade', 'mailbox', 'responses', 'roles-public.json')), now });
  await writeNew('source-v2.json', JSON.stringify({ commit: universal.commit, bundle, rolesDerivedSha256: roles.rolesDerivedSha256 }, null, 2));
  await writeNew('state-compat.json', pyDumps(universal.stateCompat ?? node.current.stateCompat, { sortKeys: true }) + '\n');

  // 6. the package, twice, with the archive's build-package.mjs
  const build = out => {
    const r = run(nodeBin, [path.join(R, 'tools', 'build-package.mjs'), '--out', out, '--policy', path.join(inputs, 'policy.input.json'), '--companion', path.join(inputs, 'companion.input.json'),
      '--node', node.nodeExe, '--record', record, '--source-root', tree, '--source-files', path.join(inputs, 'source-files.txt'),
      '--linux-external-pins', path.join(inputs, 'linux-external-pins.json'), '--source-v2', path.join(inputs, 'source-v2.json'), '--state-compat', path.join(inputs, 'state-compat.json')], { cwd: R, deadline });
    need(r.status === 0 && HEX64.test(parsed(r.last)?.packageManifestSha256 ?? ''), 'BUILD_PACKAGE_FAILED', failureOf(r));
    return parsed(r.last);
  };
  const packageDir = path.join(work, 'package');
  const first = build(packageDir);
  need(first.packageManifestSha256 === build(path.join(x, 'package-rebuild')).packageManifestSha256, 'PACKAGE_NOT_REPRODUCIBLE');
  const pkgRaw = await fs.readFile(path.join(packageDir, 'package-manifest.json'));
  need(sha(pkgRaw) === first.packageManifestSha256, 'PACKAGE_CHANGED');
  const m = JSON.parse(pkgRaw.toString('utf8'));
  const f = universal.facts;
  const got = { residentManifestSha256: m.residentManifestSha256, sourceManifestSha256: m.sourceManifestSha256, upgraderManifestSha256: m.upgrader?.manifestSha256,
    bundleSha256: m.linux?.sourceV2?.bundleSha256, universalFilesSha256: universalFilesSha256(m.files, m.residentManifestSha256, m.ciSourceManifestSha256) };
  const differ = Object.keys(got).filter(k => got[k] !== f[k]);
  const decisionRef = acceptance.fleetRefs.ownerDecisionRef;
  need(differ.length === 0 && m.linux?.sourceV2?.commit === universal.commit && m.ciSourceManifestSha256 === accepted && m.acceptance?.decisionRef === decisionRef,
    'FLEET_PACKAGE_NOT_THE_ACCEPTED_SOURCE', { fields: differ });
  need(m.nodeIdentitySha256 === node.receipt.nodeIdentitySha256, 'UPGRADE_NODE_IDENTITY_WOULD_CHANGE');
  need(m.nodeProfileSha256 === node.profileSha256, 'UPGRADE_NODE_PROFILE_WOULD_CHANGE');

  // 7. the installed upgrader's ACCEPT, beforehand. The installed generation's own package, where the node still has it (every
  //    generation an upgrade made: upgrade\staged\<package sha>), lets the precheck compare the frozen files one by one.
  const staged = at('upgrade', 'staged', node.current.packageManifestSha256);
  const stagedManifest = await readOrNull(path.join(staged, 'package-manifest.json')).catch(() => null);
  const pre = run(nodeBin, [path.join(R, 'rollout', 'precheck.mjs'), '--root', root, '--package', packageDir, '--package-sha', first.packageManifestSha256, '--acceptance', decisionRef,
    ...(stagedManifest && sha(stagedManifest) === node.current.packageManifestSha256 ? ['--installed-package', staged] : [])], { deadline });
  const precheck = parsed(pre.last) ?? { status: 'PRECHECK_FAILED', detail: pre.stderr };
  const result = { ...base, node: node.profile.nodeName, workDir: work, packageDir, packageManifestSha256: first.packageManifestSha256,
    grantResource: `ci-resident:${node.profile.nodeName}/${first.packageManifestSha256}`, fromUpgradeOrdinal: node.current.upgradeOrdinal, precheck };
  if (!(pre.status === 0 && typeof precheck.status === 'string' && precheck.status.startsWith('PRECHECK_PASS'))) {
    if (PRECHECK_REINSTALL.includes(precheck.code)) return route(precheck.code, result);
    return { ...result, status: 'FLEET_NODE_UPGRADE_PRECHECK_REFUSED', code: precheck.code ?? null };
  }
  // 8. the node on duty: its upgrade pauses CI (the upgrader drains and pauses it), so it is the Owner's choice, never a default
  const onDuty = precheck.warnings?.includes('NODE_HOLDS_CI_ADMISSION_HAND_OVER_FIRST') === true;
  if (onDuty && !allowActiveUpgrade) return { ...result, status: 'FLEET_NODE_UPGRADE_HAND_OVER_FIRST' };
  if (onDuty) result.ciPause = true;
  if (noRequest) return { ...result, status: 'FLEET_NODE_UPGRADE_PREPARED_NOT_REQUESTED' };

  // 9. the request, by the installed tool
  const script = at('resident', node.current.residentManifestSha256, 'windows', 'request-upgrade.ps1');
  timeLeft(deadline);
  const answer = await request({ script, packageDir, packageManifestSha256: first.packageManifestSha256, decisionRef,
    ...(deadline === undefined ? {} : { deadline }) });
  return { ...result, status: 'FLEET_NODE_UPGRADE_REQUESTED', request: { requestId: answer.requestId ?? null, requestFile: answer.requestFile ?? null }, wslCapacity: applyWslCapacity(),
    ownerNextStep: 'Nothing while the Owner\'s automatic approval is on. Otherwise statusFile shows op.grant.confirmUrl at WAITING_GRANT: approve once there. Run this command again to see where the node is.' };
}

export const OK_STATUSES = Object.freeze(['FLEET_NODE_UPGRADE_REQUESTED', 'FLEET_NODE_UPGRADE_IN_PROGRESS', 'FLEET_NODE_ALREADY_AT_THIS_PACKAGE', 'FLEET_NODE_UPGRADE_PREPARED_NOT_REQUESTED']);
// The runner slot supervisor's source pin: the SHA-256 of the lines '<file> <sha256>' (each ending in LF) of the two files
// WhimwrenRunnerSlots.exe is compiled from, in this order (install-resident.ps1 step runner-slots writes the same into the receipt).
export function runnerSlotSourcesSha256(supervisorSource, jobHostSource) {
  return sha(Buffer.from(`RunnerSlotSupervisor.cs ${sha(supervisorSource)}\nCompanionJobHost.cs ${sha(jobHostSource)}\n`, 'utf8'));
}

const REINSTALL_HINT = 'This package requires a reinstall. Keep the same sealed package and use its bootstrap entry (rollout/fleet/README.md).';

// `upgrade fetch`: fetch (resumable, hash-checked), unpack, then the unpacked package's own upgrade.mjs does the upgrade. `deps` is for
// tests only: fetch options (the fake API, no waiting), the root, and a stand-in for the child process.
export async function fetchAndUpgrade(argv, deps = {}) {
  const { values } = parseArgs({ args: argv, options: { version: { type: 'string' }, work: { type: 'string' }, from: { type: 'string' }, repo: { type: 'string' },
    'no-request': { type: 'boolean' }, 'allow-active-upgrade': { type: 'boolean' } } });
  need(values.version && values.work, 'USAGE');
  const work = path.resolve(values.work);
  const { deadline, expectedArchiveSha256 } = deps;
  const fetched = await fetchPackage({ ...deps.fetch, version: values.version, dir: path.join(work, 'dl'),
    from: values.from ? path.resolve(values.from) : null, repo: values.repo ?? DEFAULT_REPO, deadline, expectedArchiveSha256 });
  const acceptance = jsonOf(await fs.readFile(fetched.acceptance));
  // shape only, no kit rule: this copy may be newer than the package (a rollback to one with no kit field); the unpacked package's own upgrade.mjs holds its own rule
  validateAcceptance(acceptance, deps.now ?? Date.now(), { requireKit: false });
  const { entries } = readArchive(await fs.readFile(fetched.artifact), fetched.artifactSha256, acceptance);   // the hash again, then the strict read
  const unpacked = path.join(work, 'unpacked');
  await fs.rm(unpacked, { recursive: true, force: true });   // this command's own scratch, so the same --work can be run again
  await extractTar(entries, unpacked);
  const script = path.join(unpacked, 'tree', ...RESIDENT.split('/'), 'rollout', 'fleet', 'upgrade.mjs');
  const args = [script, '--artifact', fetched.artifact, '--artifact-sha', fetched.artifactSha256, '--acceptance', fetched.acceptance, '--work', path.join(work, 'upgrade'),
    ...(values['no-request'] ? ['--no-request'] : []), ...(values['allow-active-upgrade'] ? ['--allow-active-upgrade'] : [])];
  timeLeft(deadline);
  const env = deadline === undefined ? undefined : { ...process.env, [DEADLINE_ENV]: String(deadline) };
  const r = (deps.runChild ?? run)(process.execPath, args, { deadline, env });
  const answer = parsed(r.last ?? '') ?? { contract: UPGRADE_CONTRACT, status: 'FLEET_NODE_UPGRADE_REFUSED', code: 'FLEET_UNPACKED_UPGRADE_NO_ANSWER', detail: failureOf({ status: r.status, stderr: r.stderr ?? '', stdout: r.stdout ?? '' }) };
  return { ...answer, fetched: { artifact: fetched.artifact, artifactSha256: fetched.artifactSha256, source: fetched.source, attempts: fetched.attempts, resumed: fetched.resumed, unpacked } };
}

// `deps` is for tests only (a fixture root, a stand-in for the installed request tool); the command line cannot reach it.
export async function main(argv, deps = {}) {
  try {
    if (argv[0] === 'fetch') return await fetchAndUpgrade(argv.slice(1), deps);
    const { values } = parseArgs({ args: argv, options: { artifact: { type: 'string' }, 'artifact-sha': { type: 'string' }, acceptance: { type: 'string' }, work: { type: 'string' },
      'no-request': { type: 'boolean' }, 'allow-active-upgrade': { type: 'boolean' } } });
    need(values.artifact && values['artifact-sha'] && values.acceptance && values.work, 'USAGE');
    const r = await upgradeNode({ ...deps, artifactPath: values.artifact, artifactSha256: values['artifact-sha'], acceptance: jsonOf(await fs.readFile(values.acceptance)),
      workDir: values.work, noRequest: values['no-request'] === true, allowActiveUpgrade: values['allow-active-upgrade'] === true });
    return r;
  } catch (e) {
    return { contract: UPGRADE_CONTRACT, status: 'FLEET_NODE_UPGRADE_REFUSED', code: e?.code ?? 'FLEET_NODE_UPGRADE_FAILED',
      detail: e?.detail ?? String(e?.message ?? e).slice(0, 300) };
  }
}

if (import.meta.main) {
  // the Windows PowerShell 5.1 children (request-upgrade.ps1, the precheck's Get-Acl) get their own module path (install.mjs)
  process.env.PSModulePath = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\Modules';
  const deadline = process.env[DEADLINE_ENV] === undefined ? undefined : Number(process.env[DEADLINE_ENV]);
  main(process.argv.slice(2), { deadline }).then(r => { console.log(JSON.stringify(r)); process.exitCode = OK_STATUSES.includes(r.status) ? 0 : 1; });
}
