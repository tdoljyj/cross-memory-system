// Pure resident-side twin of Source resident-v2/prepare-record.mjs#validateNodeProfile.
// The resident is installed separately from CI Source; never import across those installed roots.
import { check, digest, HEX64 } from './canonical.mjs';

export const NODE_PROFILE_CONTRACT = 'whimwren.independent-ci.node-profile/1';
// B7 rename: profiles written before the rename (installed records, published packages) carry the clued name; both are read.
export const NODE_PROFILE_CONTRACT_LEGACY = 'clued.independent-ci.node-profile/1';
export const NODE_PROFILE_CONTRACTS = Object.freeze([NODE_PROFILE_CONTRACT, NODE_PROFILE_CONTRACT_LEGACY]);
export const NODE_PROFILE_KEYS = Object.freeze(['contract', 'nodeName', 'hostname', 'ownerSid', 'ownerProfileDirectory', 'controllerSid', 'runnerService', 'mutationMutex', 'wslDistribution']);
const SID = /^S-1-5-21-\d{1,10}-\d{1,10}-\d{1,10}-(\d{1,10})$/;
// B7 control-machine rename, step 1: the controller's Windows names, one row per brand; the same rows as Source
// resident-v2/prepare-record.mjs#CONTROL_NAMES (independent-ci-v1/test/resident-v2-node-profile.test.mjs holds them equal). The live control nodes run
// the Whimwren row until their reinstall; a profile is all one brand (its runner service and its mutex name the same row).
export const LEGACY_CONTROL_BRAND = 'clued';
export const CONTROL_NAMES = Object.freeze({
  whimwren: Object.freeze({ controllerAccount: 'whimwren-control', runnerServicePrefix: 'actions.runner.tdoljyj-cross-memory-system.whimwren-ci-', mutationMutexPrefix: 'Global\\WhimwrenControlControllerMutationV1-' }),
  clued: Object.freeze({ controllerAccount: 'clued-control', runnerServicePrefix: 'actions.runner.tdoljyj-cross-memory-system.clued-ci-', mutationMutexPrefix: 'Global\\CluedControlControllerMutationV1-' }),
});
const RUNNER_SUFFIX = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;
export function controlBrandOf(n) {
  const controller = n !== null && typeof n === 'object' && typeof n.controllerSid === 'string' ? SID.exec(n.controllerSid) : null;
  if (!controller || typeof n.runnerService !== 'string' || typeof n.mutationMutex !== 'string' || typeof n.hostname !== 'string') return null;
  for (const [brand, row] of Object.entries(CONTROL_NAMES)) {
    if (n.runnerService.startsWith(row.runnerServicePrefix) && RUNNER_SUFFIX.test(n.runnerService.slice(row.runnerServicePrefix.length))
      && n.mutationMutex === `${row.mutationMutexPrefix}${n.hostname}-${controller[1]}`) return brand;
  }
  return null;
}
export const controllerAccountOf = n => CONTROL_NAMES[controlBrandOf(n)]?.controllerAccount ?? null;
export function validateNodeProfile(n) {
  check(n !== null && typeof n === 'object' && Object.getPrototypeOf(n) === Object.prototype
    && Object.keys(n).sort().join('|') === [...NODE_PROFILE_KEYS].sort().join('|')
    && NODE_PROFILE_KEYS.every(k => typeof n[k] === 'string') && NODE_PROFILE_CONTRACTS.includes(n.contract), 'NODE_PROFILE_FIELDS_REQUIRED');
  const owner = SID.exec(n.ownerSid), controller = SID.exec(n.controllerSid);
  check(/^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/.test(n.nodeName) && /^[A-Z0-9](?:[A-Z0-9-]{0,13}[A-Z0-9])?$/.test(n.hostname)
    && owner && controller && n.ownerSid !== n.controllerSid && Number(controller[1]) >= 1000
    && /^C:\\Users\\[A-Za-z0-9](?:[A-Za-z0-9._-]{0,62}[A-Za-z0-9])?$/.test(n.ownerProfileDirectory)
    && controlBrandOf(n) !== null
    && /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,62}[A-Za-z0-9])?$/.test(n.wslDistribution), 'NODE_PROFILE_INVALID');
  return n;
}
export const nodeProfileSha256 = n => digest(validateNodeProfile(n));
export function pinnedNodeProfile(node, expected) {
  check(HEX64.test(expected ?? '') && nodeProfileSha256(node) === expected, 'NODE_PROFILE_PIN_CHANGED');
  return Object.freeze({ ...node });
}
