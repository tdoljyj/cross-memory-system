const CONFIGURATION_ERROR = "kooyumi_oauth_configuration_invalid";

/** 489152fa B6 PR-6a: the single table of issuer slots. Every reader (this selector,
 * web-origin-routing, verify-production-oauth-config, storage-client-registration-source
 * and the Env types) derives its variable names from here instead of copying them.
 * The whimwren.com slot is inert until its three variables are configured.
 * 489152fa B8-I step 1: the primary slot's domain (clued.pixelgrav.com) is no longer routed, so
 * no request reaches it; its variables, token and KV stay as they are (nothing moves between
 * slots, and step 2 retires the slot structure). `canonical` marks the slot whose configured
 * origin the web aliases and the storage fallback point to (web-origin-routing.mjs).
 * 489152fa B8-I step 2: the alt slot's domain (kooyumi.pixelgrav.com) is no longer routed either
 * and is parked the same way: its variables, token and KV stay as they are and nothing moves to
 * the com slot. Only the canonical com slot (whimwren.com) is reachable; removing the two parked
 * slots from this table is a later cleanup. */
export const ISSUER_SLOTS = Object.freeze([
  Object.freeze({ key: "primary", origin: "WHIMWREN_OAUTH_ORIGIN",
    token: "WHIMWREN_AUTHORIZATION_ISSUER_TOKEN", kv: "OAUTH_KV",
    reviewedOrigin: "https://clued.pixelgrav.com", productionKvBinding: false, canonical: false }),
  Object.freeze({ key: "alt", origin: "WHIMWREN_ALT_OAUTH_ORIGIN",
    token: "WHIMWREN_ALT_AUTHORIZATION_ISSUER_TOKEN", kv: "WHIMWREN_ALT_OAUTH_KV",
    reviewedOrigin: "https://kooyumi.pixelgrav.com", productionKvBinding: false, canonical: false }),
  Object.freeze({ key: "com", origin: "WHIMWREN_COM_OAUTH_ORIGIN",
    token: "WHIMWREN_COM_AUTHORIZATION_ISSUER_TOKEN", kv: "WHIMWREN_COM_OAUTH_KV",
    reviewedOrigin: "https://whimwren.com", productionKvBinding: true, canonical: true }),
]);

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

/** Select deployment-owned OAuth configuration, without moving an existing grant. */
export function selectOAuthOrigin(request, env) {
  const origin = new URL(request.url).origin;
  // A broken optional configuration must never take the existing issuer offline.
  // Configuring the same origin leaves the optional issuer disabled: slots are
  // visited in table order and an origin already claimed by an earlier slot is
  // never re-selected, so one broken slot can only refuse its own origin.
  if (origin === env[ISSUER_SLOTS[0].origin]) return env;
  for (let index = 1; index < ISSUER_SLOTS.length; index += 1) {
    const slot = ISSUER_SLOTS[index];
    const configured = env[slot.origin];
    const candidate = parsedOrigin(configured);
    if (!candidate || origin !== candidate.origin) continue;

    const earlier = ISSUER_SLOTS.slice(0, index);
    const token = env[slot.token];
    const storage = env[slot.kv];
    if (candidate.protocol !== "https:" || candidate.origin !== configured ||
        earlier.some(other => candidate.origin === parsedOrigin(env[other.origin])?.origin) ||
        typeof token !== "string" || !token.trim() || earlier.some(other => token === env[other.token]) ||
        !namespace(storage) || earlier.some(other => storage === env[other.kv])) {
      throw new OAuthOriginConfigurationError();
    }
    return { ...env, [ISSUER_SLOTS[0].origin]: origin, [ISSUER_SLOTS[0].token]: token, [ISSUER_SLOTS[0].kv]: storage };
  }
  return env;
}
