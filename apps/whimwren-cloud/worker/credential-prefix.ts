/** 489152fa B6 PR-3a + PR-3b: single source for the credential prefixes the Worker uses.
 *
 * Lease keys and P5 session tokens are checked under both the old `clued_`
 * prefix and the new `whimwren_` prefix. Binding tokens (`bnd`) are accepted
 * under `whimwren_bnd_` only since B8-J: every live old-prefix Binding was
 * replaced or revoked first.
 */

/** Accepted Binding-token prefixes. */
export const BINDING_TOKEN_PREFIXES = ["whimwren_bnd_"] as const;
/** The prefix the Worker issues (delegated-oauth.ts, discovery metadata). */
export const ISSUED_BINDING_TOKEN_PREFIX = "whimwren_bnd_";

/** A Binding token used as an Authorization bearer (32+ base64url/hex chars). */
export const BND_TOKEN_RE = /^whimwren_bnd_[A-Za-z0-9_-]{32,}$/;
/** The 64-hex delegated-OAuth Binding secret kept in the encrypted grant props. */
export const BND_HEX_RE = /^whimwren_bnd_[a-f0-9]{64}$/;
/** True when the value is an accepted Binding token. */
export function isBindingToken(token: unknown): token is string {
  return typeof token === "string" && BND_TOKEN_RE.test(token);
}
/** True when the value starts with an accepted Binding-token prefix (no format check). */
export function hasBindingTokenPrefix(token: unknown): token is string {
  return typeof token === "string" && BINDING_TOKEN_PREFIXES.some(prefix => token.startsWith(prefix));
}
/** True when the value looks like a Binding token of any prefix, retired ones
 *  included. Account-only entries refuse these up front, so a retired Binding
 *  token is never read as an account JWT and never forwarded to the auth API. */
export function looksLikeBindingToken(token: unknown): token is string {
  return typeof token === "string" && /^[a-z0-9]+_bnd_/.test(token);
}

/** Work-claim private lease key, as a JSON Schema `pattern` string.
 *  Spelled as two alternatives so the published schema still carries the old
 *  prefix verbatim (B6 PR-1 T2 pins it); the accepted language is exactly
 *  `clued_lk_` or `whimwren_lk_` followed by 64 hex digits. */
export const LEASE_KEY_PATTERN = "^(?:whimwren_lk_[0-9a-f]{64}|clued_lk_[0-9a-f]{64})$";
/** The same rule as a RegExp. */
export const LEASE_KEY_RE = new RegExp(LEASE_KEY_PATTERN);

/** P5 session token, as a JSON Schema `pattern` string (same shape as lk). */
export const P5_SESSION_PATTERN = "^(?:whimwren_p5s_[0-9a-f]{64}|clued_p5s_[0-9a-f]{64})$";
/** The same rule as a RegExp. */
export const P5_SESSION_RE = new RegExp(P5_SESSION_PATTERN);

/** Every credential prefix a database migration issues as `'clued_<prefix>'||`.
 *  N5 of the PR-3a plan scans the migrations against this inventory so a new
 *  prefix cannot appear unclassified. */
export const CREDENTIAL_PREFIX_CLASSES = {
  /** Agent-side credentials: checked as both prefixes since PR-3a, issued as
   *  `whimwren_` from PR-3b (in the database). */
  dualAccepted: ["ses", "lk", "p5s"],
  /** Issued and accepted as `whimwren_` only (delegated OAuth in the Worker,
   *  headless in the database from 20261224231000). */
  publicOnly: ["bnd"],
  /** Issued and checked on the node side only; dual acceptance arrives with B7. */
  nodeSidePendingB7: ["ci", "hbt", "hbc", "brl", "brh", "rfo"],
  /** One-time short commands switched to `whimwren_` by PR-3c in the same
   *  migration as PR-3b (no consumer pins the old prefix). */
  oneTimeRenamed: ["wch", "ogr", "apc"],
  /** One-time tokens still on `clued_`: a consumer outside the PR-3c change
   *  set pins the old prefix (inv, srp) or an existing assertion does
   *  (cft, cpt, cwt, wce, wcm); `oaa` has no live issuing function left
   *  (replaced by 20261013023000). They move in B8. */
  oneTimePendingB8: ["inv", "cft", "cpt", "cwt", "wce", "wcm", "srp", "oaa"],
} as const;

/** All 21 database-issued credential prefixes, classified. */
export const CREDENTIAL_PREFIXES: readonly string[] = [
  ...CREDENTIAL_PREFIX_CLASSES.dualAccepted,
  ...CREDENTIAL_PREFIX_CLASSES.publicOnly,
  ...CREDENTIAL_PREFIX_CLASSES.nodeSidePendingB7,
  ...CREDENTIAL_PREFIX_CLASSES.oneTimeRenamed,
  ...CREDENTIAL_PREFIX_CLASSES.oneTimePendingB8,
];
