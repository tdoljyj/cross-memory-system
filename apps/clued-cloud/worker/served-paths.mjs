// 489152fa B6 PR-2 (served paths, dual offer): the single source for the two
// fixed service paths. The whimwren_ path is the one the bootstrap and the
// instructions advertise; the clued_ path is the legacy alias served by the
// same handler branch with the same bytes until B8. B8 removes the two LEGACY_
// constants and everything that reads them.

/** The Agent contract (text/markdown), the address the service advertises. */
export const AGENT_CONTRACT_PATH = "/whimwren-agent.md";
/** The pre-rename address, served identically until B8. */
export const LEGACY_AGENT_CONTRACT_PATH = "/clued-agent.md";
/** The bootstrap JSON discovery path. */
export const DISCOVERY_PATH = "/.well-known/whimwren-continuity";
/** The pre-rename discovery path, served identically until B8. */
export const LEGACY_DISCOVERY_PATH = "/.well-known/clued-continuity";

/** True for the current or the legacy Agent contract path. */
export function isAgentContractPath(pathname) {
  return pathname === AGENT_CONTRACT_PATH || pathname === LEGACY_AGENT_CONTRACT_PATH;
}

/** True for the current or the legacy discovery path. */
export function isDiscoveryPath(pathname) {
  return pathname === DISCOVERY_PATH || pathname === LEGACY_DISCOVERY_PATH;
}
