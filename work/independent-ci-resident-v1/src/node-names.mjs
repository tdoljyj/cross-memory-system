// B7-4b: the one rule that turns a node's own machine name (service, scheduled task, firewall rule, unit, exe, install
// directory) into the name the host actually carries. Code writes only the Whimwren spelling; the old Clued name is
// derived from it by the reverse of the rename map (Whimwren->Clued, whimwren->clued, WHIMWREN->CLUED).
//
// The brand is read off the object itself, never a switch or an environment variable: a root under
// WhimwrenIndependentCI (Windows) or whimwren-independent-ci (Linux) is a whimwren host, anything else is a clued host.
// Until the install root itself is switched (PR-delta, PLAN-489152fa-B7-4b 3.1.4) every host reads as clued and the
// derived names are byte for byte the old ones.
export const NODE_BRANDS = Object.freeze(['whimwren', 'clued']);
// The root fragments of the new brand. Only the fragment that is branded is written here; the old root is not.
const WHIMWREN_ROOT_MARKERS = Object.freeze(['whimwrenindependentci', 'whimwren-independent-ci']);
// brandOfRoot(root): 'whimwren' when the path lies under the new root, 'clued' otherwise (also for an empty or unknown path).
export function brandOfRoot(root) {
  const p = typeof root === 'string' ? root.replace(/\\/g, '/').toLowerCase() : '';
  return WHIMWREN_ROOT_MARKERS.some(m => p.includes(m)) ? 'whimwren' : 'clued';
}
// nodeName(name, brand): the brand's spelling of a Whimwren name. brand 'whimwren' keeps it as written; brand 'clued'
// maps the three case forms of the old prefix, nothing else.
export function nodeName(name, brand = 'clued') {
  if (typeof name !== 'string') throw new TypeError('nodeName: name must be a string');
  if (!NODE_BRANDS.includes(brand)) throw new TypeError(`nodeName: unknown brand ${brand}`);
  if (brand === 'whimwren') return name;
  return name.replace(/Whimwren/g, 'Clued').replace(/whimwren/g, 'clued').replace(/WHIMWREN/g, 'CLUED');
}
// The reverse direction, for tests and for code that carries a name of either spelling back to the Whimwren one.
export function whimwrenName(name) {
  if (typeof name !== 'string') throw new TypeError('whimwrenName: name must be a string');
  return name.replace(/Clued/g, 'Whimwren').replace(/clued/g, 'whimwren').replace(/CLUED/g, 'WHIMWREN');
}
