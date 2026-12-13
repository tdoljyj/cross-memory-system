// 一次性 runner 签发 Worker 的本机引导脚本（任务 cbe653ca PR-0；PLAN-cbe653ca-probeB-auto-20261213 第二节第 3 步；框架修订 36）。
// Owner 只在本机引导页点三下（GitHub Create、GitHub Install、Cloudflare Create Token）并在 Windows 原生输入框粘贴一次令牌，其余全自动：
//   token    打开预填的 Cloudflare 创建令牌页，原生输入框读令牌，GET /accounts 读账户 ID，写环境 clued-ci-jit 的 secret 与 var
//   deploy   gh workflow run 首次部署（first_deploy=true），轮询到成功
//   app      本机页 POST manifest 到 GitHub，回调拿 code，换出 App id 与私钥（只在内存），立即写 Worker secret
//   install  打开 App 安装页，等安装回调
//   issuer   读 workers 子域名得签发地址，冒烟（POST 空体应回 400 INPUT_INVALID，503 即失败），输出签发地址
// 每步幂等：状态文件只记“哪步已完成”与非机密标识；失败从失败那步续跑。私钥与令牌只在进程内存，不打印、不落盘、不进命令行参数。
// 只用 Node 内置模块。网络、子进程、浏览器、令牌输入都经 run(deps) 注入，测试不碰真网络。
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CF = 'https://api.cloudflare.com/client/v4';
const WORKER = 'clued-ci-runner-jit';
const WORKFLOW = 'clued-ci-runner-jit-deploy.yml';
const ENVIRONMENT = 'clued-ci-jit';
const TOKEN_SECRET = 'CLUED_CI_JIT_CLOUDFLARE_TOKEN';
const ACCOUNT_VAR = 'CLUED_CI_JIT_CLOUDFLARE_ACCOUNT_ID';
const OWNER_WAIT_MS = 30 * 60 * 1000;
const DEPLOY_POLLS = 720; // 每 5 秒一次，一小时；工作流自己的超时是 41 分钟。

export function buildManifest(port, repoUrl) {
  const base = `http://127.0.0.1:${port}`;
  return {
    name: WORKER, url: repoUrl, redirect_url: `${base}/created`, setup_url: `${base}/installed`, public: false,
    default_permissions: { administration: 'write' }, default_events: [],
  };
}

export function cloudflareTokenUrl() {
  const keys = [{ key: 'workers_scripts', type: 'edit' }, { key: 'account_settings', type: 'read' }];
  return `https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=${encodeURIComponent(JSON.stringify(keys))}&name=${WORKER}&accountId=*&zoneId=all`;
}

const escapeHtml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

function loadState(file) {
  try { const s = JSON.parse(readFileSync(file, 'utf8')); if (s?.version === 1 && s.steps) return s; } catch { /* no state yet */ }
  return { version: 1, steps: {} };
}
function saveState(file, state) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(state, null, 2), { mode: 0o600 });
}

// 本机页：/ 给出自动提交的 manifest 表单；/created、/installed 接 GitHub 的回调。
function startLocalServer(preferredPort) {
  const waiters = new Map();
  let manifestHtml = '';
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const reply = (status, text) => { res.writeHead(status, { 'content-type': 'text/html; charset=utf-8' }); res.end(`<!doctype html><meta charset="utf-8"><p>${text}</p>`); };
    if (url.pathname === '/') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(manifestHtml); return; }
    const waiter = waiters.get(url.pathname);
    if (!waiter) { reply(404, 'not found'); return; }
    if (url.searchParams.get('state') !== waiter.state) { reply(400, 'state mismatch'); return; }
    waiters.delete(url.pathname);
    waiter.resolve(url.searchParams);
    reply(200, 'OK，可以回到命令行窗口。');
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(preferredPort || 0, '127.0.0.1', () => {
      const port = server.address().port;
      resolve({
        port,
        setPage(html) { manifestHtml = html; },
        expect(pathname, state, ms) {
          return new Promise((ok, fail) => {
            const timer = setTimeout(() => { waiters.delete(pathname); fail(new Error(`等 Owner 超时：${pathname}`)); }, ms);
            waiters.set(pathname, { state, resolve: (params) => { clearTimeout(timer); ok(params); } });
          });
        },
        close() { server.closeAllConnections?.(); server.close(); },
      });
    });
  });
}

function realExec(cmd, args = [], opts = {}) {
  const r = spawnSync(cmd, args, { input: opts.input, encoding: 'utf8', windowsHide: true });
  return { status: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}
function realOpenUrl(url) {
  const child = spawn('rundll32', ['url.dll,FileProtocolHandler', url], { detached: true, stdio: 'ignore' });
  child.unref();
}
// Windows 原生凭据输入框：令牌只经子进程的标准输出回到本进程内存，不回显、不落盘。
function realReadToken() {
  const script = "$c = Get-Credential -UserName 'Cloudflare API token' -Message 'Paste the Cloudflare API token in the password box';" +
    'if ($null -eq $c) { exit 2 }; [Console]::Out.Write($c.GetNetworkCredential().Password)';
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: false });
  const token = (r.stdout ?? '').trim();
  if (r.status !== 0 || !token) throw new Error('没有读到令牌（输入框被取消或为空）');
  return token;
}

export async function run(overrides = {}) {
  const repoFromProfiles = () => JSON.parse(readFileSync(path.join(HERE, '..', 'self-hosted', 'node-profiles.json'), 'utf8')).repository;
  const deps = {
    fetch: globalThis.fetch, exec: realExec, openUrl: realOpenUrl, readToken: realReadToken, sleep: (ms) => delay(ms),
    log: (line) => console.log(line), statePath: path.join(process.env.LOCALAPPDATA ?? process.env.TEMP ?? '.', 'clued-ci-jit-bootstrap', 'state.json'),
    waitMs: OWNER_WAIT_MS, ...overrides,
  };
  deps.repo ??= repoFromProfiles();
  const { log } = deps;
  const state = loadState(deps.statePath);
  const done = (name) => state.steps[name] === true;
  const mark = (name) => { state.steps[name] = true; saveState(deps.statePath, state); };
  const save = () => saveState(deps.statePath, state);

  const gh = async (args, input) => {
    const r = await deps.exec('gh', args, { input });
    if (r.status !== 0) throw new Error(`gh ${args[0]} ${args[1]} 失败（退出码 ${r.status}）：${String(r.stderr).trim().slice(0, 300)}`);
    return r.stdout;
  };
  let token = null;
  const getToken = async () => { token ??= (await deps.readToken())?.trim(); if (!token) throw new Error('没有令牌'); return token; };
  const cf = async (method, pathname, body) => {
    const res = await deps.fetch(`${CF}${pathname}`, {
      method, headers: { authorization: `Bearer ${await getToken()}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    const payload = await res.json().catch(() => ({}));
    if (!res.ok || payload.success === false) {
      const codes = (payload.errors ?? []).map((e) => e?.code).filter((c) => c !== undefined).join(',');
      throw new Error(`Cloudflare ${method} ${pathname.replace(/\/accounts\/[^/]+/, '/accounts/<id>')} 失败：HTTP ${res.status}${codes ? ` code ${codes}` : ''}`);
    }
    return payload.result;
  };

  // 1. 令牌与环境
  if (!done('token')) {
    log('步骤 1/5：Cloudflare 创建令牌（点 Continue、Create Token，然后把令牌粘贴进弹出的输入框）');
    await deps.openUrl(cloudflareTokenUrl());
    await getToken();
    const accounts = await cf('GET', '/accounts');
    let account = accounts?.length === 1 ? accounts[0].id : deps.accountId;
    if (!account) throw new Error(`令牌能看到 ${accounts?.length ?? 0} 个账户（${(accounts ?? []).map((a) => a.id).join(', ')}），请用 --account-id 指定`);
    if (!(accounts ?? []).some((a) => a.id === account)) throw new Error('指定的账户 ID 不在令牌可见的账户里');
    await gh(['secret', 'set', TOKEN_SECRET, '--env', ENVIRONMENT, '--repo', deps.repo], await getToken());
    await gh(['variable', 'set', ACCOUNT_VAR, '--env', ENVIRONMENT, '--repo', deps.repo, '--body', account]);
    state.accountId = account;
    mark('token');
    log('环境 secret 与 var 已写入');
  }
  const account = state.accountId;

  // 2. 首次部署
  if (!done('deploy')) {
    log('步骤 2/5：首次部署签发 Worker');
    const listRuns = async () => JSON.parse(await gh(['run', 'list', '--repo', deps.repo, '--workflow', WORKFLOW, '--event', 'workflow_dispatch', '--limit', '10', '--json', 'databaseId']));
    const before = Math.max(0, ...(await listRuns()).map((r) => r.databaseId));
    await gh(['workflow', 'run', WORKFLOW, '--repo', deps.repo, '--ref', 'main', '-f', 'first_deploy=true']);
    let id = null;
    for (let i = 0; i < 60 && id === null; i += 1) {
      id = (await listRuns()).map((r) => r.databaseId).filter((n) => n > before).sort((a, b) => b - a)[0] ?? null;
      if (id === null) await deps.sleep(5000);
    }
    if (id === null) throw new Error('派发后没有看到新的部署运行');
    for (let i = 0; i < DEPLOY_POLLS; i += 1) {
      const view = JSON.parse(await gh(['run', 'view', String(id), '--repo', deps.repo, '--json', 'status,conclusion']));
      if (view.status === 'completed') {
        if (view.conclusion !== 'success') throw new Error(`部署运行 ${id} 结束于 ${view.conclusion}`);
        break;
      }
      if (i === DEPLOY_POLLS - 1) throw new Error(`部署运行 ${id} 一小时未结束`);
      await deps.sleep(5000);
    }
    mark('deploy');
    log('部署成功');
  }

  // 3. GitHub App：创建、换私钥、立即写 Worker secret（私钥只在这一段的内存里）
  let server = null;
  try {
    if (!done('app')) {
      log('步骤 3/5：GitHub App（在打开的页面点 Create GitHub App）');
      server = await startLocalServer(state.port);
      state.port = server.port; save();
      const manifest = buildManifest(server.port, `https://github.com/${deps.repo}`);
      const appState = randomBytes(16).toString('hex');
      server.setPage(`<!doctype html><meta charset="utf-8"><title>clued-ci-runner-jit</title>` +
        `<form id="f" method="post" action="https://github.com/settings/apps/new?state=${appState}">` +
        `<input type="hidden" name="manifest" value="${escapeHtml(JSON.stringify(manifest))}"><button>前往 GitHub 创建 App</button></form>` +
        `<script>document.getElementById('f').submit()</script>`);
      const callback = server.expect('/created', appState, deps.waitMs);
      await deps.openUrl(`http://127.0.0.1:${server.port}/`);
      const code = (await callback).get('code');
      if (!code) throw new Error('GitHub 回调里没有 code');
      const res = await deps.fetch(`https://api.github.com/app-manifests/${encodeURIComponent(code)}/conversions`, {
        method: 'POST', headers: { accept: 'application/vnd.github+json', 'user-agent': 'clued-ci-jit-bootstrap', 'x-github-api-version': '2022-11-28' },
      });
      if (!res.ok) throw new Error(`manifest 换 App 失败：HTTP ${res.status}`);
      const app = await res.json();
      if (!app.id || !app.pem || !app.slug) throw new Error('manifest 换回的内容缺 id、slug 或 pem');
      state.appId = app.id; state.appSlug = app.slug; save();
      const put = async (name, text) => {
        for (let attempt = 1; ; attempt += 1) {
          try { await cf('PUT', `/accounts/${account}/workers/scripts/${WORKER}/secrets`, { name, text, type: 'secret_text' }); return; } catch (error) {
            if (attempt >= 3) {
              log(`Worker secret ${name} 写入失败；GitHub 上已建 App ${app.slug}（id ${app.id}）但私钥没能存下，续跑会新建一个，请在 GitHub 设置里删掉这个孤儿 App`);
              throw error;
            }
            await deps.sleep(1000);
          }
        }
      };
      await put('GITHUB_APP_ID', String(app.id));
      await put('GITHUB_APP_PRIVATE_KEY', app.pem);
      mark('app');
      log('Worker secret 已写入');
    }

    // 4. 安装
    if (!done('install')) {
      log('步骤 4/5：安装 App（只选本仓库，点 Install）');
      server ??= await startLocalServer(state.port);
      const installState = randomBytes(16).toString('hex');
      const callback = server.expect('/installed', installState, deps.waitMs);
      await deps.openUrl(`https://github.com/apps/${state.appSlug}/installations/new?state=${installState}`);
      await callback;
      mark('install');
    }
  } finally { server?.close(); }

  // 5. 签发地址与冒烟
  if (!done('issuer')) {
    log('步骤 5/5：读签发地址并冒烟');
    const sub = await cf('GET', `/accounts/${account}/workers/subdomain`);
    if (!sub?.subdomain) throw new Error('账户还没有 workers.dev 子域名');
    const issuer = `https://${WORKER}.${sub.subdomain}.workers.dev`;
    const smoke = await deps.fetch(`${issuer}/v1/runner/jit`, { method: 'POST' });
    const codes = (await smoke.json().catch(() => ({}))).codes ?? [];
    if (smoke.status !== 400 || !codes.includes('INPUT_INVALID')) throw new Error(`冒烟失败：期望 400 INPUT_INVALID，实际 HTTP ${smoke.status} ${codes.join(',')}`);
    state.issuer = issuer;
    mark('issuer');
  }
  log(`签发地址：${state.issuer}`);
  return { issuer: state.issuer };
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const key = { '--state': 'statePath', '--repo': 'repo', '--account-id': 'accountId' }[argv[i]];
    if (!key || !argv[i + 1]) throw new Error(`用法：node bootstrap.mjs [--state <文件>] [--repo <owner/name>] [--account-id <id>]`);
    out[key] = argv[++i];
  }
  return out;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run(parseArgs(process.argv.slice(2))).catch((error) => { console.error(`失败：${error.message}\n修好后重跑同一条命令，会从失败那步续跑。`); process.exitCode = 1; });
}
