import { migrationTreeDigest } from '../../work/independent-ci-resident-v1/rollout/fleet/previous-interface-check.mjs';

const contract = 'whimwren.fleet-previous-interface.v1';
const sha = /^[0-9a-f]{40}$/;
const digest = /^[0-9a-f]{64}$/;
const exact = (value, keys) => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).sort().join(',') === [...keys].sort().join(',');

// The preflight run's record step receives this output only from its own
// successful replay step. Bind it to that run and commit before it is
// recorded; the database holds the predecessor to the latest sealed package.
export function verifyInterfaceEvidence(env) {
  const missing = 'FLEET_DELIVERY_PREVIOUS_INTERFACE_EVIDENCE_REQUIRED';
  const mismatch = 'FLEET_DELIVERY_PREVIOUS_INTERFACE_EVIDENCE_MISMATCH';
  if (!env.FLEET_INTERFACE_RESULT) throw new Error(missing);
  let result;
  try { result = JSON.parse(env.FLEET_INTERFACE_RESULT); } catch { throw new Error(missing); }
  const commit = env.GITHUB_SHA;
  if (result?.contract !== contract || result.status !== 'PASS' || result.runId !== env.GITHUB_RUN_ID ||
      !/^[1-9][0-9]{0,19}$/.test(result.runId ?? '') || env.GITHUB_RUN_ATTEMPT !== '1' ||
      !sha.test(commit ?? '') || result.workflowCommit !== commit ||
      !exact(result.candidate, ['repository', 'commit']) || result.candidate.repository !== env.GITHUB_REPOSITORY ||
      result.candidate.commit !== commit || !Number.isSafeInteger(result.checkedAt) || !digest.test(result.migrationsSha256 ?? '') ||
      !exact(result.previous, ['repository', 'version', 'commit', 'archiveSha256', 'requestSha256', 'acceptanceSha256']) ||
      !sha.test(result.previous.commit ?? '') || result.previous.commit === commit) {
    throw new Error(mismatch);
  }
  if (result.migrationsSha256 !== migrationTreeDigest(commit)) throw new Error(mismatch);
  const { candidate, previous, migrationsSha256, workflowCommit, runId, checkedAt } = result;
  return { contract, status: 'PASS', candidate, previous, migrationsSha256, checkedAt, workflowCommit, runId };
}
