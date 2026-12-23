// Task 99015598: the static gate of the delegated OAuth configuration, run first in wrangler's build.command so a
// release uploads nothing when the configuration is wrong.
//
// The two names checked here were console plain-text vars of the predecessor Worker (clued-cloud) and travelled with
// neither the secrets (the migration carries secret_text only) nor wrangler.production.jsonc, so the new Worker
// whimwren-cloud started with both empty: the delegated OAuth flag read `false` and the issuer address was undefined.
// The contract they are held to is the one the Worker reads:
//   worker/delegated-oauth.ts:48      WHIMWREN_DELEGATED_OAUTH_V12 === 'true' (exact string, not TRUE/1/yes/boolean)
//   worker/oauth-origin.mjs           every issuer slot (489152fa B8-I: only WHIMWREN_COM_OAUTH_ORIGIN): https: and
//                                     url.origin === the value as written, its own KV binding, distinct origins
//   worker/delegated-oauth.ts         reads the selected issuer (WHIMWREN_OAUTH_ORIGIN, OAUTH_KV), which
//                                     selectOAuthOrigin fills from a slot only; the configuration may not declare
//                                     those names itself (489152fa B8-I retired the slot that used them)
// Four more console plain-text vars were lost the same way, and with them whole MCP tool groups (publicMcpTools in
// worker/continuity.ts filters on them): PROJECT_VIEWS_V2 (clued_record_list/record_mutate),
// WHIMWREN_DEVELOPMENT_CONTEXT_V14 (clued_context*), WHIMWREN_OWNER_REQUESTS_V1 (clued_owner_request) and
// WHIMWREN_STORAGE_BINARY_V1 (clued_storage_upload_begin). Each must be the exact string 'true'.
// Every message is production_release_blocked:<code>:<name> and carries names only, never a value.
import { readFile } from 'node:fs/promises';
import ts from 'typescript';
import { ISSUER_SLOTS, SELECTED_ISSUER } from '../worker/oauth-origin.mjs';

const configFile = new URL('../wrangler.production.jsonc', import.meta.url);

const FLAG = 'WHIMWREN_DELEGATED_OAUTH_V12';
// 489152fa B6 PR-6a: every issuer variable name below comes from the single slot table.
const TOOL_FLAGS = ['PROJECT_VIEWS_V2', 'WHIMWREN_DEVELOPMENT_CONTEXT_V14', 'WHIMWREN_OWNER_REQUESTS_V1',
  'WHIMWREN_STORAGE_BINARY_V1'];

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
  const bindings = Array.isArray(config?.kv_namespaces)
    ? config.kv_namespaces.filter(item => item && typeof item === 'object').map(item => item.binding) : [];
  if (vars[FLAG] !== 'true') throw block('delegated_oauth_flag_missing', FLAG);
  // 489152fa B8-I: the selected-issuer names are filled in memory from a slot; declaring them here
  // would bring back the retired clued.pixelgrav.com slot's configuration.
  if (Object.hasOwn(vars, SELECTED_ISSUER.origin)) throw block('retired_oauth_origin_present', SELECTED_ISSUER.origin);
  if (bindings.includes(SELECTED_ISSUER.kv)) throw block('retired_oauth_kv_present', SELECTED_ISSUER.kv);
  const seen = [];
  for (const slot of ISSUER_SLOTS) {
    // 489152fa B8-I: the whimwren.com slot is the only issuer and must be configured. Its three
    // variables are WHIMWREN_COM_OAUTH_ORIGIN, its KV binding and the issuer token (a secret,
    // never in this file); here the origin and the KV binding must both appear.
    if (!Object.hasOwn(vars, slot.origin)) throw block(`${slot.key}_oauth_origin_missing`, slot.origin);
    if (slot.productionKvBinding && !bindings.includes(slot.kv)) throw block(`${slot.key}_oauth_kv_missing`, slot.kv);
    const value = exactHttpsOrigin(vars[slot.origin]);
    if (!value) throw block(`${slot.key}_oauth_origin_invalid`, slot.origin);
    if (seen.includes(value)) throw block('oauth_origin_not_distinct', slot.origin);
    seen.push(value);
  }
  for (const name of TOOL_FLAGS) if (vars[name] !== 'true') throw block('tool_flag_missing', name);
  return config;
}

if (import.meta.main) {
  verifyProductionOAuthConfig(await readFile(configFile, 'utf8'));
}
