// The previous version's sealed first-install kit and formal role material, when they were sealed before the rename (task e9fee7fc):
// every reader takes only the new names, so publish renames the fixed list of fields below, and nothing else. The template's
// qualification signatures stay as they were signed (they are verified here first; reinstall/linux/tools/sign-first-qualification.mjs
// restores the one path they were signed over). A clued name anywhere the list and the kept places do not cover is refused, all named at once.
// TRANSITION: delete this module once the first kit under the new names is sealed: from then on every previous kit is a new-name one.
// The linux-version-facts/1 reading in install.mjs is permanent and stays.
import { createHash, verify } from 'node:crypto';
import { readLegacyLinuxFacts } from './install.mjs';
import { Refused } from './ports.mjs';
import { pyCanonical, pyDumps, pyLoads } from './pyjson.mjs';
import { canonicalJson, ROLES } from '../../reinstall/linux/tools/sign-qualification.mjs';
import { POLICY_CONTRACTS } from '../../src/policy.mjs';
import { COMPANION_CONFIG_CONTRACT } from '../../src/companion.mjs';

const OLD_KIT = 'clued.independent-ci.fleet-node-first-install-kit/1';
const NEW_KIT = 'whimwren.independent-ci.fleet-node-first-install-kit/1';
const OLD_NODE = '/var/lib/clued-independent-ci/toolchain-build-legacy-v1/node';
const OLD_TRIVY_CACHE = '/var/lib/clued-independent-ci-trivy-cache';
const NEW_TRIVY_CACHE = '/var/lib/whimwren-independent-ci-trivy-cache';
const OLD_ROOTS = Object.freeze({
  '/var/lib/clued-independent-ci/': '/var/lib/whimwren-independent-ci/',
  '/opt/clued-independent-ci/': '/opt/whimwren-independent-ci/',
  '/etc/clued-independent-ci/': '/etc/whimwren-independent-ci/',
});
const OLD_WINDOWS_ROOT = Object.freeze({ 'C:\\ProgramData\\CluedIndependentCI\\': 'C:\\ProgramData\\WhimwrenIndependentCI\\' });
const ROLE_PATHS = Object.freeze(['entryFile', 'nodeExecutable', 'publicKeyFile', 'qualificationFile', 'runsRoot', 'signingKeyFile',
  'sourceManifestFile', 'trustedSourceDirectory', 'workspaceRoot']);
const UNITS = Object.freeze({ workerUnit: 'ci-worker@.service', wsprepUnit: 'ci-wsprep@.service', archiveUnit: 'ci-archive@.service' });

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const b64 = bytes => Buffer.from(bytes).toString('base64');
const textOf = value => Buffer.from(value, 'base64').toString('utf8').replace(/^\uFEFF/, '');
const isRecord = v => v !== null && typeof v === 'object' && !Array.isArray(v);

// object[key] is renamed only when it is exactly the old value, or starts with one of the old roots
const exactly = (object, key, from, to) => { if (isRecord(object) && object[key] === from) object[key] = to; };
function underRoot(object, key, roots) {
  const value = isRecord(object) ? object[key] : undefined;
  const old = typeof value === 'string' && Object.keys(roots).find(root => value.startsWith(root));
  if (old) object[key] = roots[old] + value.slice(old.length);
}

// Where a clued name stays: the signed history of the template node (it is compared byte for byte or signature for signature with what
// the node was), ids, and the values the new node's own inputs replace (install.mjs nodeInputs).
const KEPT = [/^roles\.[^.]+\.policy\.(runtimeIdentity|image|keyId)$/, /^roles\.[^.]+\.qualification\.(signature$|payload\.(runtimeIdentity|image|keyId)$)/,
  /^policy\.node\./, /^policy\.linux\.distribution$/, /^companion\.companion\.distribution$/, /^companion\.companion\.node\./,
  /^template\.(publicKeyPem|keyId)$/, /^images\./];

function oldNames(value, at, left) {
  if (typeof value === 'string') {
    if (/clued/i.test(value) && !KEPT.some(k => k.test(at)) && !(at.startsWith('fleetRefs.') && value.startsWith('/opt/clued-tools/'))) left.push(at);
  } else if (value !== null && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      const to = `${at}.${key}`;
      if (/clued/i.test(key) && !KEPT.some(k => k.test(to))) left.push(to);
      oldNames(item, to, left);
    }
  }
}

function renameFleetRefs(fleetRefs) {
  const refs = structuredClone(fleetRefs);
  exactly(refs?.formalRoles?.trivy?.formalTrivy, 'cacheRoot', OLD_TRIVY_CACHE, NEW_TRIVY_CACHE);
  underRoot(refs?.formalRoles?.['contract-placement']?.command, 'executable', OLD_ROOTS);
  return refs;
}

function renameKit(kit) {
  const t = kit.template;
  const roles = {}, unsigned = [], notTheFacts = [];
  const facts = pyLoads(textOf(t.versionFacts));
  // everything is judged over the bytes as sealed, before any of them changes
  for (const role of ROLES) {
    const policyBytes = Buffer.from(t.roles[`${role}.json`], 'base64'), qualificationBytes = Buffer.from(t.roles[`${role}.qualification.json`], 'base64');
    if (sha(policyBytes) !== facts.roles?.[role]?.policySha256 || sha(qualificationBytes) !== facts.roles?.[role]?.qualificationSha256) notTheFacts.push(role);
    const signed = JSON.parse(qualificationBytes.toString('utf8'));
    if (!verify(null, Buffer.from(canonicalJson(signed.payload)), t.publicKeyPem, Buffer.from(String(signed.signature), 'base64'))) unsigned.push(role);
    roles[role] = { policy: pyLoads(policyBytes.toString('utf8')), qualification: pyLoads(qualificationBytes.toString('utf8')) };
  }
  if (notTheFacts.length) throw new Refused('PREPARE_SEALED_TEMPLATE_REFUSED', { where: 'kit roles are not the ones its version facts name', roles: notTheFacts });
  if (unsigned.length) throw new Refused('PREPARE_SEALED_TEMPLATE_SIGNATURE_REFUSED', { roles: unsigned });

  kit.contract = NEW_KIT;
  exactly(kit.record, 'controllerAccount', 'clued-control', 'whimwren-control');
  const newFacts = readLegacyLinuxFacts(facts);
  for (const role of ROLES) {
    const { policy, qualification } = roles[role];
    for (const key of ROLE_PATHS) underRoot(policy, key, OLD_ROOTS);
    exactly(qualification.payload, 'nodeExecutable', OLD_NODE, OLD_NODE.replace('clued', 'whimwren'));
    const policyBytes = Buffer.from(pyCanonical(policy) + '\n'), qualificationBytes = Buffer.from(pyCanonical(qualification) + '\n');
    t.roles[`${role}.json`] = b64(policyBytes);
    t.roles[`${role}.qualification.json`] = b64(qualificationBytes);
    Object.assign(newFacts.roles[role], { policySha256: sha(policyBytes), qualificationSha256: sha(qualificationBytes) });
  }
  t.versionFacts = b64(pyDumps(newFacts));

  const policy = pyLoads(textOf(kit.config.policy)), companion = pyLoads(textOf(kit.config.companion));
  const contract = POLICY_CONTRACTS.find(name => name.replace(/^whimwren\./, 'clued.') === policy.contract);
  if (contract) policy.contract = contract;
  for (const [key, unit] of Object.entries(UNITS)) exactly(policy.linux, key, `clued-${unit}`, `whimwren-${unit}`);
  const c = companion.companion;
  exactly(c, 'contract', COMPANION_CONFIG_CONTRACT.replace(/^whimwren\./, 'clued.'), COMPANION_CONFIG_CONTRACT);
  for (const key of ['relayScript', 'bundleScript', 'windowsSpool']) underRoot(c, key, OLD_WINDOWS_ROOT);
  exactly(c, 'linuxTool', '/opt/clued-independent-ci/resident-v1/bin/clued-ci-resident-linux', '/opt/whimwren-independent-ci/resident-v1/bin/whimwren-ci-resident-linux');
  kit.config.policy = b64(pyCanonical(policy));
  kit.config.companion = b64(pyCanonical(companion));
  return { roles, facts: newFacts, policy, companion };
}

// { kitBytes, fleetRefs } of the previous version -> the same under the new names; a kit not sealed under the old names comes back as
// it is, byte for byte (the caller's readKit judges it).
export function renameSealedTemplate({ kitBytes, fleetRefs }) {
  let kit;
  try { kit = JSON.parse(kitBytes.toString('utf8')); } catch { return { kitBytes, fleetRefs }; }
  if (kit?.contract !== OLD_KIT) return { kitBytes, fleetRefs };
  let documents;
  try { documents = renameKit(kit); } catch (error) {
    if (error instanceof Refused) throw error;
    throw new Refused('PREPARE_SEALED_TEMPLATE_REFUSED', { where: 'the sealed kit cannot be read', error: error.name });
  }
  const refs = renameFleetRefs(fleetRefs);
  const { versionFacts: _f, roles: _r, formalSourceManifest: _m, ...template } = kit.template;
  const { policy: _p, companion: _c, ...config } = kit.config;
  const left = [];
  for (const [key, item] of Object.entries({ ...kit, template, config })) oldNames(item, key, left);
  oldNames(documents.facts, 'versionFacts', left);
  oldNames(documents.roles, 'roles', left);
  oldNames(documents.policy, 'policy', left);
  oldNames(documents.companion, 'companion', left);
  oldNames(refs?.formalRoles, 'fleetRefs.formalRoles', left);
  if (left.length) throw new Refused('PREPARE_SEALED_TEMPLATE_OLD_NAME_REFUSED', { left });
  return { kitBytes: Buffer.from(JSON.stringify(kit) + '\n'), fleetRefs: refs };
}
