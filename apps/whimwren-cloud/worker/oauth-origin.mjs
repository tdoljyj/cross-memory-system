const CONFIGURATION_ERROR = "whimwren_oauth_configuration_invalid";

/** 489152fa B6 PR-6a: the single table of issuer slots. Every reader (this selector,
 * web-origin-routing, verify-production-oauth-config, storage-client-registration-source
 * and the Env types) derives its variable names from here instead of copying them.
 * 489152fa B8-I: the two parked slots are retired. clued.pixelgrav.com (primary:
 * WHIMWREN_OAUTH_ORIGIN, WHIMWREN_AUTHORIZATION_ISSUER_TOKEN, OAUTH_KV) and
 * kooyumi.pixelgrav.com (alt: WHIMWREN_ALT_OAUTH_ORIGIN, WHIMWREN_ALT_AUTHORIZATION_ISSUER_TOKEN,
 * WHIMWREN_ALT_OAUTH_KV) are no longer routed and no longer issuers. whimwren.com is the only
 * slot; its own origin variable, token and KV namespace are unchanged, so its grants and tokens
 * keep working. `canonical` marks the slot whose configured origin the web aliases and the
 * storage fallback point to (web-origin-routing.mjs). */
export const ISSUER_SLOTS = Object.freeze([
  Object.freeze({ key: "com", origin: "WHIMWREN_COM_OAUTH_ORIGIN",
    token: "WHIMWREN_COM_AUTHORIZATION_ISSUER_TOKEN", kv: "WHIMWREN_COM_OAUTH_KV",
    reviewedOrigin: "https://whimwren.com", productionKvBinding: true, canonical: true }),
]);

/** The in-memory fields downstream code (delegated-oauth, continuity, web-origin-routing) reads
 * for the issuer selected for this request. They are filled only from a slot, never from the
 * deployment: a WHIMWREN_OAUTH_ORIGIN, WHIMWREN_AUTHORIZATION_ISSUER_TOKEN or OAUTH_KV that the
 * deployment still carries (a var kept by `wrangler deploy --keep-vars`, the old secret) is
 * dropped before selection and never selects an issuer. */
export const SELECTED_ISSUER = Object.freeze({
  origin: "WHIMWREN_OAUTH_ORIGIN", token: "WHIMWREN_AUTHORIZATION_ISSUER_TOKEN", kv: "OAUTH_KV",
});

export class OAuthOriginConfigurationError extends Error {
  constructor() {
    super(CONFIGURATION_ERROR);
    this.name = "OAuthOriginConfigurationError";
    this.code = CONFIGURATION_ERROR;
  }
}

function parsedOrigin(value) {
  if (typeof value !== "string" || !value) return null;
  try { return new URL(value); } catch { return null; }
}

function namespace(value) {
  return value !== null && typeof value === "object" &&
    ["get", "put", "delete", "list"].every(method => typeof value[method] === "function");
}

/** Select deployment-owned OAuth configuration, without moving an existing grant.
 * A request on a slot's origin gets that slot's origin, token and KV under the selected
 * field names; any other request gets an env with no selected issuer. */
export function selectOAuthOrigin(request, env) {
  const origin = new URL(request.url).origin;
  const unselected = { ...env };
  delete unselected[SELECTED_ISSUER.origin];
  delete unselected[SELECTED_ISSUER.token];
  delete unselected[SELECTED_ISSUER.kv];
  for (const slot of ISSUER_SLOTS) {
    const configured = env[slot.origin];
    const candidate = parsedOrigin(configured);
    if (!candidate || origin !== candidate.origin) continue;

    // A broken slot configuration refuses only its own origin.
    const token = env[slot.token];
    const storage = env[slot.kv];
    if (candidate.protocol !== "https:" || candidate.origin !== configured ||
        typeof token !== "string" || !token.trim() || !namespace(storage)) {
      throw new OAuthOriginConfigurationError();
    }
    return { ...unselected, [SELECTED_ISSUER.origin]: origin, [SELECTED_ISSUER.token]: token,
      [SELECTED_ISSUER.kv]: storage };
  }
  return unselected;
}
