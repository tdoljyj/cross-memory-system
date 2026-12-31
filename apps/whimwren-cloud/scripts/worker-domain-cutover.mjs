// Worker domain cutover for the production release (Task 489152fa B5a PR-B2).
//
// B5a renamed the production Workers and their bindings (whimwren-*); the old Workers (clued-*) still hold the custom
// domains, the Connect zone routes and the cron schedule. This module moves those three things and is the only place
// that names a successor next to its predecessor:
//   wish: whimwren-cloud takes the custom domains from clued-cloud (wrangler deploy takes a custom domain held by
//         another script by itself, so only clued-cloud's cron has to be stopped before the deploy);
//         whimwren-connect takes the Connect zone routes from clued-connect (a route held by another script makes
//         wrangler deploy fail, so the routes move before the deploy).
//   rollback: restorePredecessor puts the domains, the routes and the cron back on the old Workers, in that order,
//         before release-worker-versions.mjs rolls the versions back.
// Every write is read back; a read-back that differs stops the run with a non-zero exit.
// readPredecessor is read-only and never throws for a predecessor script that does not exist: it then holds nothing.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readWranglerConfig } from './projection-postflight.mjs';

export const CONTRACT = 'whimwren.worker-domain-cutover.v1';
/** Successor -> predecessor. The one table: every other file reads the names from here. */
export const PREDECESSORS = Object.freeze({
  'whimwren-cloud': 'clued-cloud',
  'whimwren-connect': 'clued-connect',
  'whimwren-storage-pdf': 'clued-storage-pdf',
});
/** Deploy order of release-worker-versions.mjs WORKERS; the predecessor names in the same order. */
export const PREDECESSOR_NAMES = Object.freeze(Object.values(PREDECESSORS));
export const predecessorOf = (name) => PREDECESSORS[name] ?? null;
export const successorOf = (name) => Object.keys(PREDECESSORS).find((key) => PREDECESSORS[key] === name) ?? null;

// Among the successors, whimwren-cloud takes the custom domains and the cron, whimwren-connect the zone routes.
const DOMAIN_SUCCESSOR = 'whimwren-cloud';
const ROUTE_SUCCESSOR = 'whimwren-connect';

const CONNECT_WRANGLER = fileURLToPath(new URL('../../whimwren-connect/wrangler.production.jsonc', import.meta.url));
const API_DEFAULT = 'https://api.cloudflare.com/client/v4';
const TIMEOUT_MS = 30_000;

function api(env, fetchImpl) {
  const base = String(env.CLOUDFLARE_API_BASE_URL || API_DEFAULT).replace(/\/+$/, '');
  const account = env.CLOUDFLARE_ACCOUNT_ID;
  const token = env.CLOUDFLARE_API_TOKEN;
  const call = async (method, at, body) => {
    if (!token) throw new Error('CLOUDFLARE_API_TOKEN is not set');
    if (!account) throw new Error('CLOUDFLARE_ACCOUNT_ID is not set');
    const headers = { authorization: `Bearer ${token}`, accept: 'application/json' };
    if (body !== undefined) headers['content-type'] = 'application/json';
    const response = await fetchImpl(`${base}${at}`, { method, redirect: 'error', cache: 'no-store',
      signal: AbortSignal.timeout(TIMEOUT_MS), headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await response.text();
    let payload = null;
    try { payload = JSON.parse(text); } catch { payload = null; }
    return { status: response.status, ok: Boolean(response.ok) && payload?.success !== false, payload };
  };
  return { account, get: (at) => call('GET', at), put: (at, body) => call('PUT', at, body) };
}

const failure = (what, response) => {
  const detail = response.payload?.errors?.map((error) => `${error?.code ?? '?'} ${error?.message ?? ''}`.trim()).join('; ');
  return new Error(`${what} failed: HTTP ${response.status}${detail ? ` (${detail})` : ''}`);
};

/** The Connect route patterns of the repository configuration, with their zone. */
export async function readConnectPatterns(readConfig = () => readWranglerConfig(CONNECT_WRANGLER)) {
  const config = await readConfig();
  const routes = Array.isArray(config?.routes) ? config.routes : [];
  return routes.filter((route) => typeof route?.pattern === 'string').map((route) => ({
    pattern: route.pattern,
    ...(route.zone_id ? { zone_id: String(route.zone_id) } : {}),
    ...(route.zone_name ? { zone_name: String(route.zone_name) } : {}),
  }));
}

async function zoneOf(client, pattern) {
  if (pattern.zone_id) return pattern.zone_id;
  if (!pattern.zone_name) throw new Error(`route ${pattern.pattern} names no zone`);
  const response = await client.get(`/zones?name=${encodeURIComponent(pattern.zone_name)}&per_page=5`);
  if (!response.ok) throw failure(`GET /zones?name=${pattern.zone_name}`, response);
  const id = (Array.isArray(response.payload?.result) ? response.payload.result : []).find((zone) => zone?.name === pattern.zone_name)?.id;
  if (!id) throw new Error(`zone ${pattern.zone_name} was not found`);
  return id;
}

async function readSchedules(client, script) {
  const response = await client.get(`/accounts/${client.account}/workers/scripts/${script}/schedules`);
  if (response.status === 404) return { present: false, cron: [] };
  if (!response.ok) throw failure(`GET schedules of ${script}`, response);
  const schedules = Array.isArray(response.payload?.result?.schedules) ? response.payload.result.schedules : [];
  return { present: true, cron: schedules.map((entry) => entry?.cron).filter((cron) => typeof cron === 'string').sort() };
}

async function readDomains(client, script) {
  const response = await client.get(`/accounts/${client.account}/workers/domains`);
  if (!response.ok) throw failure('GET /accounts/{account}/workers/domains', response);
  const list = Array.isArray(response.payload?.result) ? response.payload.result : [];
  return list.filter((entry) => entry?.service === script).map((entry) => ({
    hostname: entry.hostname, zone_id: entry.zone_id, ...(entry.zone_name ? { zone_name: entry.zone_name } : {}),
  }));
}

async function readZoneRoutes(client, zone) {
  const response = await client.get(`/zones/${zone}/workers/routes`);
  if (!response.ok) throw failure(`GET /zones/${zone}/workers/routes`, response);
  return (Array.isArray(response.payload?.result) ? response.payload.result : []).map((route) => ({
    id: route.id, pattern: route.pattern, script: route.script ?? null,
  }));
}

/**
 * What the predecessor Workers still hold, read-only: the custom domains of clued-cloud, the Connect zone routes that
 * belong to clued-connect (only the patterns the Connect configuration names), and the cron schedules. A predecessor
 * script that does not exist holds nothing.
 */
export async function readPredecessor({ fetchImpl = globalThis.fetch, env = process.env, readConfig } = {}) {
  const client = api(env, fetchImpl);
  const scripts = {};
  const cloud = PREDECESSORS[DOMAIN_SUCCESSOR];
  const connect = PREDECESSORS[ROUTE_SUCCESSOR];
  const cloudSchedules = await readSchedules(client, cloud);
  scripts[cloud] = { present: cloudSchedules.present, cron: cloudSchedules.cron,
    domains: cloudSchedules.present ? await readDomains(client, cloud) : [] };
  const connectSchedules = await readSchedules(client, connect);
  // A predecessor script that does not exist holds no route: its zones need not even be resolved.
  const connectRoutes = [];
  if (connectSchedules.present) {
    const patterns = await readConnectPatterns(readConfig);
    for (const zone of [...new Set(await Promise.all(patterns.map((pattern) => zoneOf(client, pattern))))]) {
      for (const route of await readZoneRoutes(client, zone)) {
        if (route.script === connect && patterns.some((pattern) => pattern.pattern === route.pattern)) {
          connectRoutes.push({ id: route.id, zone_id: zone, pattern: route.pattern });
        }
      }
    }
  }
  connectRoutes.sort((a, b) => a.zone_id.localeCompare(b.zone_id) || a.pattern.localeCompare(b.pattern));
  scripts[connect] = { present: connectSchedules.present, cron: connectSchedules.cron, domains: [], routes: connectRoutes };
  const pdf = PREDECESSORS['whimwren-storage-pdf'];
  const pdfSchedules = await readSchedules(client, pdf);
  scripts[pdf] = { present: pdfSchedules.present, cron: pdfSchedules.cron, domains: [], routes: [] };
  return { contract: CONTRACT, read_at: new Date().toISOString(), scripts };
}

/** The predecessor's holdings, flattened: { domains, routes, cron }. */
export function predecessorState(predecessor) {
  const state = { domains: [], routes: [], cron: [] };
  for (const [script, held] of Object.entries(predecessor?.scripts ?? {})) {
    for (const domain of held?.domains ?? []) state.domains.push({ predecessor: script, ...domain });
    for (const route of held?.routes ?? []) state.routes.push({ predecessor: script, ...route });
    for (const cron of held?.cron ?? []) state.cron.push({ predecessor: script, cron });
  }
  return state;
}
export const holdsAnything = (predecessor) => {
  const state = predecessorState(predecessor);
  return state.domains.length + state.routes.length + state.cron.length > 0;
};
export const describeHoldings = (predecessor) => {
  const state = predecessorState(predecessor);
  const parts = [];
  if (state.domains.length) parts.push(`domains ${state.domains.map((entry) => entry.hostname).join(', ')}`);
  if (state.routes.length) parts.push(`routes ${state.routes.map((entry) => entry.pattern).join(', ')}`);
  if (state.cron.length) parts.push(`cron ${state.cron.map((entry) => `${entry.predecessor} ${entry.cron}`).join(', ')}`);
  return parts.join('; ');
};

/** Stop the predecessor Workers' cron before the main Worker deploys, then read it back. Idempotent. */
export async function stopPredecessorCron({ predecessor, fetchImpl = globalThis.fetch, env = process.env } = {}) {
  const client = api(env, fetchImpl);
  const actions = [];
  for (const script of PREDECESSOR_NAMES) {
    const held = predecessor?.scripts?.[script];
    if (!held?.present || !(held.cron ?? []).length) { actions.push({ script, action: 'nothing' }); continue; }
    // Cloudflare takes a bare array of { cron } (wrangler-dist/cli.js 60964 sends crons.map((cron) => ({ cron })), [] removes all); an object body gets 400 10026.
    const put = await client.put(`/accounts/${client.account}/workers/scripts/${script}/schedules`, []);
    if (!put.ok) throw failure(`PUT schedules of ${script}`, put);
    const after = await readSchedules(client, script);
    if (after.cron.length) throw new Error(`${script} still has ${after.cron.length} schedule(s) after its cron was stopped`);
    actions.push({ script, action: 'stopped', stopped: held.cron, read_back: after.cron });
  }
  return { contract: CONTRACT, command: 'stop-predecessor-cron', ok: true, actions };
}

/**
 * Move the Connect zone routes that the predecessor still holds to whimwren-connect, one by one, then read them back.
 * A route already on whimwren-connect is skipped; a route on a third Worker is refused.
 */
export async function takePredecessorRoutes({ predecessor, fetchImpl = globalThis.fetch, env = process.env } = {}) {
  const client = api(env, fetchImpl);
  const successor = ROUTE_SUCCESSOR;
  const predecessorScript = PREDECESSORS[successor];
  const recorded = predecessorState(predecessor).routes;
  const transferred = [];
  const skipped = [];
  const zones = [...new Set(recorded.map((entry) => entry.zone_id))];
  for (const zone of zones) {
    const inZone = recorded.filter((entry) => entry.zone_id === zone);
    const current = await readZoneRoutes(client, zone);
    for (const entry of inZone) {
      const found = current.find((route) => route.id === entry.id) ?? current.find((route) => route.pattern === entry.pattern);
      if (!found) throw new Error(`route ${entry.pattern} in zone ${zone} is gone; it cannot be taken to ${successor}`);
      if (found.script === successor) { skipped.push({ ...entry, id: found.id, why: 'already on the successor' }); continue; }
      if (found.script !== predecessorScript) {
        throw new Error(`route ${found.pattern} in zone ${zone} belongs to ${found.script ?? 'no Worker'}, not to ${predecessorScript} or ${successor}; refusing to take it`);
      }
      const put = await client.put(`/zones/${zone}/workers/routes/${found.id}`, { pattern: found.pattern, script: successor });
      if (!put.ok) throw failure(`PUT /zones/${zone}/workers/routes/${found.id}`, put);
      transferred.push({ ...entry, id: found.id, pattern: found.pattern });
    }
    // Read back: every recorded route of this zone must now name the successor.
    const after = await readZoneRoutes(client, zone);
    for (const entry of inZone) {
      const now = after.find((route) => route.pattern === entry.pattern);
      if (!now || now.script !== successor) {
        throw new Error(`route ${entry.pattern} in zone ${zone} serves ${now?.script ?? 'no Worker'} after the cutover, not ${successor}`);
      }
    }
  }
  return { contract: CONTRACT, command: 'take-predecessor-routes', ok: true, transferred, skipped };
}

/** Put the predecessor's domains, then its routes, then its cron back; read every one of them back. */
export async function restorePredecessor({ predecessor, fetchImpl = globalThis.fetch, env = process.env } = {}) {
  const client = api(env, fetchImpl);
  const state = predecessorState(predecessor);
  const restored = { domains: [], routes: [], cron: [] };
  // 1. Custom domains: the call wrangler deploy makes on a custom domain, with the recorded set of origins as it is.
  for (const script of [...new Set(state.domains.map((entry) => entry.predecessor))]) {
    const origins = state.domains.filter((entry) => entry.predecessor === script)
      .map((entry) => ({ hostname: entry.hostname, zone_id: entry.zone_id }));
    const put = await client.put(`/accounts/${client.account}/workers/scripts/${script}/domains/records`, {
      override_scope: true, override_existing_origin: true, override_existing_dns_record: true, origins });
    if (!put.ok) throw failure(`PUT domains of ${script}`, put);
    const after = await readDomains(client, script);
    const missing = origins.filter((origin) => !after.some((entry) => entry.hostname === origin.hostname && entry.zone_id === origin.zone_id));
    if (missing.length) throw new Error(`${script} did not get back ${missing.map((entry) => entry.hostname).join(', ')}`);
    restored.domains.push({ script, hostnames: origins.map((origin) => origin.hostname) });
  }
  // 2. Zone routes: one PUT per route, back to the predecessor script.
  for (const zone of [...new Set(state.routes.map((entry) => entry.zone_id))]) {
    const inZone = state.routes.filter((entry) => entry.zone_id === zone);
    const current = await readZoneRoutes(client, zone);
    for (const entry of inZone) {
      const found = current.find((route) => route.id === entry.id) ?? current.find((route) => route.pattern === entry.pattern);
      if (!found) throw new Error(`route ${entry.pattern} in zone ${zone} is gone; it cannot be restored to ${entry.predecessor}`);
      if (found.script === entry.predecessor) continue;
      const put = await client.put(`/zones/${zone}/workers/routes/${found.id}`, { pattern: found.pattern, script: entry.predecessor });
      if (!put.ok) throw failure(`PUT /zones/${zone}/workers/routes/${found.id}`, put);
    }
    const after = await readZoneRoutes(client, zone);
    for (const entry of inZone) {
      const now = after.find((route) => route.pattern === entry.pattern);
      if (!now || now.script !== entry.predecessor) {
        throw new Error(`route ${entry.pattern} in zone ${zone} serves ${now?.script ?? 'no Worker'} after the restore, not ${entry.predecessor}`);
      }
      restored.routes.push({ zone_id: zone, pattern: entry.pattern, script: entry.predecessor });
    }
  }
  // 3. Cron schedules: written back as recorded, then read back.
  for (const script of [...new Set(state.cron.map((entry) => entry.predecessor))]) {
    const cron = state.cron.filter((entry) => entry.predecessor === script).map((entry) => entry.cron).sort();
    // The same bare array of { cron } on the way back, never {"schedules":[...]} (see stopPredecessorCron).
    const put = await client.put(`/accounts/${client.account}/workers/scripts/${script}/schedules`,
      cron.map((value) => ({ cron: value })));
    if (!put.ok) throw failure(`PUT schedules of ${script}`, put);
    const after = await readSchedules(client, script);
    if (after.cron.join() !== cron.join()) {
      throw new Error(`${script} serves cron ${after.cron.join(', ') || 'none'} after the restore, not ${cron.join(', ')}`);
    }
    restored.cron.push({ script, cron });
  }
  return { contract: CONTRACT, command: 'restore-predecessor', ok: true, restored };
}

/** The predecessor snapshot of a worker-versions record, or null when the record carries none. */
export function predecessorFromRecord(record) {
  const predecessor = record?.predecessor;
  return predecessor && typeof predecessor === 'object' && predecessor.scripts && typeof predecessor.scripts === 'object'
    ? predecessor : null;
}

function option(argv, name) {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
}

export async function main(argv = process.argv.slice(2), { fetchImpl = globalThis.fetch, env = process.env, readConfig,
  fileSystem = fs, log = (line) => console.log(line) } = {}) {
  const [command] = argv;
  const file = option(argv, '--record');
  if (!['stop-predecessor-cron', 'take-predecessor-routes', 'restore-predecessor'].includes(command) || !file) {
    console.error('usage: worker-domain-cutover.mjs stop-predecessor-cron|take-predecessor-routes|restore-predecessor --record FILE');
    return 2;
  }
  const record = JSON.parse(fileSystem.readFileSync(path.resolve(file), 'utf8'));
  const predecessor = predecessorFromRecord(record);
  if (!predecessor || !holdsAnything(predecessor)) {
    log(`${command}: the record carries no predecessor holdings; nothing to do`);
    return 0;
  }
  if (command === 'stop-predecessor-cron') {
    const result = await stopPredecessorCron({ predecessor, fetchImpl, env });
    log(JSON.stringify(result.actions));
    return 0;
  }
  if (command === 'take-predecessor-routes') {
    const result = await takePredecessorRoutes({ predecessor, fetchImpl, env, readConfig });
    log(`transferred ${result.transferred.map((entry) => entry.pattern).join(', ') || 'nothing'}`);
    return 0;
  }
  const result = await restorePredecessor({ predecessor, fetchImpl, env });
  log(JSON.stringify(result.restored));
  return 0;
}

if (import.meta.main) {
  main().then((code) => process.exit(code), (error) => {
    console.error(`::error::${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}
