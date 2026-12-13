// 任务 cbe653ca PR-0（PLAN-cbe653ca-probeB-auto-20261213 第二节第 1 步、第五节第 1、2 条；框架修订 36）：
// 本机引导脚本 bootstrap.mjs 与部署工作流的手动入口、冒烟步。网络与子进程全部走注入的桩；唯一真实的网络是本机 127.0.0.1 的引导页，
// 由测试里“Owner 的浏览器”桩去访问。模块在用例里加载：修前它不存在，各条用例各自红。
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..', '..');
const boot = () => import('./bootstrap.mjs');

const TOKEN = 'cf-token-SECRET-0123456789abcdef';
const ACCOUNT = 'acc123';
const WORKER = 'clued-ci-runner-jit';
const REPO = 'owner/repo';
const CF = 'https://api.cloudflare.com/client/v4';
const SUBDOMAIN = 'jit-sub';
const ISSUER = `https://${WORKER}.${SUBDOMAIN}.workers.dev`;
const PEM = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs1', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } }).privateKey;
const PEM_BODY = PEM.split('\n').filter((line) => line && !line.startsWith('-----'));

const unescapeHtml = (s) => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const httpGet = (url) => new Promise((resolve, reject) => {
  http.get(url, (res) => { let body = ''; res.setEncoding('utf8'); res.on('data', (c) => { body += c; }); res.on('end', () => resolve({ status: res.statusCode, body })); }).on('error', reject);
});
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

// 一套完整的桩：GitHub、Cloudflare、gh 命令行，以及“Owner 在浏览器里点三下”。
function world(options = {}) {
  const w = {
    fetches: [], execs: [], opened: [], logs: [], manifests: [], secretPuts: [], conversions: 0, smoke: 0,
    runConclusion: options.runConclusion ?? 'success', smokeStatus: options.smokeStatus ?? 400, secretPutFails: options.secretPutFails ?? false,
    runs: [{ databaseId: 5 }], dispatched: 0, ghSecretSets: [], ghVarSets: [],
  };
  w.dir = mkdtempSync(path.join(process.env.TEMP ?? os.tmpdir(), 'jit-bootstrap-'));
  w.statePath = path.join(w.dir, 'state.json');
  w.fetch = async (url, init = {}) => {
    const headers = Object.fromEntries(Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
    w.fetches.push({ url: String(url), method: init.method ?? 'GET', headers, body: init.body });
    const u = String(url), method = init.method ?? 'GET';
    if (u === `${CF}/accounts`) return json(200, { success: true, result: [{ id: ACCOUNT, name: 'jit' }] });
    if (u === `${CF}/accounts/${ACCOUNT}/workers/subdomain`) return json(200, { success: true, result: { subdomain: SUBDOMAIN } });
    if (method === 'PUT' && u.startsWith(`${CF}/accounts/${ACCOUNT}/workers/scripts/${WORKER}/secrets`)) {
      w.secretPuts.push({ url: u, body: JSON.parse(init.body), at: w.execs.length });
      if (w.secretPutFails) return json(500, { success: false, errors: [{ message: `boom ${init.body}` }] });
      return json(200, { success: true });
    }
    if (method === 'POST' && /^https:\/\/api\.github\.com\/app-manifests\/[^/]+\/conversions$/.test(u)) {
      w.conversions += 1;
      return json(201, { id: 777, slug: 'clued-ci-runner-jit-app', pem: PEM, client_secret: 'x', webhook_secret: null });
    }
    if (method === 'POST' && u === `${ISSUER}/v1/runner/jit`) { w.smoke += 1; return json(w.smokeStatus, { codes: [w.smokeStatus === 400 ? 'INPUT_INVALID' : 'NOT_CONFIGURED'] }); }
    return json(404, { message: `unexpected ${method} ${u}` });
  };
  w.exec = async (cmd, args = [], opts = {}) => {
    w.execs.push({ cmd, args: [...args], input: opts.input ?? null });
    const a = args.join(' ');
    if (cmd !== 'gh') return { status: 1, stdout: '', stderr: `unexpected ${cmd}` };
    if (a.startsWith('secret set')) { w.ghSecretSets.push(args[2]); return { status: 0, stdout: '', stderr: '' }; }
    if (a.startsWith('variable set')) { w.ghVarSets.push(args[2]); return { status: 0, stdout: '', stderr: '' }; }
    if (a.startsWith('workflow run')) { w.dispatched += 1; w.runs.push({ databaseId: 5 + w.dispatched }); return { status: 0, stdout: '', stderr: '' }; }
    if (a.startsWith('run list')) return { status: 0, stdout: JSON.stringify(w.runs), stderr: '' };
    if (a.startsWith('run view')) return { status: 0, stdout: JSON.stringify({ status: 'completed', conclusion: w.runConclusion }), stderr: '' };
    return { status: 1, stdout: '', stderr: `unexpected gh ${a}` };
  };
  // “Owner”：引导页点 Create、GitHub 回调、Install。
  w.openUrl = async (url) => {
    w.opened.push(url);
    if (url.startsWith('http://127.0.0.1:')) {
      setImmediate(async () => {
        const page = await httpGet(url);
        const action = unescapeHtml(/<form[^>]*action="([^"]+)"/.exec(page.body)[1]);
        const manifest = JSON.parse(unescapeHtml(/name="manifest"[^>]*value="([^"]*)"/.exec(page.body)[1]));
        const state = new URL(action).searchParams.get('state');
        w.manifests.push({ action, manifest });
        await httpGet(`${manifest.redirect_url}?code=CODE1&state=${state}`);
      });
    } else if (/github\.com\/apps\/[^/]+\/installations\/new/.test(url)) {
      setImmediate(async () => {
        const state = new URL(url).searchParams.get('state');
        const manifest = w.manifests.at(-1).manifest;
        await httpGet(`${manifest.setup_url}?installation_id=9&setup_action=install&state=${state}`);
      });
    }
  };
  w.deps = () => ({
    fetch: w.fetch, exec: w.exec, openUrl: w.openUrl, readToken: async () => TOKEN, sleep: async () => {},
    log: (line) => w.logs.push(String(line)), statePath: w.statePath, repo: REPO,
  });
  w.cleanup = () => rmSync(w.dir, { recursive: true, force: true });
  return w;
}

const allText = (w) => [w.logs.join('\n'), ...readdirSync(w.dir).map((f) => readFileSync(path.join(w.dir, f), 'utf8')),
  ...w.execs.map((e) => JSON.stringify(e.args)), ...w.opened].join('\n');

test('manifest：权限恰为 administration:write，无 webhook，redirect_url 指向本机', async () => {
  const { buildManifest } = await boot();
  const m = buildManifest(45678, `https://github.com/${REPO}`);
  assert.deepEqual(m.default_permissions, { administration: 'write' });
  assert.equal(m.hook_attributes, undefined);
  assert.deepEqual(m.default_events ?? [], []);
  assert.equal(m.public, false);
  assert.match(m.redirect_url, /^http:\/\/127\.0\.0\.1:45678\//);
  assert.match(m.setup_url, /^http:\/\/127\.0\.0\.1:45678\//);
});

test('整条流程：私钥不出现在输出、日志、状态文件、命令参数里，只进 Cloudflare 的 secret 写入', async () => {
  const { run } = await boot();
  const w = world();
  try {
    const result = await run(w.deps());
    assert.equal(result.issuer, ISSUER);
    const sent = w.manifests[0].manifest;
    assert.deepEqual(sent.default_permissions, { administration: 'write' });
    assert.equal(sent.hook_attributes, undefined);
    assert.match(sent.redirect_url, /^http:\/\/127\.0\.0\.1:\d+\//);
    const text = allText(w);
    assert.ok(!text.includes(PEM), 'pem');
    for (const line of PEM_BODY.slice(1, 4)) assert.ok(!text.includes(line), 'pem body line');
    assert.ok(!text.includes(TOKEN), 'token');
    assert.deepEqual(w.secretPuts.map((p) => p.body.name).sort(), ['GITHUB_APP_ID', 'GITHUB_APP_PRIVATE_KEY']);
    assert.equal(w.secretPuts.find((p) => p.body.name === 'GITHUB_APP_PRIVATE_KEY').body.text, PEM);
    assert.equal(w.secretPuts.find((p) => p.body.name === 'GITHUB_APP_ID').body.text, '777');
    assert.ok(w.logs.some((l) => l.includes(ISSUER)), 'prints the issuer address');
  } finally { w.cleanup(); }
});

test('失败路径的报错也不带私钥与令牌', async () => {
  const { run } = await boot();
  const w = world({ secretPutFails: true });
  try {
    await assert.rejects(run(w.deps()), (error) => {
      assert.ok(!String(error.stack ?? error).includes(PEM) && !String(error).includes(TOKEN));
      return true;
    });
    const text = allText(w);
    assert.ok(!text.includes(PEM) && !text.includes(TOKEN));
    for (const line of PEM_BODY.slice(1, 4)) assert.ok(!text.includes(line));
  } finally { w.cleanup(); }
});

test('部署未成功时不写 Worker secret，也不去换私钥；成功后才写', async () => {
  const { run } = await boot();
  const w = world({ runConclusion: 'failure' });
  try {
    await assert.rejects(run(w.deps()));
    assert.equal(w.secretPuts.length, 0);
    assert.equal(w.conversions, 0);
    assert.ok(!w.opened.some((u) => u.startsWith('http://127.0.0.1:')), 'no GitHub App page before the deploy');
    w.runConclusion = 'success';
    const ok = await run(w.deps());
    assert.equal(ok.issuer, ISSUER);
    assert.equal(w.secretPuts.length, 2);
    const dispatchAt = w.execs.findIndex((e) => e.args.join(' ').startsWith('workflow run'));
    assert.ok(w.secretPuts.every((p) => p.at > dispatchAt));
  } finally { w.cleanup(); }
});

test('每步幂等：状态文件只记哪步完成与非机密标识，重跑跳过已完成步', async () => {
  const { run } = await boot();
  const w = world({ runConclusion: 'failure' });
  try {
    await assert.rejects(run(w.deps()));
    const first = JSON.parse(readFileSync(w.statePath, 'utf8'));
    assert.ok(!JSON.stringify(first).includes(TOKEN));
    assert.equal(w.ghSecretSets.length, 1);
    assert.equal(w.ghVarSets.length, 1);
    w.runConclusion = 'success';
    await run(w.deps());
    assert.equal(w.ghSecretSets.length, 1, 'the environment secret is not written again');
    assert.equal(w.ghVarSets.length, 1);
    assert.equal(w.dispatched, 2, 'only the failed deploy step repeats');
    const before = { fetches: w.fetches.length, execs: w.execs.length, puts: w.secretPuts.length, opened: w.opened.length, manifests: w.manifests.length };
    const again = await run(w.deps());
    assert.equal(again.issuer, ISSUER);
    assert.deepEqual({ fetches: w.fetches.length, execs: w.execs.length, puts: w.secretPuts.length, opened: w.opened.length, manifests: w.manifests.length }, before,
      'a finished run repeats nothing');
    const state = readFileSync(w.statePath, 'utf8');
    assert.ok(!state.includes(PEM) && !state.includes(TOKEN) && !/BEGIN/.test(state));
  } finally { w.cleanup(); }
});

test('令牌只用于写环境 secret/var 与写 Worker secret、读账户与子域名', async () => {
  const { run } = await boot();
  const w = world();
  try {
    await run(w.deps());
    const allowed = [`${CF}/accounts`, `${CF}/accounts/${ACCOUNT}/workers/subdomain`, `${CF}/accounts/${ACCOUNT}/workers/scripts/${WORKER}/secrets`];
    const withToken = w.fetches.filter((f) => JSON.stringify(f).includes(TOKEN));
    assert.ok(withToken.length >= 4);
    for (const f of withToken) {
      assert.ok(allowed.includes(f.url), `token sent to ${f.url}`);
      assert.equal(f.headers.authorization, `Bearer ${TOKEN}`);
      assert.ok(!f.url.includes(TOKEN) && !String(f.body ?? '').includes(TOKEN));
    }
    assert.ok(w.fetches.filter((f) => f.url.includes('github.com') || f.url.includes('workers.dev')).every((f) => !f.headers.authorization));
    const execsWithToken = w.execs.filter((e) => e.input?.includes(TOKEN) || JSON.stringify(e.args).includes(TOKEN));
    assert.equal(execsWithToken.length, 1);
    assert.deepEqual(execsWithToken[0].args.slice(0, 3), ['secret', 'set', 'CLUED_CI_JIT_CLOUDFLARE_TOKEN']);
    assert.equal(execsWithToken[0].input, TOKEN, 'the token goes in on stdin, never in argv');
    assert.ok(execsWithToken[0].args.includes('clued-ci-jit'));
    const varSet = w.execs.find((e) => e.args.join(' ').startsWith('variable set'));
    assert.deepEqual(varSet.args.slice(0, 3), ['variable', 'set', 'CLUED_CI_JIT_CLOUDFLARE_ACCOUNT_ID']);
    assert.ok(varSet.args.includes(ACCOUNT));
    const dispatch = w.execs.find((e) => e.args.join(' ').startsWith('workflow run'));
    assert.ok(dispatch.args.includes('clued-ci-runner-jit-deploy.yml') && dispatch.args.includes('first_deploy=true'));
  } finally { w.cleanup(); }
});

test('冒烟回 503 NOT_CONFIGURED 时引导失败', async () => {
  const { run } = await boot();
  const w = world({ smokeStatus: 503 });
  try { await assert.rejects(run(w.deps()), /503|NOT_CONFIGURED/); } finally { w.cleanup(); }
});

test('bootstrap.mjs 只用 Node 内置模块，不直接 console 输出机密', () => {
  const source = readFileSync(path.join(HERE, 'bootstrap.mjs'), 'utf8');
  const specs = [...source.matchAll(/\bfrom\s*['"]([^'"]+)['"]/g)].map((m) => m[1]);
  assert.ok(specs.length > 0);
  assert.ok(specs.every((s) => s.startsWith('node:')), specs.join(','));
});

const WORKFLOW = readFileSync(path.join(ROOT, '.github/workflows/clued-ci-runner-jit-deploy.yml'), 'utf8');
test('部署工作流：含 workflow_dispatch（first_deploy 输入），仍保留 push main 的路径过滤', () => {
  assert.match(WORKFLOW, /^on:\n(?:.*\n)*? {2}workflow_dispatch:/m);
  assert.match(WORKFLOW, /workflow_dispatch:\n {4}inputs:\n {6}first_deploy:/);
  assert.match(WORKFLOW, /^ {2}push:\n {4}branches: \[main\]\n {4}paths:/m);
});
test('部署工作流：部署后有冒烟步，POST 空体，期望 400 INPUT_INVALID，503 NOT_CONFIGURED 让作业失败', () => {
  const deploy = WORKFLOW.indexOf('name: Deploy the runner JIT issuer');
  const smoke = WORKFLOW.indexOf('name: Smoke the runner JIT issuer');
  assert.ok(deploy > 0 && smoke > deploy, 'smoke step after the deploy step');
  const step = WORKFLOW.slice(smoke);
  assert.match(step, /steps\.token\.outputs\.ready == 'true'/);
  assert.match(step, /-X POST/);
  assert.match(step, /\/v1\/runner\/jit/);
  assert.match(step, /400/);
  assert.match(step, /INPUT_INVALID/);
  assert.match(step, /NOT_CONFIGURED/);
  assert.match(step, /exit 1/);
  assert.match(step, /first_deploy/, 'only the first deploy may report an unconfigured Worker');
  assert.match(step, /timeout-minutes: \d+/);
  assert.match(WORKFLOW, /github\.ref == 'refs\/heads\/main'/, 'a dispatch from another ref does not reach the environment secrets');
});
