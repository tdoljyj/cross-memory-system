// Old Worker secret name -> new name (Task 489152fa B5a-2). One rule, same as the code rename in apps/**:
// CLUED_X -> WHIMWREN_X; the second-origin family KOOYUMI_* -> WHIMWREN_ALT_* (a plain prefix swap would collide with
// CLUED_OAUTH_ORIGIN and CLUED_AUTHORIZATION_ISSUER_TOKEN). Names outside both families are not Worker secrets, with
// one exception kept under its own name: GITHUB_WEBHOOK_SECRET (apps/whimwren-cloud/worker/github-events-v1.ts reads it
// under that exact name on both the old and the new Worker).
const EXPLICIT = Object.freeze({
  GITHUB_WEBHOOK_SECRET: 'GITHUB_WEBHOOK_SECRET',
  KOOYUMI_OAUTH_ORIGIN: 'WHIMWREN_ALT_OAUTH_ORIGIN',
  KOOYUMI_AUTHORIZATION_ISSUER_TOKEN: 'WHIMWREN_ALT_AUTHORIZATION_ISSUER_TOKEN',
  KOOYUMI_OAUTH_KV: 'WHIMWREN_ALT_OAUTH_KV',
  KOOYUMI_UPSTREAM_ORIGIN: 'WHIMWREN_UPSTREAM_ORIGIN',
});

export function newSecretName(oldName) {
  if (Object.hasOwn(EXPLICIT, oldName)) return EXPLICIT[oldName];
  if (/^CLUED_[A-Z0-9_]+$/.test(oldName)) return oldName.replace(/^CLUED_/, 'WHIMWREN_');
  if (/^KOOYUMI_/.test(oldName)) throw new Error(`no new name defined for ${oldName}`);
  return null;
}

export const isMovableName = (name) => Object.hasOwn(EXPLICIT, name) || /^(?:CLUED|KOOYUMI)_/.test(name);