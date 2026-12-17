// Task 99015598: the static gate of the delegated OAuth configuration, run first in wrangler's build.command so a
// release uploads nothing when the configuration is wrong.
//
// The two names checked here were console plain-text vars of the predecessor Worker (clued-cloud) and travelled with
// neither the secrets (the migration carries secret_text only) nor wrangler.production.jsonc, so the new Worker
// whimwren-cloud started with both empty: the delegated OAuth flag read `false` and the issuer address was undefined.
// The contract they are held to is the one the Worker reads:
//   worker/delegated-oauth.ts:40     WHIMWREN_DELEGATED_OAUTH_V12 === 'true' (exact string, not TRUE/1/yes/boolean)
//   worker/delegated-oauth.ts:47-48  WHIMWREN_OAUTH_ORIGIN: https: and url.origin === the value as written
//   worker/oauth-origin.mjs:33-34    WHIMWREN_ALT_OAUTH_ORIGIN: same shape, and not the same origin (else 503)
// Every message is production_release_blocked:<code>:<name> and carries names only, never a value.
import { readFile } from 'node:fs/promises';
import ts from 'typescript';

const configFile = new URL('../wrangler.production.jsonc', import.meta.url);

const FLAG = 'WHIMWREN_DELEGATED_OAUTH_V12';
const ORIGIN = 'WHIMWREN_OAUTH_ORIGIN';
const ALT = 'WHIMWREN_ALT_OAUTH_ORIGIN';

const block = (code, name) => new Error(`production_release_blocked:${code}:${name}`);
const exactHttpsOrigin = (value) => {
  if (typeof value !== 'string' || !value) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.origin === value ? url.origin : null;
  } catch { return null; }
};

export function verifyProductionOAuthConfig(text) {
  const { config, error } = ts.parseConfigFileTextToJson('wrangler.production.jsonc', text);
  if (error) throw new Error('production_release_blocked:wrangler_config_invalid');
  const vars = config?.vars && typeof config.vars === 'object' && !Array.isArray(config.vars) ? config.vars : {};
  if (vars[FLAG] !== 'true') throw block('delegated_oauth_flag_missing', FLAG);
  const origin = exactHttpsOrigin(vars[ORIGIN]);
  if (!origin) throw block('oauth_origin_invalid', ORIGIN);
  if (!Object.hasOwn(vars, ALT)) throw block('alt_oauth_origin_missing', ALT);
  const alt = exactHttpsOrigin(vars[ALT]);
  if (!alt) throw block('alt_oauth_origin_invalid', ALT);
  if (alt === origin) throw block('oauth_origin_not_distinct', ALT);
  return config;
}

if (import.meta.main) {
  verifyProductionOAuthConfig(await readFile(configFile, 'utf8'));
}
