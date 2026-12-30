// The rehearsal world of the fleet publish chain (task e4117208, PLAN-e4117208-20261214 step 2).
//
// The command line is taken from one place: the step "Build, tag, upload and seal the fleet package" of
// .github/workflows/whimwren-fleet-publish.yml (run and env), $GITHUB_SHA and $RUNNER_TEMP replaced, then executed as it stands.
// What is real: git (a checkout clone as the job workspace, a bare repository as origin, real tag objects written into it, ls-remote and
// fetch through url.insteadOf), every child process, the fetch of the release assets. What is a stand-in: `gh` (a program of that name
// on PATH, the one place the world answers GitHub's REST), the TLS endpoints github.com, api.github.com and the Supabase host (a local
// proxy under a temporary CA, through NODE_USE_ENV_PROXY), and `docker`, whose `psql` call is answered by the node-postgres client against
// the local database. Nothing here writes outside the temporary directory, and no credential or secret is read or made.
import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { migrationTreeDigest } from '../fleet/previous-interface-check.mjs';
import { releaseAssets } from '../fleet/test/delivery-release-fixture.mjs';
import { acceptanceBytes, acceptanceOf } from '../../src/fleet-acceptance.mjs';
import { cloudPathOnDisk } from '../../src/cloud-app-dir.mjs';
import { removeTestDirectory } from '../../../../scripts/ci/test-temp-cleanup.mjs';

const run = promisify(execFile);
export const ROLLOUT = fileURLToPath(new URL('../', import.meta.url));
export const CHECKOUT = path.resolve(ROLLOUT, '../../..');
export const REPO = 'tdoljyj/cross-memory-system';
export const WORKFLOW_FILE = '.github/workflows/whimwren-fleet-publish.yml';
export const STEP_NAME = 'Build, tag, upload and seal the fleet package';
export const FLEET_FIXTURES = path.join(ROLLOUT, 'fleet', 'test', 'fleet-fixtures.mjs');
// The environment a job on main's push has (the caller workflow whimwren-migrate-on-main.yml); the job's own variables, not this process's.
const JOB_ENV = commit => ({ GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main', GITHUB_REPOSITORY: REPO,
  GITHUB_WORKFLOW_REF: `${REPO}/.github/workflows/whimwren-migrate-on-main.yml@refs/heads/main`, GITHUB_RUN_ATTEMPT: '1', GITHUB_SHA: commit });

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();

// The step as the workflow file has it: its run line and its env, read from the file (no copy of either in a test).
export async function publishStep(checkout = CHECKOUT) {
  const lines = (await fs.readFile(path.join(checkout, WORKFLOW_FILE), 'utf8')).split(/\r?\n/);
  const at = lines.findIndex(l => l.trim() === `- name: ${STEP_NAME}`);
  if (at < 0) throw new Error(`the step "${STEP_NAME}" is not in ${WORKFLOW_FILE}`);
  const indent = lines[at].length - lines[at].trimStart().length;
  const body = [];
  for (const line of lines.slice(at + 1)) {
    if (line.trim() && line.length - line.trimStart().length <= indent) break;
    body.push(line);
  }
  const env = {};
  const envAt = body.findIndex(l => l.trim() === 'env:');
  if (envAt >= 0) {
    const envIndent = body[envAt].length - body[envAt].trimStart().length;
    for (const line of body.slice(envAt + 1)) {
      if (line.trim() && line.length - line.trimStart().length <= envIndent) break;
      const m = /^\s*([A-Z_][A-Z0-9_]*):\s*(.*?)\s*$/.exec(line);
      if (m) env[m[1]] = m[2];
    }
  }
  const runLine = body.find(l => /^\s*run:\s/.test(l));
  if (!runLine) throw new Error(`the step "${STEP_NAME}" has no one-line run`);
  return { run: runLine.replace(/^\s*run:\s*/, '').trim(), env };
}

// Words of a one-line command as a shell reads them: double and single quotes, no expansion beyond the two names given.
export function commandWords(line, vars) {
  const words = [];
  let current = null, quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === quote) quote = null;
      else if (quote === '"' && ch === '$') {
        const name = /^\$([A-Z_][A-Z0-9_]*)/.exec(line.slice(i))?.[1];
        if (!name || !(name in vars)) throw new Error(`unknown variable in the run line: ${line.slice(i, i + 20)}`);
        current += vars[name]; i += name.length;
      } else current += ch;
    } else if (ch === '"' || ch === "'") { quote = ch; current ??= ''; }
    else if (/\s/.test(ch)) { if (current !== null) { words.push(current); current = null; } }
    else if (ch === '$') throw new Error('an unquoted variable in the run line');
    else current = (current ?? '') + ch;
  }
  if (quote) throw new Error('an unclosed quote in the run line');
  if (current !== null) words.push(current);
  return words;
}

// `${{ ... }}` values of the step's env: the job's own token and database address stand in with the world's.
export function stepEnv(step, values) {
  const out = {};
  for (const [name, value] of Object.entries(step.env)) {
    const quoted = /^'(.*)'$/.exec(value);
    if (quoted) out[name] = quoted[1];
    else if (name in values) out[name] = values[name];
    else throw new Error(`the step env ${name}: ${value} has no value in the world`);
  }
  return out;
}

// ---- gh: a program of that name on PATH ----
// The shim answers what GitHub's REST answers. Tag objects and refs are real: they are written into, and read from, the bare repository.
const GH_SHIM = `import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
const cfg = JSON.parse(fs.readFileSync(process.env.REHEARSAL_GH_CONFIG, 'utf8'));
const args = process.argv.slice(2);
const git = (input, ...a) => execFileSync('git', ['--git-dir', cfg.bare, ...a], { input, encoding: 'utf8', windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }).trim();
const out = value => { process.stdout.write(typeof value === 'string' ? value : JSON.stringify(value)); process.exit(0); };
const refuse = text => { process.stderr.write(text + '\\n'); process.exit(1); };
const log = (entry) => fs.appendFileSync(cfg.log, JSON.stringify(entry) + '\\n');
const fields = a => Object.fromEntries(a.flatMap((v, i) => v === '-f' && /=/.test(String(a[i + 1])) ? [[a[i + 1].slice(0, a[i + 1].indexOf('=')), a[i + 1].slice(a[i + 1].indexOf('=') + 1)]] : []));
const route = args[0] === 'api' ? (args[2] === 'POST' ? args[3] : args.find((a, i) => i > 0 && /^repos\\//.test(a))) : null;
log({ args: args.map(a => a.length > 300 ? a.slice(0, 300) + '...' : a), token: Boolean(process.env.GH_TOKEN) });
const R = cfg.repo.replace('/', '\\\\/');
const m = pattern => route && new RegExp('^repos/' + R + '/' + pattern + '$').exec(route);
const tagRead = sha => {
  const raw = git(null, 'cat-file', 'tag', sha);
  const at = raw.indexOf('\\n\\n');
  const head = Object.fromEntries(raw.slice(0, at).split('\\n').map(l => [l.slice(0, l.indexOf(' ')), l.slice(l.indexOf(' ') + 1)]));
  return { sha, tag: head.tag, object: { type: head.type, sha: head.object }, message: raw.slice(at + 2) };
};
if (route && args[0] === 'api') {
  let x;
  if (m('git/ref/heads/main')) out({ ref: 'refs/heads/main', object: { type: 'commit', sha: cfg.commit } });
  else if ((x = m('compare/main\\.\\.\\.([0-9a-f]{40})'))) out({ status: x[1] === cfg.commit ? 'identical' : 'behind', ahead_by: 0 });
  else if ((x = m('commits/([0-9a-f]{40})'))) {
    const sha = x[1];
    let tree = null;
    try { tree = git(null, 'rev-parse', sha + '^{tree}'); } catch { refuse('gh: No commit found for SHA: ' + sha + ' (HTTP 422)'); }
    out({ sha, commit: { tree: { sha: tree }, committer: { date: cfg.landed } }, parents: [] });
  } else if (m('rules/branches/main\\\\?per_page=100&page=1')) out([{ type: 'required_status_checks', parameters: { required_status_checks: [{ integration_id: 15368, context: cfg.check }] } }]);
  else if (m('commits/([0-9a-f]{40})/check-runs\\\\?.*')) out({ total_count: 1, check_runs: [{ id: 1, head_sha: cfg.commit, name: cfg.check, app: { id: 15368 }, status: 'completed', conclusion: 'success', started_at: cfg.landed }] });
  else if ((x = m('git/ref/tags/([^/]+)'))) {
    let sha, type;
    try { sha = git(null, 'rev-parse', '--verify', 'refs/tags/' + x[1]); type = git(null, 'cat-file', '-t', sha); } catch { refuse('gh: Not Found (HTTP 404)'); }
    out({ ref: 'refs/tags/' + x[1], object: { type: type === 'tag' ? 'tag' : 'commit', sha } });
  } else if ((x = m('git/tags/([0-9a-f]{40})'))) {
    try { out(tagRead(x[1])); } catch { refuse('gh: Not Found (HTTP 404)'); }
  } else if (args[2] === 'POST' && m('git/tags')) {
    const f = fields(args);
    if (!/^[0-9a-f]{40}$/.test(f.object ?? '') || f.type !== 'commit') refuse('HTTP 422: Validation Failed');
    try { git(null, 'cat-file', '-e', f.object + '^{commit}'); } catch { refuse('HTTP 422: Validation Failed (object does not exist)'); }
    const body = 'object ' + f.object + '\\ntype commit\\ntag ' + f.tag + '\\ntagger rehearsal <rehearsal@example.invalid> 1700000000 +0000\\n\\n' + f.message + '\\n';
    out({ sha: git(body, 'hash-object', '-t', 'tag', '-w', '--stdin') });
  } else if (args[2] === 'POST' && m('git/refs')) {
    const f = fields(args);
    if (!/^refs\\/tags\\/[^/]+$/.test(f.ref ?? '') || !/^[0-9a-f]{40}$/.test(f.sha ?? '')) refuse('HTTP 422: Validation Failed');
    try { git(null, 'update-ref', f.ref, f.sha, '0'.repeat(40)); } catch { refuse('HTTP 422: Validation Failed (Reference already exists)'); }
    out({ ref: f.ref, object: { type: 'tag', sha: f.sha } });
  }
}
const { runFakeGh } = await import(pathToFileURL(cfg.fixtures).href);
const result = runFakeGh(args, { ...process.env, FAKE_GH_STATE: cfg.state }, { fs, path, createHash });
if (result.stdout) process.stdout.write(result.stdout);
if (result.stderr) process.stderr.write(result.stderr);
process.exit(result.status ?? 0);
`;

// A program named gh, as the job's PATH has: a native launcher on Windows (spawn without a shell finds executables only), a script elsewhere.
async function writeLauncher(dir, name, shimFile) {
  await fs.mkdir(dir, { recursive: true });
  if (process.platform !== 'win32') {
    const file = path.join(dir, name);
    await fs.writeFile(file, `#!/bin/sh\nexec "${process.execPath}" "${shimFile}" "$@"\n`, { mode: 0o755 });
    return file;
  }
  const source = `using System;
using System.Diagnostics;
using System.Text;
static class Launcher {
  static string Quote(string a) {
    if (a.Length > 0 && a.IndexOfAny(new[] { ' ', '\\t', '"', '\\n' }) < 0) return a;
    var sb = new StringBuilder("\\""); int slashes = 0;
    foreach (char c in a) {
      if (c == '\\\\') { slashes++; continue; }
      if (c == '"') { sb.Append('\\\\', slashes * 2 + 1); sb.Append('"'); slashes = 0; continue; }
      sb.Append('\\\\', slashes); slashes = 0; sb.Append(c);
    }
    sb.Append('\\\\', slashes * 2); sb.Append('"'); return sb.ToString();
  }
  static int Main(string[] args) {
    var parts = new StringBuilder(Quote(@"${shimFile}"));
    foreach (var a in args) parts.Append(' ').Append(Quote(a));
    var info = new ProcessStartInfo(@"${process.execPath}", parts.ToString()) { UseShellExecute = false };
    using (var p = Process.Start(info)) { p.WaitForExit(); return p.ExitCode; }
  }
}
`;
  const src = path.join(dir, `${name}.cs`), exe = path.join(dir, `${name}.exe`);
  await fs.writeFile(src, source);
  const csc = path.join(process.env.SystemRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  await run(csc, ['/nologo', '/noconfig', '/target:exe', '/r:System.dll', `/out:${exe}`, src], { windowsHide: true });
  return exe;
}

const tagObjectMessage = claim => JSON.stringify(claim);

// The version claims the baseline's successors carry (the numbered part runs on from g000023); each is a real annotated tag in the bare repo.
const SEEDED = ['g000023', 'g000024', 'g000025'];
const BASELINE_TAG = 'fleet-node-2026.11.26-5444c2ac';
const BASELINE_COMMIT = '5444c2ac92c93fe271d8a6d29afab86029a4939e';
const PARSER_COMMIT = '79c6c16cbf2ca4cd5ed58066a41e3144457e42b0';

// git: the job workspace is a clone of the checkout under test, origin is a bare clone of it; the github.com address of the repository is
// read from the bare one (url.insteadOf, GIT_CONFIG_*), for the checkout's `git fetch origin` and the inventory's `git ls-remote`.
export async function gitWorld(root, { checkout = CHECKOUT } = {}) {
  const head = git(checkout, 'rev-parse', 'HEAD');
  const bare = path.join(root, 'origin.git'), workspace = path.join(root, 'workspace');
  await run('git', ['clone', '--bare', '--quiet', '--no-hardlinks', checkout, bare], { windowsHide: true });
  await run('git', ['clone', '--quiet', '--no-hardlinks', checkout, workspace], { windowsHide: true });
  git(workspace, 'checkout', '--quiet', '--detach', head);
  git(workspace, 'remote', 'set-url', 'origin', `https://github.com/${REPO}`);
  // the commits the inventory names are in the repository's history (the tags peel to them): the baseline, then the parser's descendants
  const have = sha => { try { git(bare, 'cat-file', '-e', `${sha}^{commit}`); return true; } catch { return false; } };
  const seed = (name, commit, message) => {
    const body = `object ${commit}\ntype commit\ntag ${name}\ntagger rehearsal <rehearsal@example.invalid> 1700000000 +0000\n\n${message}\n`;
    const sha = execFileSync('git', ['--git-dir', bare, 'hash-object', '-t', 'tag', '-w', '--stdin'], { input: body, encoding: 'utf8', windowsHide: true }).trim();
    git(bare, 'update-ref', `refs/tags/${name}`, sha);
  };
  // the checkout's own object store carries the repository's real package tags: the world has only what it seeds
  for (const ref of git(bare, 'for-each-ref', '--format=%(refname)', 'refs/tags/fleet-node-*').split('\n').filter(Boolean)) git(bare, 'update-ref', '-d', ref);
  for (const ref of git(workspace, 'for-each-ref', '--format=%(refname)', 'refs/tags/fleet-node-*').split('\n').filter(Boolean)) git(workspace, 'update-ref', '-d', ref);
  const seeded = [];
  if (have(BASELINE_COMMIT)) git(bare, 'update-ref', `refs/tags/${BASELINE_TAG}`, BASELINE_COMMIT);
  else seeded.push(BASELINE_TAG);
  return { head, bare, workspace, seed, have, seeded, claimMessage: tagObjectMessage, BASELINE_TAG, BASELINE_COMMIT, PARSER_COMMIT, SEEDED };
}


// ---- docker: `docker run ... psql` answered by the node-postgres client against the local database ----
// The delivery step runs psql in a postgres image; this machine has neither the image nor a psql binary, so the program named docker
// speaks the same statements to the same database through `pg`. `docker pull` succeeds, nothing else is answered.
const DOCKER_SHIM = `import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
const cfg = JSON.parse(fs.readFileSync(process.env.REHEARSAL_DB_CONFIG, 'utf8'));
const args = process.argv.slice(2);
fs.appendFileSync(cfg.log, JSON.stringify({ args: args.map(a => a.replace(/postgres(ql)?:\\/\\/[^ ]*/, 'postgres://<url>')) }) + '\\n');
if (args[0] === 'pull') process.exit(0);
const at = args.indexOf('psql');
if (args[0] !== 'run' || at < 0) { process.stderr.write('docker shim: only pull and run psql are answered\\n'); process.exit(125); }
const url = args[at + 1];
const statements = [];
for (let i = at + 2; i < args.length; i++) if (args[i] === '-c') statements.push(args[++i]);
const { default: pg } = await import(pathToFileURL(cfg.pg).href);
const input = await new Promise(resolve => { const chunks = []; process.stdin.on('data', c => chunks.push(c)); process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8'))); });
const u = new URL(url);
const client = new pg.Client({ host: cfg.host, port: cfg.port, user: cfg.user, password: cfg.password, database: cfg.database });
let code = 0;
try {
  await client.connect();
  for (const sql of statements) {
    if (/^copy door_input/.test(sql)) {
      for (const line of input.split(/\\r?\\n/).filter(Boolean)) await client.query('insert into door_input(line) values ($1)', [line]);
      continue;
    }
    const r = await client.query(sql);
    if (/^select /.test(sql)) for (const row of r.rows) { const v = Object.values(row)[0]; process.stdout.write((v === true ? 't' : v === false ? 'f' : v) + '\\n'); }
  }
} catch (e) { process.stderr.write('ERROR:  ' + String(e.message) + '\\n'); code = 3; }
try { await client.end(); } catch {}
process.exit(code);
`;

// ---- the TLS endpoints: github.com, api.github.com, the Supabase host and the hosts of the pinned prereq URLs, through the environment
// proxy under a temporary CA ----
// A pinned host must be in the certificate: the world has no prereq bytes, and its answer is a 404, a refusal the download does not try
// again. Without the name the TLS handshake fails, which reads as a network fault: five attempts, 15 seconds of waiting, for each file.
export async function pinnedPrereqUrls(checkout = CHECKOUT) {
  const manifest = JSON.parse(await fs.readFile(path.join(checkout, 'work/independent-ci-resident-v1/rollout/fleet/prereq-manifest.json'), 'utf8'));
  return [...manifest.items, ...manifest.debs].map(item => new URL(item.url));
}

async function openssl(cwd, ...args) {
  const candidates = ['openssl', 'C:/Program Files/Git/mingw64/bin/openssl.exe', 'C:/Program Files/Git/usr/bin/openssl.exe'];
  let last;
  for (const bin of candidates) {
    try { return await run(bin, args, { cwd, windowsHide: true }); } catch (e) { last = e; if (e.code !== 'ENOENT') throw e; }
  }
  throw last;
}

export async function startEndpoints({ dir, statePath, anon, supabaseHost, prereqHosts = [] }) {
  const http = await import('node:http'), https = await import('node:https');
  await openssl(dir, 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.pem', '-days', '2', '-subj', '/CN=rehearsal-ca');
  const hosts = [...new Set(['github.com', 'api.github.com', supabaseHost, ...prereqHosts])];
  await fs.writeFile(path.join(dir, 'san.cnf'), `subjectAltName=${hosts.map(host => `DNS:${host}`).join(',')}\n`);
  await openssl(dir, 'req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'srv.key', '-out', 'srv.csr', '-subj', '/CN=github.com');
  await openssl(dir, 'x509', '-req', '-in', 'srv.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-out', 'srv.pem', '-days', '2', '-extfile', 'san.cnf');
  const state = async () => JSON.parse(await fs.readFile(statePath, 'utf8'));
  const assetsOf = async tag => { const s = await state(); return s.other?.[tag] ?? ((s.releases ?? []).includes(tag) ? s.assets : null); };
  const requests = [];
  const handler = async (req, res) => {
    const host = String(req.headers.host ?? '').split(':')[0];
    const url = new URL(req.url, `https://${host}`);
    const send = (status, body, type = 'application/octet-stream') => { requests.push({ method: req.method, host, path: url.pathname, status, body: status >= 400 ? String(body).slice(0, 300) : undefined }); res.writeHead(status, { 'content-type': type, 'content-length': Buffer.byteLength(body) }); res.end(body); };
    try {
      let m;
      if (host === 'github.com' && (m = new RegExp(`^/${REPO}/releases/download/([^/]+)/([^/]+)$`).exec(url.pathname))) {
        const asset = (await assetsOf(decodeURIComponent(m[1])))?.find(a => a.name === decodeURIComponent(m[2]));
        return asset ? send(200, Buffer.from(asset.b64, 'base64')) : send(404, 'Not Found');
      }
      if (host === 'api.github.com' && (m = new RegExp(`^/repos/${REPO}/releases/tags/([^/]+)$`).exec(url.pathname))) {
        const assets = await assetsOf(decodeURIComponent(m[1]));
        return assets ? send(200, JSON.stringify({ assets: assets.map(a => ({ name: a.name, digest: `sha256:${a.sha256}` })) }), 'application/json') : send(404, '{}', 'application/json');
      }
      if (host === supabaseHost && req.method === 'POST' && (m = /^\/rest\/v1\/rpc\/([a-z0-9_]+)$/.exec(url.pathname))) {
        const chunks = []; for await (const c of req) chunks.push(c);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        const names = Object.keys(body);
        const sql = `select to_jsonb(public.${m[1]}(${names.map((n, i) => `${n} => $${i + 1}`).join(', ')})) v`;
        const { rows } = await anon.query(sql, names.map(n => body[n]));
        return send(200, JSON.stringify(rows[0].v), 'application/json');
      }
      return send(404, `no endpoint ${host}${url.pathname}`);
    } catch (e) { return send(500, JSON.stringify({ message: String(e?.message ?? e) }), 'application/json'); }
  };
  const tls = https.createServer({ key: await fs.readFile(path.join(dir, 'srv.key')), cert: await fs.readFile(path.join(dir, 'srv.pem')) }, handler);
  const proxy = http.createServer((req, res) => { res.writeHead(405); res.end(); });
  proxy.on('connect', (req, socket, head) => {
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head?.length) socket.unshift(head);
    tls.emit('connection', socket);
  });
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
  const port = proxy.address().port;
  return { port, requests, ca: path.join(dir, 'ca.pem'), close: () => new Promise(resolve => { proxy.closeAllConnections?.(); tls.closeAllConnections?.(); proxy.close(() => tls.close(() => resolve())); }) };
}

export { createHash, spawn, pathToFileURL, writeLauncher, GH_SHIM, DOCKER_SHIM, JOB_ENV };

// The world of one release: git (the job workspace and origin), a database with every migration and the previous package g000025 sealed on it,
// the previous Release and the candidate's Release (g000026, prepared by the same prepare() the delivery tests use), gh and docker on PATH,
// the local endpoints. `env` is what the step runs under. The candidate's version tag is nowhere until pushTag(): the job creates it through
// the API after the staged preflight.
export async function rehearsalWorld(t, { checkout = CHECKOUT } = {}) {
  const os = await import('node:os');
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'fleet-rehearsal-'));
  // the checkout's own app directory, old or new (B5, the app's move)
  const appDir = cloudPathOnDisk(checkout, 'apps/whimwren-cloud');
  const tests = `${pathToFileURL(checkout).href}/${appDir}/tests/`;
  const dbFixture = await import(`${tests}fleet-delivery-db-fixture.mjs`);
  const closers = [];
  // the database fixture's own cleanup removes its directory; it has to run after the cluster stopped, whatever order the runner calls hooks in
  const fixtureHooks = [];
  t.after(async () => { for (const close of closers.reverse()) await close().catch(() => {}); for (const hook of fixtureHooks.reverse()) await hook(); await removeTestDirectory(root); });
  const sha = bytes => createHash('sha256').update(bytes).digest('hex');

  const g = await gitWorld(root, { checkout });
  const db = await dbFixture.seedPreviousSchema({ after: hook => fixtureHooks.push(hook) });
  closers.push(db.close);
  await db.upgrade();
  const { admin, anon, human } = db;
  const now = (await dbFixture.dbValue(admin, 'select statement_timestamp() v')).getTime();

  // a package prepared into a Release; its tag object is taken out of the workspace (the job's checkout never has it)
  const tagObject = tag => {
    const object = git(g.workspace, 'rev-parse', `refs/tags/${tag}`);
    git(g.workspace, 'update-ref', '-d', `refs/tags/${tag}`);
    return object;
  };
  const moveTagToRemote = (tag, object) => {
    git(g.workspace, 'update-ref', `refs/tags/${tag}`, object);
    git(g.workspace, 'push', '--quiet', g.bare, `refs/tags/${tag}:refs/tags/${tag}`);
    git(g.workspace, 'update-ref', '-d', `refs/tags/${tag}`);
  };
  const previous = await releaseAssets(t, now, 'g000025', { repo: g.workspace, commit: git(g.workspace, 'rev-parse', 'HEAD^') });
  moveTagToRemote(previous.tag, tagObject(previous.tag));
  const candidate = await releaseAssets(t, now, 'g000026', { repo: g.workspace, commit: g.head });
  const candidateTagObject = tagObject(candidate.tag);
  // actions/checkout with fetch-depth 0 brings every tag origin has; the candidate's own is not among them yet
  git(g.workspace, 'fetch', '--quiet', '--no-tags', g.bare, '+refs/tags/*:refs/tags/*');

  // the previous package sealed on the door, its acceptance on its Release
  const subject = (await previous.input('open')).delivery.candidate;
  const previousRequest = JSON.parse(previous.asset(`${previous.tag}.acceptance-request.json`));
  let acceptance;
  await dbFixture.seedSealedPackage({ admin, human }, 'g000025', subject.sourceSha256, subject, async input => {
    acceptance = acceptanceBytes(acceptanceOf(previousRequest, { decision: input.grantId, receipt: input.receiptId, acceptedAt: input.acceptedAt.replace('.000Z', 'Z') }));
    await admin.query(`update whimwren_private.fleet_accepted_v1 set sealed_at=clock_timestamp(), acceptance_sha256=$2, source_sha256=$3, source_commit=$4
      where grant_id=$1`, [input.grantId, sha(acceptance), subject.sourceSha256, subject.commit]);
  });
  await admin.query('update whimwren_private.ci_node_liveness_v1 set reported_source_sha256=$1', [subject.sourceSha256]);
  const asset = (name, bytes) => ({ name, size: bytes.length, sha256: sha(bytes), b64: Buffer.from(bytes).toString('base64') });
  const statePath = path.join(root, 'gh-state.json');
  const stateOf = list => list.map(({ id, ...a }) => a);
  await fs.writeFile(statePath, JSON.stringify({ calls: [], assets: candidate.assets(), releases: [candidate.tag],
    other: { [previous.tag]: [...stateOf(previous.assets()), asset(`${previous.tag}.acceptance.json`, acceptance)] } }));

  const bin = path.join(root, 'bin');
  await fs.mkdir(bin, { recursive: true });
  await fs.writeFile(path.join(bin, 'gh-shim.mjs'), GH_SHIM);
  await fs.writeFile(path.join(bin, 'docker-shim.mjs'), DOCKER_SHIM);
  await writeLauncher(bin, 'gh', path.join(bin, 'gh-shim.mjs'));
  await writeLauncher(bin, 'docker', path.join(bin, 'docker-shim.mjs'));
  const ghLog = path.join(root, 'gh.log'), dockerLog = path.join(root, 'docker.log');
  await fs.writeFile(path.join(root, 'gh-config.json'), JSON.stringify({ bare: g.bare, repo: REPO, commit: g.head, check: 'S', landed: '2026-12-14T00:00:00Z',
    log: ghLog, state: statePath, fixtures: FLEET_FIXTURES }));
  const params = admin.connectionParameters;
  const pgModule = path.join(checkout, ...appDir.split('/'), 'node_modules', 'pg', 'lib', 'index.js');
  await fs.writeFile(path.join(root, 'db-config.json'), JSON.stringify({ log: dockerLog, pg: pgModule, host: params.host, port: Number(params.port),
    user: params.user, password: params.password, database: params.database }));
  const supabaseHost = new URL(/https:\/\/[a-z0-9]+\.supabase\.co/.exec(await fs.readFile(path.join(checkout, ...appDir.split('/'), 'app', 'supabase-public-config.ts'), 'utf8'))[0]).hostname;
  const endpoints = await startEndpoints({ dir: root, statePath, anon, supabaseHost,
    prereqHosts: (await pinnedPrereqUrls(checkout)).map(url => url.hostname) });
  closers.push(endpoints.close);

  const step = await publishStep(checkout);
  const runner = path.join(root, 'runner');
  await fs.mkdir(runner, { recursive: true });
  const databaseUrl = `postgres://${encodeURIComponent(params.user)}:${encodeURIComponent(params.password)}@${params.host}:${params.port}/${params.database}`;
  const bareUrl = g.bare.replaceAll('\\', '/');
  const env = { ...process.env, PATH: bin + path.delimiter + process.env.PATH, REHEARSAL_GH_CONFIG: path.join(root, 'gh-config.json'),
    REHEARSAL_DB_CONFIG: path.join(root, 'db-config.json'), ...JOB_ENV(g.head), GITHUB_WORKSPACE: g.workspace, RUNNER_TEMP: runner,
    ...stepEnv(step, { GH_TOKEN: 'rehearsal-job-token', WHIMWREN_MIGRATION_DATABASE_URL: databaseUrl }),
    GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: `url.${bareUrl}.insteadOf`, GIT_CONFIG_VALUE_0: `https://github.com/${REPO}.git`,
    GIT_CONFIG_KEY_1: `url.${bareUrl}.insteadOf`, GIT_CONFIG_VALUE_1: `https://github.com/${REPO}`,
    GIT_TERMINAL_PROMPT: '0', NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: `http://127.0.0.1:${endpoints.port}`, NODE_EXTRA_CA_CERTS: endpoints.ca };
  for (const name of ['GITHUB_TOKEN', 'EXPECTED_RELEASE_SHA', 'NO_PROXY', 'no_proxy', 'HTTP_PROXY', 'https_proxy', 'http_proxy']) delete env[name];

  const spawnNode = (argv, extraEnv = {}) => new Promise(resolve => {
    const child = spawn(argv[0], argv.slice(1), { cwd: g.workspace, env: { ...env, ...extraEnv }, windowsHide: true });
    const out = [], err = [];
    child.stdout.on('data', d => out.push(d)); child.stderr.on('data', d => err.push(d));
    child.on('close', status => resolve({ status, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') }));
  });
  const lastJson = text => { const lines = text.trim().split(/\r?\n/).filter(l => l.startsWith('{')); return lines.length ? JSON.parse(lines.at(-1)) : null; };
  const readLog = async file => (await fs.readFile(file, 'utf8').catch(() => '')).split('\n').filter(Boolean).map(l => JSON.parse(l));
  // the step's command line, run as the workflow file has it
  const stepCommand = (vars = {}) => commandWords(step.run, { GITHUB_SHA: g.head, RUNNER_TEMP: runner, ...vars });
  // Owner's page: the pending fleet.accept request, confirmed through the real RPCs
  const approve = async () => {
    const { rows } = await admin.query("select id from whimwren_private.owner_requests_v1 where action='fleet.accept' and status='pending' order by created_at desc limit 1");
    if (!rows.length) throw new Error('no pending fleet.accept request on the door');
    const issue = (await human.query('select public.whimwren_owner_grant_confirmation_issue_v1($1) v', [{ request_id: rows[0].id, choice: 'once' }])).rows[0].v;
    return (await human.query('select public.whimwren_owner_grant_v1($1) v', [{ confirmation_token: issue.confirmation_token, view_digest: issue.view_digest }])).rows[0].v;
  };
  // The workflow's "Record the previous package interface replay" step, run as the real child on the candidate's commit. The replay itself
  // (previousContractCheck) is not run here: its verdict is built from the facts the previous package left on the door.
  const recordInterfaces = async () => {
    const row = (await admin.query(`select repository, version, request_sha256, archive_sha256, acceptance_sha256 from whimwren_private.fleet_accepted_v1
      where sealed_at is not null and version=$1`, ['g000025'])).rows[0];
    const evidence = { contract: 'clued.fleet-previous-interface.v1', status: 'PASS', runId: '1234567', workflowCommit: g.head,
      candidate: { repository: REPO, commit: g.head }, checkedAt: (await admin.query('select clock_timestamp() v')).rows[0].v.getTime(), migrationsSha256: migrationTreeDigest(g.head, g.workspace),
      previous: { repository: row.repository, version: row.version, commit: subject.commit, archiveSha256: row.archive_sha256,
        requestSha256: row.request_sha256, acceptanceSha256: row.acceptance_sha256 } };
    return spawnNode(['node', 'scripts/ci/whimwren-fleet-accept.mjs', 'record-interfaces'], { FLEET_INTERFACE_RESULT: JSON.stringify(evidence),
      GITHUB_RUN_ID: evidence.runId, WHIMWREN_FLEET_DATABASE_URL: databaseUrl, NODE_OPTIONS: '' });
  };
  return { root, git: g, db, previous, candidate, env, runner, step, stepCommand, spawnNode, lastJson, endpoints, statePath, approve, recordInterfaces,
    pushTag: () => moveTagToRemote(candidate.tag, candidateTagObject),
    remoteHasTag: tag => { try { git(g.bare, 'rev-parse', '-q', '--verify', `refs/tags/${tag}`); return true; } catch { return false; } },
    ghLog: () => readLog(ghLog), dockerLog: () => readLog(dockerLog),
    state: async () => JSON.parse(await fs.readFile(statePath, 'utf8')) };
}
