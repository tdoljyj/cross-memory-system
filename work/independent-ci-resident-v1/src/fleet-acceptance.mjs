export const ACCEPTANCE_CONTRACT = 'whimwren.independent-ci.fleet-node-acceptance/1';
// B7 rename: Releases published before the rename carry the pre-rename name; new documents are written with whimwren, both are read.
export const ACCEPTANCE_CONTRACT_LEGACY = 'clued.independent-ci.fleet-node-acceptance/1';
export const ACCEPTANCE_CONTRACTS = Object.freeze([ACCEPTANCE_CONTRACT, ACCEPTANCE_CONTRACT_LEGACY]);
export const REQUEST_CONTRACT = 'clued.independent-ci.fleet-node-acceptance-request/1';
export const REQUEST_FLEET_REFS = Object.freeze(['sourceAcceptanceRef', 'hostQualificationRef', 'ownerAuthorizationRef',
  'publisherQualificationRef', 'ownerPackageAcceptanceRef', 'formalRoles']);

// seal and the nodes serialize the same object in this order from the same accepted request. `contract` is the new name unless a
// reader rebuilds the bytes of a version sealed before the rename (acceptanceCandidatesOf).
export function acceptanceOf(request, { decision, receipt, acceptedAt }, contract = ACCEPTANCE_CONTRACT) {
  const f = request.fleetRefs;
  const a = { contract, version: request.version, archive_sha256: request.archive_sha256, commit: request.commit,
    repository: request.repository, ciSourceManifestSha256: request.ciSourceManifestSha256, cluedDecision: decision, acceptedAt,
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
export const acceptanceCandidatesOf = (request, answer) => ACCEPTANCE_CONTRACTS.map(contract => acceptanceOf(request, answer, contract));
