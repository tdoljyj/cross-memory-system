// 489152fa B6 PR-2 (served paths): the single source for the two fixed
// service paths. B8-H removed the pre-rename aliases /clued-agent.md and
// /.well-known/clued-continuity: they are now ordinary unknown paths (404).

/** The Agent contract (text/markdown), the address the service advertises. */
export const AGENT_CONTRACT_PATH = "/whimwren-agent.md";
/** The bootstrap JSON discovery path. */
export const DISCOVERY_PATH = "/.well-known/whimwren-continuity";

/** True for the Agent contract path. */
export function isAgentContractPath(pathname) {
  return pathname === AGENT_CONTRACT_PATH;
}

/** True for the discovery path. */
export function isDiscoveryPath(pathname) {
  return pathname === DISCOVERY_PATH;
}
