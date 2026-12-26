// The two kinds of pause (Task cce9f983, DESIGN §34.12), the one place that says which a PAUSED.json source or a pause request is.
//
// A window is a pause whose sender confirms and lifts it itself, and handles "someone else's pause" on its own:
//   'upgrade'   the upgrader's (upgrader/src/resident-ports.mjs#pauseRequestBytes): the reason `resident-upgrade <opId> <seq>` AND
//               the request's digest equal to those exact canonical bytes; other bytes under that reason are not the upgrader's;
//   'reinstall' a reinstall's hold after install or its W1 before the Linux switch (rollout/fleet/install.mjs#reasonsOf), any version,
//               a long one as its digest form h + 32 hex.
// Everything else is a latch ('latch'): the Owner's, the ruleset backstop's, stage 10's, an unknown sender's, a torn PAUSED.json.
// Only the Owner lifts a latch, through owner\.
//
// PAUSED.json keeps its shape ({ at, source: { reason, requestSha256 } }); every reader reads only its digest, the reason and the
// request digest, and so does this.
import { canonicalJson, sha256 } from './canonical.mjs';
import { brandOfRoot, nodeName } from './node-names.mjs';

export const PAUSE_CONTRACT = 'whimwren.independent-ci.resident-pause/1';
// B7: a pause request written under the old name (docs/maintenance/independent-ci.md, other writers not yet renamed) is still taken.
export const PAUSE_CONTRACTS = Object.freeze([PAUSE_CONTRACT, 'whimwren.independent-ci.resident-pause/1']);
export const PAUSE_KINDS = Object.freeze(['upgrade', 'reinstall', 'latch']);
// PR-A (task 53326f79, plan S8 癸′-2 2.1): executor.mjs owned the Owner's two resumes and went with the old road. The slimmed resident
// keeps both doors (the fleet reinstall's Resume and the upgrader's own resume), so their contracts live here, unchanged.
export const RESUME_CONTRACT = 'whimwren.independent-ci.resident-owner-resume/1';
// B7-4b: the name the upgrader resumes under follows the node's brand, read off the install root (the old root until PR-delta).
export const UPGRADE_RESUMED_BY = nodeName('WhimwrenCIUpgrader', brandOfRoot('C:\\ProgramData\\WhimwrenIndependentCI\\resident'));

const UPGRADE_REASON = /^resident-upgrade [0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12} [1-9][0-9]{0,2}$/;
const REINSTALL_REASON = /^fleet-node-reinstall-[a-z0-9-]{1,80}-(?:hold-after-install|w1-before-linux-switch)$/;

// The exact bytes a pause request with this reason has when written canonically (the upgrader writes it so).
const canonicalRequestSha256 = reason => sha256(Buffer.from(canonicalJson({ contract: PAUSE_CONTRACT, reason }) + '\n'));

export function pauseKind(source) {
  const reason = source?.reason;
  if (typeof reason !== 'string') return 'latch';
  if (UPGRADE_REASON.test(reason)) return source.requestSha256 === canonicalRequestSha256(reason) ? 'upgrade' : 'latch';
  return REINSTALL_REASON.test(reason) ? 'reinstall' : 'latch';
}
