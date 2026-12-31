// 任务 cbe653ca PR-0（PLAN-cbe653ca-probeB-auto-20261213 第二节第 1 步、第五节第 1、2 条；框架修订 36）：
// 本机引导脚本 bootstrap.mjs 与部署工作流的手动入口、冒烟步。网络与子进程全部走注入的桩；唯一真实的网络是本机 127.0.0.1 的引导页，
// 由测试里“Owner 的浏览器”桩去访问。模块在用例里加载：修前它不存在，各条用例各自红。
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..', '..');
const boot = () => import('./bootstrap.mjs');

const TOKEN = 'cf-token-SECRET-0123456789abcdef';
const ACCOUNT = 'acc123';
const WORKER = 'whimwren-ci-runner-jit';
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
    probes: 0, deletes: 0, sleeps: [], reads: 0,
    runConclusion: options.runConclusion ?? 'success', smokeStatus: options.smokeStatus ?? 400, secretPutFails: options.secretPutFails ?? false,
    probeStatus: options.probeStatus ?? 200, conversionFailures: options.conversionFailures ?? 0, conversionThrows: options.conversionThrows ?? 0,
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
      const body = JSON.parse(init.body);
      if (body.name === 'WHIMWREN_CI_JIT_PROBE') {
        w.probes += 1;
        return w.probeStatus === 200 ? json(200, { success: true }) : json(w.probeStatus, { success: false, errors: [{ code: 9109, message: 'no write access' }] });
      }
      w.secretPuts.push({ url: u, body, at: w.execs.length });
      if (w.secretPutFails) return json(500, { success: false, errors: [{ message: `boom ${init.body}` }] });
      return json(200, { success: true });
    }
    if (method === 'DELETE' && u.startsWith(`${CF}/accounts/${ACCOUNT}/workers/scripts/${WORKER}/secrets`)) { w.deletes += 1; return json(200, { success: true }); }
    if (method === 'POST' && /^https:\/\/api\.github\.com\/app-manifests\/[^/]+\/conversions$/.test(u)) {
      w.conversions += 1;
      if (w.conversionThrows > 0) { w.conversionThrows -= 1; throw new Error('socket hang up'); }
      if (w.conversions <= w.conversionFailures) return json(502, { message: 'slow down' });
      return json(201, { id: 777, slug: 'whimwren-ci-runner-jit-app', pem: PEM, client_secret: 'x', webhook_secret: null });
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
    fetch: w.fetch, exec: w.exec, openUrl: w.openUrl,
    readToken: async () => { w.reads += 1; return TOKEN; },
    sleep: async (ms) => { w.sleeps.push(ms); },
    encryptToken: async (text) => `DPAPI-STUB:${[...text].reverse().join('')}`,
    decryptToken: async (blob) => [...String(blob).replace(/^DPAPI-STUB:/, '')].reverse().join(''),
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
    const allowed = [`${CF}/accounts`, `${CF}/accounts/${ACCOUNT}/workers/subdomain`,
      `${CF}/accounts/${ACCOUNT}/workers/scripts/${WORKER}/secrets`, `${CF}/accounts/${ACCOUNT}/workers/scripts/${WORKER}/secrets/WHIMWREN_CI_JIT_PROBE`];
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
    assert.deepEqual(execsWithToken[0].args.slice(0, 3), ['secret', 'set', 'WHIMWREN_CI_JIT_CLOUDFLARE_TOKEN']);
    assert.equal(execsWithToken[0].input, TOKEN, 'the token goes in on stdin, never in argv');
    assert.ok(execsWithToken[0].args.includes('whimwren-ci-jit'));
    const varSet = w.execs.find((e) => e.args.join(' ').startsWith('variable set'));
    assert.deepEqual(varSet.args.slice(0, 3), ['variable', 'set', 'WHIMWREN_CI_JIT_CLOUDFLARE_ACCOUNT_ID']);
    assert.ok(varSet.args.includes(ACCOUNT));
    const dispatch = w.execs.find((e) => e.args.join(' ').startsWith('workflow run'));
    assert.ok(dispatch.args.includes('whimwren-ci-runner-jit-deploy.yml') && dispatch.args.includes('first_deploy=true'));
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
  assert.ok(specs.every((s) => s.startsWith('node:') || s === './owner-window.mjs'), specs.join(','));
});

const WORKFLOW = readFileSync(path.join(ROOT, '.github/workflows/whimwren-ci-runner-jit-deploy.yml'), 'utf8');

// 作业级 if 与冒烟步的 FIRST_DEPLOY 判断都锚定整行：只改末尾加 `|| true`、或只删掉 `&& [ "$FIRST_DEPLOY" = true ]`，
// 都必须被下面这两条正则抓住（审查举的两种改坏）。
const JOB_IF = /^ {4}if: \$\{\{ github\.event_name == 'push' \|\| github\.ref == 'refs\/heads\/main' \}\}$/m;
function assertFirstDeployGate(text, what) {
  assert.match(text, JOB_IF, `${what}: the job-level if is exactly the ref gate, nothing OR-ed onto it`);
  const lines = text.split('\n').filter((line) => line.includes('[ "$FIRST_DEPLOY" = true ]'));
  assert.equal(lines.length, 1, `${what}: exactly one line carries the FIRST_DEPLOY test`);
  const line = lines[0];
  assert.match(line, /^ {10}if \[ "\$status" = 503 \] && grep -q NOT_CONFIGURED "\$RUNNER_TEMP\/smoke\.json" && \[ "\$FIRST_DEPLOY" = true \]; then$/,
    `${what}: 503, NOT_CONFIGURED and FIRST_DEPLOY are one and the same condition`);
  assert.ok(!line.includes('|| true') && !line.includes('|| :'), `${what}: the condition is not short-circuited`);
}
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
  assert.match(step, /timeout-minutes: \d+/);
  assertFirstDeployGate(WORKFLOW, 'the shipped workflow');
});

test('部署工作流挡板：作业级 if 加 `|| true`、或删掉 FIRST_DEPLOY 判断，锚定正则都会红', () => {
  assertFirstDeployGate(WORKFLOW, 'shipped');
  const loosened = WORKFLOW.replace(JOB_IF, "    if: ${{ github.event_name == 'push' || github.ref == 'refs/heads/main' || true }}");
  assert.notEqual(loosened, WORKFLOW, 'the mutation really applied');
  assert.doesNotMatch(loosened, JOB_IF, 'a job-level if widened with `|| true` is caught');
  const dropped = WORKFLOW.replace(' && [ "$FIRST_DEPLOY" = true ]', '');
  assert.notEqual(dropped, WORKFLOW, 'the mutation really applied');
  assert.throws(() => assertFirstDeployGate(dropped, 'mutated'), /FIRST_DEPLOY|one and the same condition/);
  assert.throws(() => assertFirstDeployGate(loosened, 'mutated'), /job-level if/);
});

// —— 审查“必须改”1–4 的返修用例 ——

const extraFiles = (w) => readdirSync(w.dir).filter((f) => f !== 'state.json');

test('返修 1：令牌加密存进状态目录，续跑不再要求粘贴（第二次 run 的 readToken 次数为 0），全部成功后删掉密文', async () => {
  const { run } = await boot();
  const w = world({ runConclusion: 'failure' });
  try {
    await assert.rejects(run(w.deps()));
    const afterFirst = w.reads;
    assert.ok(afterFirst >= 1, 'the first run asks the Owner once');
    assert.deepEqual(extraFiles(w), ['token.enc'], 'the token is kept, encrypted, for the resume');
    assert.ok(!readFileSync(path.join(w.dir, 'token.enc'), 'utf8').includes(TOKEN), 'the plaintext never reaches the disk');
    w.runConclusion = 'success';
    const result = await run(w.deps());
    assert.equal(result.issuer, ISSUER);
    assert.equal(w.reads, afterFirst, 'the resumed run pastes nothing');
    assert.deepEqual(extraFiles(w), [], 'the encrypted token is deleted once everything succeeded');
  } finally { w.cleanup(); }
});

test('首跑：状态目录不存在时写 token.enc 不抛 ENOENT', async () => {
  const { run } = await boot();
  const w = world({ runConclusion: 'failure' });
  try {
    // statePath 指向一个不存在的子目录（w.dir 存在，但 w.dir/sub 不存在）
    w.statePath = path.join(w.dir, 'sub', 'state.json');
    await assert.rejects(run(w.deps()), (error) => {
      assert.ok(!String(error).includes('ENOENT'), '写 token.enc 前应已建好目录，不应出现 ENOENT');
      return !String(error.message).includes('ENOENT');
    });
    const tokenEnc = path.join(path.dirname(w.statePath), 'token.enc');
    assert.ok(existsSync(tokenEnc), 'token.enc was written in step 1');
  } finally { w.cleanup(); }
});

test('返修 1：加解密走 powershell 的 DPAPI，令牌只经标准输入，不进命令行参数', async () => {
  const { encryptTokenWith, decryptTokenWith } = await boot();
  const calls = [];
  const spawn = (cmd, args, opts) => { if (!args.includes('-EncodedCommand')) return { status: 0, stdout: 'C:\\Modules', stderr: '' }; calls.push({ cmd, args, opts }); return { status: 0, stdout: 'cipher', stderr: '' }; };
  assert.equal(encryptTokenWith(spawn, TOKEN), 'cipher');
  assert.equal(decryptTokenWith(spawn, 'cipher'), 'cipher');
  for (const c of calls) {
    assert.equal(c.cmd, 'powershell.exe');
    assert.ok(!c.args.some((a) => String(a).includes(TOKEN)), 'the token is never an argument');
  }
  assert.equal(calls[0].opts.input, TOKEN, 'the token goes in on stdin');
  const decoded = Buffer.from(calls[0].args.at(-1), 'base64').toString('utf16le');
  assert.match(decoded, /ConvertTo-SecureString/);
  assert.match(decoded, /ConvertFrom-SecureString/, 'the ciphertext is DPAPI-bound to this user');
  assert.ok(!decoded.includes(TOKEN), 'the script itself carries no token');
  const back = Buffer.from(calls[1].args.at(-1), 'base64').toString('utf16le');
  assert.match(back, /ConvertTo-SecureString/);
  assert.equal(calls[1].opts.input, 'cipher', 'the ciphertext goes in on stdin too');
});

test('返修 2：App 名带随机后缀并记进状态；状态里已有 appId/slug 时续跑复用，不新建 App', async () => {
  const { run, buildManifest } = await boot();
  const w = world();
  try {
    assert.match(buildManifest(45678, `https://github.com/${REPO}`).name, /^whimwren-ci-runner-jit-[0-9a-f]{6,}$/);
    await run(w.deps());
    const name = w.manifests[0].manifest.name;
    assert.match(name, /^whimwren-ci-runner-jit-[0-9a-f]{6,}$/, 'the App name is not the fixed one');
    const state = JSON.parse(readFileSync(w.statePath, 'utf8'));
    assert.equal(state.appName, name, 'the suffix is recorded in the state');
    assert.ok(state.appId && state.appSlug);
  } finally { w.cleanup(); }
});

test('返修 2：状态里已记下 appId 与 slug，续跑就复用那个 App，不再建、不再换私钥', async () => {
  const { run } = await boot();
  const w = world();
  try {
    // app 步没打完成标记，但 appId 与 slug 已经在状态里：续跑只能复用，绝不能再建一个（会撞名、留孤儿）。
    writeFileSync(w.statePath, JSON.stringify({
      version: 1, steps: { token: true, deploy: true, install: true }, accountId: ACCOUNT,
      appId: 777, appSlug: 'whimwren-ci-runner-jit-app', appName: 'whimwren-ci-runner-jit-deadbeef',
    }, null, 2));
    const result = await run(w.deps());
    assert.equal(result.issuer, ISSUER);
    assert.equal(w.manifests.length, 0, 'no second GitHub App');
    assert.equal(w.conversions, 0);
    assert.equal(w.secretPuts.length, 0, 'the recorded App is reused as it is');
    assert.ok(w.logs.some((l) => l.includes('whimwren-ci-runner-jit-app')), 'says which App it reuses');
    assert.ok(!w.opened.some((u) => /^https:\/\/github\.com\/(settings\/apps|apps)/.test(u)), 'no App or install page is opened');
  } finally { w.cleanup(); }
});

test('返修 3：Cloudflare secrets 接口不可写就先报错退出，一个 GitHub App 都不建', async () => {
  const { run } = await boot();
  const w = world({ probeStatus: 403 });
  try {
    await assert.rejects(run(w.deps()), /Cloudflare/);
    assert.equal(w.probes, 1, 'a 4xx is not retried');
    assert.equal(w.manifests.length, 0, 'no GitHub App is created when Cloudflare cannot be written');
    assert.equal(w.conversions, 0);
    assert.ok(!w.opened.some((u) => u.startsWith('http://127.0.0.1:')), 'the Owner is not sent to the App page');
    assert.equal(w.dispatched, 1, 'the deploy still happened');
  } finally { w.cleanup(); }
});

test('返修 3：写 Worker secret 用指数退避约一分钟，报错不再要人手删孤儿 App', async () => {
  const { run } = await boot();
  const w = world({ secretPutFails: true });
  try {
    await assert.rejects(run(w.deps()), (error) => {
      assert.ok(!/孤儿|手动|删掉/.test(String(error)), 'no manual clean-up instruction');
      return true;
    });
    assert.deepEqual(w.sleeps, [1000, 2000, 4000, 8000, 16000, 32000], 'exponential backoff, about a minute in total');
    const total = w.sleeps.reduce((a, b) => a + b, 0);
    assert.ok(total >= 50000 && total <= 70000, `about a minute, got ${total}`);
    assert.equal(w.secretPuts.length, 7, 'one probe plus six attempts');
    assert.ok(!w.logs.some((l) => /孤儿|手动删/.test(l)), 'the log does not ask for a manual deletion either');
  } finally { w.cleanup(); }
});

test('返修 3：manifest 换 App 对 5xx 与网络错误重试，成功后才继续', async () => {
  const { run } = await boot();
  const first = world({ conversionFailures: 2 });
  try {
    const result = await run(first.deps());
    assert.equal(result.issuer, ISSUER);
    assert.equal(first.conversions, 3);
    assert.ok(first.sleeps.length > 0, 'it waited between attempts');
  } finally { first.cleanup(); }
  const second = world({ conversionThrows: 2 });
  try {
    const result = await run(second.deps());
    assert.equal(result.issuer, ISSUER);
    assert.equal(second.conversions, 3);
  } finally { second.cleanup(); }
});

test('返修 4：取令牌的 powershell 不再带 -NonInteractive，Get-Credential 失败抛明确的中文错', async () => {
  const { readTokenViaCredential } = await boot();
  const seen = [];
  const isVisible = (args) => !args.includes('-NonInteractive');
  const ok = (cmd, args) => { if (!isVisible(args)) return { status: 0, stdout: 'C:\\Modules', stderr: '' }; seen.push({ cmd, args }); return { status: 0, stdout: `  ${TOKEN}\n`, stderr: '' }; };
  assert.equal(readTokenViaCredential(ok), TOKEN);
  assert.equal(seen[0].cmd, 'powershell.exe');
  assert.ok(!seen[0].args.includes('-NonInteractive'), 'an interactive prompt needs a desktop');
  assert.ok(seen[0].args.some((a) => String(a).includes('Get-Credential')));
  for (const status of [1, 2, null]) {
    assert.throws(() => readTokenViaCredential((cmd, args) => { if (!isVisible(args)) return { status: 0, stdout: 'C:\\Modules', stderr: '' }; seen.push({ cmd, args }); return { status, stdout: '', stderr: 'no prompt' }; }),
      (error) => { assert.match(String(error), /令牌/); return true; }, `exit ${status}`);
  }
  assert.throws(() => readTokenViaCredential((cmd, args) => ({ status: 0, stdout: isVisible(args) ? '   ' : 'C:\\Modules', stderr: '' })), /令牌/);
});

// ---- a4dfc758：给 Owner 弹窗前先洗环境并自检 ----
const MACHINE_PSMP = 'C:\\Program Files\\WindowsPowerShell\\Modules;C:\\Windows\\system32\\WindowsPowerShell\\v1.0\\Modules';
const DIRTY_ENV = {
  Path: 'C:\\Windows', PSModulePath: 'C:\\Program Files\\PowerShell\\7\\Modules;C:\\Users\\x\\Documents\\PowerShell\\Modules',
  PSExecutionPolicyPreference: 'Bypass', POWERSHELL_DISTRIBUTION_CHANNEL: 'MSI:Windows 11', POWERSHELL_TELEMETRY_OPTOUT: '1',
};
// 假 spawn：按脚本内容分辨 取 PSModulePath 的探测 / 无界面自检 / 可见窗口；返回调用记录
function fakeOwnerSpawn({ probeStatus = 0, checkStatus = 0, checkStderr = '' } = {}) {
  const calls = [];
  const fn = (cmd, args, opts) => {
    const script = String(args.at(-1));
    let kind = 'visible';
    if (script.includes('GetEnvironmentVariable')) kind = 'probe';
    else if (args.includes('-NonInteractive')) kind = 'check';
    calls.push({ kind, cmd, args, opts });
    if (kind === 'probe') return { status: probeStatus, stdout: `${MACHINE_PSMP}\n`, stderr: probeStatus ? 'probe boom' : '' };
    if (kind === 'check') return { status: checkStatus, stdout: '', stderr: checkStderr };
    return { status: 0, stdout: TOKEN, stderr: '' };
  };
  return { fn, calls };
}

test('a4dfc758：可见窗口的子进程环境用 Machine 级 PSModulePath，不带 pwsh 7 路径与 PSExecutionPolicyPreference', async () => {
  const { spawnOwnerWindow } = await import(pathToFileURL(path.join(HERE, 'owner-window.mjs')).href);
  const { fn, calls } = fakeOwnerSpawn();
  spawnOwnerWindow('Get-Credential', { spawnFn: fn, baseEnv: DIRTY_ENV });
  const visible = calls.find((c) => c.kind === 'visible');
  assert.ok(visible, 'the visible window was spawned');
  assert.ok(visible.opts.env, 'the visible spawn gets an explicit env');
  assert.equal(visible.opts.env.PSModulePath, MACHINE_PSMP);
  assert.ok(!/PowerShell\\7/i.test(visible.opts.env.PSModulePath), 'no pwsh 7 module path');
  assert.ok(!('PSExecutionPolicyPreference' in visible.opts.env));
  assert.ok(!('POWERSHELL_DISTRIBUTION_CHANNEL' in visible.opts.env));
  assert.equal(visible.opts.env.Path, 'C:\\Windows', 'unrelated variables are kept');
  assert.equal(DIRTY_ENV.PSExecutionPolicyPreference, 'Bypass', 'the caller env is not mutated');
});

test('a4dfc758：无界面自检不过就不弹窗，抛出带码并含探针 stderr 的错误', async () => {
  const { spawnOwnerWindow } = await import(pathToFileURL(path.join(HERE, 'owner-window.mjs')).href);
  const { fn, calls } = fakeOwnerSpawn({ checkStatus: 1, checkStderr: 'Microsoft.PowerShell.Security load failed' });
  assert.throws(() => spawnOwnerWindow('Get-Credential', { spawnFn: fn, baseEnv: DIRTY_ENV }),
    (error) => { assert.equal(error.code, 'OWNER_WINDOW_SELFCHECK_FAILED'); assert.match(String(error), /Microsoft\.PowerShell\.Security load failed/); return true; });
  assert.equal(calls.filter((c) => c.kind === 'visible').length, 0, 'no visible window was spawned');
  const check = calls.find((c) => c.kind === 'check');
  assert.equal(check.opts.env.PSModulePath, MACHINE_PSMP, 'the self-check runs in the same cleaned env');
});

test('a4dfc758：取 Machine PSModulePath 的探测先于自检与可见窗口；探测失败也不弹', async () => {
  const { spawnOwnerWindow } = await import(pathToFileURL(path.join(HERE, 'owner-window.mjs')).href);
  const good = fakeOwnerSpawn();
  spawnOwnerWindow('Get-Credential', { spawnFn: good.fn, baseEnv: DIRTY_ENV });
  assert.deepEqual(good.calls.map((c) => c.kind), ['probe', 'check', 'visible']);
  const bad = fakeOwnerSpawn({ probeStatus: 1 });
  assert.throws(() => spawnOwnerWindow('Get-Credential', { spawnFn: bad.fn, baseEnv: DIRTY_ENV }), (error) => error.code === 'OWNER_WINDOW_ENV_PROBE_FAILED');
  assert.equal(bad.calls.filter((c) => c.kind === 'visible').length, 0);
});
