// A node's own machine names (service, scheduled task, firewall rule, unit, exe, install directory) have one spelling,
// the Whimwren one. Whimwren rename, round C: B7-4b derived an old spelling for a node under the old install root; that
// root exists on no node (both nodes checked 2026-12-25), so nothing is derived any more. brandOfRoot and nodeName stay
// as the call seam the callers (and src/companion-heartbeat.mjs) use: every root is whimwren, every name is as written.
export const NODE_BRANDS = Object.freeze(['whimwren']);
// brandOfRoot(root): always 'whimwren'.
export function brandOfRoot(root) {
  return 'whimwren';
}
// nodeName(name, brand): the name as written.
export function nodeName(name, brand = 'whimwren') {
  if (typeof name !== 'string') throw new TypeError('nodeName: name must be a string');
  if (!NODE_BRANDS.includes(brand)) throw new TypeError(`nodeName: unknown brand ${brand}`);
  return name;
}
