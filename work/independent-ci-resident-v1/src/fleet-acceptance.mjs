export const ACCEPTANCE_CONTRACT = 'whimwren.independent-ci.fleet-node-acceptance/1';
export const REQUEST_CONTRACT = 'whimwren.independent-ci.fleet-node-acceptance-request/1';
// Rename overlap: the newest Release sealed before the rename still carries these two; publish reads it as the previous version.
// Drop both once a Release written with the new names is the newest one.
export const REQUEST_CONTRACT_BEFORE_RENAME = 'clued.independent-ci.fleet-node-acceptance-request/1';
const DECISION_KEY_BEFORE_RENAME = 'cluedDecision';
export const REQUEST_FLEET_REFS = Object.freeze(['sourceAcceptanceRef', 'hostQualificationRef', 'ownerAuthorizationRef',
  'publisherQualificationRef', 'ownerPackageAcceptanceRef', 'formalRoles']);

// seal and the nodes serialize the same object in this order from the same accepted request. The Decision goes under
// `whimwrenDecision` unless a reader rebuilds the bytes of a version sealed before the rename (acceptanceCandidatesOf).
export function acceptanceOf(request, { decision, receipt, acceptedAt }, decisionKey = 'whimwrenDecision') {
  const f = request.fleetRefs;
  const a = { contract: ACCEPTANCE_CONTRACT, version: request.version, archive_sha256: request.archive_sha256, commit: request.commit,
    repository: request.repository, ciSourceManifestSha256: request.ciSourceManifestSha256, [decisionKey]: decision, acceptedAt,
    fleetRefs: { sourceAcceptanceRef: f.sourceAcceptanceRef, hostQualificationRef: f.hostQualificationRef, ownerAuthorizationRef: f.ownerAuthorizationRef,
      publisherQualificationRef: f.publisherQualificationRef, ownerPackageAcceptanceRef: f.ownerPackageAcceptanceRef, installationReceiptRef: receipt,
      ownerDecisionRef: decision, ownerReceiptRef: receipt, formalRoles: f.formalRoles },
    firstInstallKitSha256: request.firstInstallKitSha256 };
  if (request.ciSourceManifestSha256 === undefined) delete a.ciSourceManifestSha256;
  return a;
}

export const acceptanceBytes = a => Buffer.from(JSON.stringify(a, null, 2) + '\n');
// The acceptance under each name a reader takes, the new one first: a reader holding rebuilt bytes to a sealed hash or a published
// file picks the one that matches.
export const acceptanceCandidatesOf = (request, answer) => [acceptanceOf(request, answer), acceptanceOf(request, answer, DECISION_KEY_BEFORE_RENAME)];
