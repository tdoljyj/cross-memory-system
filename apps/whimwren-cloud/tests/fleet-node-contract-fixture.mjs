// The fleet node contract's shared fixture (task 976a131c). The contract file (fleet-node-contract-db.test.mjs) calls only the
// node clients the package ships and asserts only what they return; everything else is here, and a replay takes this file (and
// what it imports from this directory) from the candidate, so internal tables can change without touching an older contract:
// - setup: an isolated database with every migration, a registered live node and its CI Binding, the resident upgrader's Binding,
//   and the release identity the fleet accept door reads;
// - the injection points the clients already have, bridged to that database the way PostgREST would answer: `seams.fetch` (the
//   fetchImpl every JS client takes) and `powershell(program)`, which runs Windows PowerShell 5.1 with Invoke-WebRequest bridged
//   (the PowerShell clients call it directly). Every RPC runs as anon, as `select to_jsonb(public.<rpc>(...))`, and is counted;
// - the coverage gate: at teardown every public RPC the package names (packageRpcSurface) must have been called through the
//   bridge (under its clued_ or its whimwren_ name), else FLEET_PREVIOUS_CONTRACT_UNEXERCISED <all missing names>.
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { schedulingFixture } from './ci-scheduling-stage1-fixture.mjs';
import { installReleaseIdentityFixture } from './release-identity-fixture.mjs';

export const FLEET_PREVIOUS_CONTRACT_UNEXERCISED = 'FLEET_PREVIOUS_CONTRACT_UNEXERCISED';
export const CONTRACT_URL = 'https://contractfixture.supabase.co';
export const CONTRACT_KEY = 'sb_publishable_contract_fixture';
export const CONTRACT_REPOSITORY = 'fixture/repository-12345';
const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
// B5-M：树可能是应用目录挪动前（apps/clued-cloud）或之后（apps/whimwren-cloud）的提交，两个前缀都认。
const MIGRATIONS = Object.freeze(['apps/whimwren-cloud/supabase/migrations/', 'apps/clued-cloud/supabase/migrations/']);
const UNIVERSAL = 'work/independent-ci-resident-v1/rollout/fleet/universal.mjs';
const POWERSHELL = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const sha256 = value => createHash('sha256').update(value).digest('hex');
const IDENT = /^[a-z_][a-z0-9_]*$/;

// ------------------------------------------------------------------ coverage gate (pure parts exported for their own tests)

function gitListing(root) {
  const r = spawnSync('git', ['ls-files', '-s', '-z'], { cwd: root, maxBuffer: 1 << 28 });
  if (r.status !== 0) throw new Error(`FLEET_CONTRACT_LISTING_UNREADABLE ${String(r.stderr).trim()}`);
  const listing = new Map();
  for (const rec of r.stdout.toString('utf8').split('\0').filter(Boolean)) {
    const tab = rec.indexOf('\t');
    const [mode, oid] = rec.slice(0, tab).split(' ');
    listing.set(rec.slice(tab + 1), { mode, oid });
  }
  return listing;
}

function gitBlobs(root, listing, paths) {
  const oids = paths.map(p => listing.get(p).oid);
  const r = spawnSync('git', ['cat-file', '--batch'], { cwd: root, input: oids.join('\n') + '\n', maxBuffer: 1 << 30 });
  if (r.status !== 0) throw new Error(`FLEET_CONTRACT_BLOBS_UNREADABLE ${String(r.stderr).trim()}`);
  const out = r.stdout, blobs = new Map();
  let at = 0;
  for (const p of paths) {
    const eol = out.indexOf(10, at);
    const size = Number(out.subarray(at, eol).toString('latin1').split(' ')[2]);
    blobs.set(p, out.subarray(eol + 1, eol + 1 + size));
    at = eol + 1 + size + 1;
  }
  return blobs;
}

const isTestPath = p => /(^|\/)(test|tests|fixtures?)\//.test(p) || /\.test\.mjs$/.test(p) || p.endsWith('.md');

// Whimwren rename B8: clued_X and whimwren_X are one interface (the expand migration 20261217000000 renamed the function and
// left the old name as a shim of it). Only the prefix is folded: the rest of the name must be equal, and a name with neither
// prefix only matches itself.
const interfaceOf = name => name.replace(/^clued_/, 'whimwren_');

// The public RPCs a tree's package calls: the names its non-test package files spell out (the tree's own selectTree picks the
// package) that the tree's migrations define as `function public.<name>`. A name written `public.<name>` is schema SQL the
// publisher reads back (release-migrations.mjs), not a node call. The files are the tree's index (a replay tree's index is the
// previous commit: its package, its migrations).
export async function packageRpcSurface(root = ROOT) {
  const listing = gitListing(root);
  const { selectTree } = await import(pathToFileURL(path.join(root, UNIVERSAL)).href);
  const read = async paths => gitBlobs(root, listing, paths);
  const files = (await selectTree(listing, read)).filter(p => !isTestPath(p));
  const migrations = [...listing.keys()].filter(p => MIGRATIONS.some(prefix => p.startsWith(prefix)) && p.endsWith('.sql'));
  const defined = new Set();
  for (const text of gitBlobs(root, listing, migrations).values()) {
    for (const m of text.toString('utf8').matchAll(/function\s+public\.([a-z0-9_]+)\s*\(/gi)) defined.add(m[1].toLowerCase());
  }
  // A migration spells the old name (the rename migration works on the catalog); the package may name the interface either way.
  const interfaces = new Set([...defined].map(interfaceOf));
  const named = new Set();
  for (const text of gitBlobs(root, listing, files).values()) {
    for (const m of text.toString('utf8').matchAll(/(public\.)?\b([a-z][a-z0-9_]*)\b/g)) if (!m[1] && interfaces.has(interfaceOf(m[2]))) named.add(m[2]);
  }
  return [...named].sort();
}

// The names of `surface` whose interface the bridge never saw under either name (calls: Map name -> count), sorted.
export const unexercised = (surface, calls) => {
  const called = new Set([...calls].filter(([, count]) => count > 0).map(([name]) => interfaceOf(name)));
  return surface.filter(name => !called.has(interfaceOf(name))).sort();
};

// Throws once with every missing name.
export function assertExercised(surface, calls) {
  const missing = unexercised(surface, calls);
  if (missing.length) throw new Error(`${FLEET_PREVIOUS_CONTRACT_UNEXERCISED} ${missing.join(' ')}`);
}

// ------------------------------------------------------------------ the bridge: one RPC as PostgREST would answer it

// PostgREST's HTTP status for a SQLSTATE (anon: 42501 is 401).
export function postgrestStatus(code) {
  if (code === '42501') return 401;
  if (code === '23503' || code === '23505') return 409;
  if (code === '42883' || code === '42P01') return 404;
  if (code === 'P0001') return 400;
  if (/^(08|53)/.test(code)) return 503;
  if (/^(09|25|2D|38|39|3B|40|54|55|57|58|F0|HV|P0|XX)/.test(code)) return 500;
  if (/^(0L|0P|28)/.test(code)) return 403;
  return 400;
}

function bridge(db) {
  const calls = new Map();
  let chain = Promise.resolve();
  const reply = (status, body) => ({ status, body: JSON.stringify(body) });
  async function rpc(name, apikey, body) {
    calls.set(name, (calls.get(name) ?? 0) + 1);
    if (apikey !== CONTRACT_KEY) return reply(401, { message: 'Invalid API key' });
    if (!IDENT.test(name) || body === null || typeof body !== 'object' || Array.isArray(body)) {
      return reply(400, { code: 'PGRST102', message: 'Invalid body', details: null, hint: null });
    }
    const keys = Object.keys(body);
    const candidates = (await db.query(`select coalesce(p.proargnames,'{}') as names, p.pronargs as n, p.pronargdefaults as d,
        array(select format_type(t,null) from unnest(p.proargtypes::oid[]) t) as types
      from pg_proc p join pg_namespace s on s.oid=p.pronamespace where s.nspname='public' and p.proname=$1`, [name])).rows;
    const fit = candidates.find(c => {
      const names = c.names.slice(0, c.n);
      return keys.every(k => names.includes(k)) && names.slice(0, c.n - c.d).every(k => keys.includes(k));
    });
    if (!fit) return reply(404, { code: 'PGRST202', message: `Could not find the function public.${name}(${keys.sort().join(', ')}) in the schema cache`, details: null, hint: null });
    const names = fit.names.slice(0, fit.n);
    const args = [], values = [];
    for (const k of keys) {
      const type = fit.types[names.indexOf(k)];
      if (!IDENT.test(k)) return reply(400, { code: 'PGRST102', message: 'Invalid body', details: null, hint: null });
      const v = body[k];
      values.push(v === null ? null : /^jsonb?$/.test(type) || typeof v === 'object' ? JSON.stringify(v) : String(v));
      args.push(`${k} => $${values.length}::${type}`);
    }
    await db.query('begin');
    try {
      await db.query(`set local role anon`);
      await db.query(`select set_config('request.jwt.claims','{"role":"anon"}',true)`);
      const v = (await db.query(`select to_jsonb(public.${name}(${args.join(', ')})) as v`, values)).rows[0].v;
      await db.query('commit');
      return reply(200, v);
    } catch (e) {
      await db.query('rollback').catch(() => {});
      if (typeof e?.code !== 'string') throw e;
      return reply(postgrestStatus(e.code), { code: e.code, message: e.message, details: e.detail ?? null, hint: e.hint ?? null });
    }
  }
  const call = (name, apikey, body) => {
    const next = chain.then(() => rpc(name, apikey, body));
    chain = next.catch(() => {});
    return next;
  };
  const route = url => {
    const prefix = `${CONTRACT_URL}/rest/v1/rpc/`;
    return typeof url === 'string' && url.startsWith(prefix) ? url.slice(prefix.length) : null;
  };
  // fetchImpl as the clients call it.
  async function fetchSeam(url, init = {}) {
    const name = route(String(url));
    if (name === null || String(init.method ?? 'GET').toUpperCase() !== 'POST') throw new TypeError('fetch failed');
    const headers = new Headers(init.headers ?? {});
    let body;
    try { body = JSON.parse(String(init.body ?? '')); } catch { body = undefined; }
    const r = await call(name, headers.get('apikey'), body);
    return new Response(r.body, { status: r.status, headers: { 'content-type': 'application/json; charset=utf-8' } });
  }
  return { calls, call, route, fetch: fetchSeam };
}

// ------------------------------------------------------------------ Windows PowerShell 5.1 with Invoke-WebRequest bridged

const PRELUDE = String.raw`
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Web.Extensions
function Invoke-WebRequest {
  param([switch]$UseBasicParsing, [string]$Method = 'Get', [string]$Uri, [string]$ContentType, $Body, [int]$TimeoutSec,
    [int]$MaximumRedirection, $ErrorAction, $Headers)
  $headerMap = @{}
  if ($Headers) { foreach ($k in $Headers.Keys) { $headerMap[[string]$k] = [string]$Headers[$k] } }
  [Console]::Out.WriteLine('@@bridge ' + (@{ method = $Method; uri = $Uri; headers = $headerMap; body = [string]$Body } | ConvertTo-Json -Compress -Depth 4))
  $line = [Console]::In.ReadLine()
  if (-not $line) { throw 'FLEET_CONTRACT_BRIDGE_CLOSED' }
  $answer = (New-Object Web.Script.Serialization.JavaScriptSerializer).DeserializeObject($line)
  if ($answer['status'] -ge 200 -and $answer['status'] -lt 300) {
    return [pscustomobject]@{ StatusCode = $answer['status']; Content = [string]$answer['content'] }
  }
  throw (New-Object Net.WebException(('The remote server returned an error: (' + $answer['status'] + ').'), [Net.WebExceptionStatus]::ProtocolError))
}
function Invoke-RestMethod { throw 'FLEET_CONTRACT_INVOKE_RESTMETHOD_NOT_BRIDGED' }
function Write-ContractResult($Value) { [Console]::Out.WriteLine('@@result ' + ($Value | ConvertTo-Json -Compress -Depth 8)) }
`;
const ascii = text => text.replace(/[\u007f-\uffff]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));

function powershellSeam(b) {
  return async function powershell(program) {
    const script = PRELUDE + '\n' + program;
    const child = spawn(POWERSHELL, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand',
      Buffer.from(script, 'utf16le').toString('base64')], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const closed = once(child, 'close');
    let stderr = '';
    const results = [], other = [];
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.stdin.on('error', () => {});
    for await (const line of createInterface({ input: child.stdout })) {
      if (line.startsWith('@@bridge ')) {
        const request = JSON.parse(line.slice('@@bridge '.length));
        const name = b.route(request.uri);
        let body;
        try { body = JSON.parse(request.body); } catch { body = undefined; }
        const r = name === null || String(request.method).toUpperCase() !== 'POST' ? { status: 599, body: '' }
          : await b.call(name, request.headers.apikey ?? request.headers.Apikey ?? null, body);
        child.stdin.write(ascii(JSON.stringify({ status: r.status, content: r.body })) + '\n');
      } else if (line.startsWith('@@result ')) results.push(JSON.parse(line.slice('@@result '.length)));
      else other.push(line);
    }
    const [code] = await closed;
    if (code !== 0 || stderr.trim()) throw new Error(`FLEET_CONTRACT_POWERSHELL_FAILED exit=${code} ${stderr.trim() || other.join('\n')}`.slice(0, 4000));
    return results;
  };
}

// ------------------------------------------------------------------ setup

// t: the contract's top-level test. Its teardown closes the database, then holds the gate.
export async function contractFixture(t, { root = ROOT, surface = packageRpcSurface } = {}) {
  const nodeToken = `clued_bnd_${randomBytes(24).toString('hex')}`;
  const upgradeToken = `clued_bnd_${randomBytes(24).toString('hex')}`;
  const f = await schedulingFixture({ tokenHash: sha256(nodeToken) });
  let b;
  try {
    const node = await f.register();
    await f.approve(node.node_id);
    await f.live(node.node_id);
    const { admin } = f;
    // raw-binding-grants: schedulingFixture applies the migrations and calls allowRawTestBindings(admin), whose trigger grants the Bindings inserted below.
    // The resident upgrader's own Binding: read-only, global, marked resident-upgrade (its resources name its agent).
    const upgradeAgent = 'fixture-upgrader';
    const upgradeBinding = (await admin.query(`insert into public.whimwren_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys)
      values($1,'synthetic',$2,$3,array['context:read'],array['global']) returning id`, [f.user, upgradeAgent, sha256(upgradeToken)])).rows[0].id;
    await admin.query(`insert into whimwren_private.binding_roles_v1(user_id,binding_id,role,granted_at,granted_receipt_id,effective_at,purpose)
      values($1,$2,'resident-upgrade',clock_timestamp(),$3,clock_timestamp(),'unspecified')`, [f.user, upgradeBinding, f.claimResult.receipt_id]);
    // The release identity the fleet accept door reads (written directly, as 20261211120000 left the role behind).
    const releaseBinding = (await admin.query(`insert into public.whimwren_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys)
      values($1,'synthetic','fixture-release',$2,array['context:read'],array['global']) returning id`, [f.user, sha256(randomBytes(32))])).rows[0].id;
    await installReleaseIdentityFixture(admin, releaseBinding, CONTRACT_REPOSITORY);
    b = bridge(await f.connect());
    t.after(async () => {
      await f.close();
      assertExercised(await surface(root), b.calls);
    });
    return Object.freeze({
      url: CONTRACT_URL, key: CONTRACT_KEY, repository: CONTRACT_REPOSITORY, scope: `project:${f.project}`, root,
      node: Object.freeze({ token: nodeToken, nodeId: node.node_id, bindingId: f.binding, generation: 1 }),
      upgrader: Object.freeze({ token: upgradeToken, agent: upgradeAgent }),
      seams: Object.freeze({ fetch: b.fetch }),
      powershell: powershellSeam(b),
    });
  } catch (error) {
    await f.close().catch(() => {});
    throw error;
  }
}
