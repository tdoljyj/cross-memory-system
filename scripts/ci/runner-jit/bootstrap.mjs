// 一次性 runner 签发 Worker 的本机引导脚本（任务 cbe653ca PR-0；PLAN-cbe653ca-probeB-auto-20261213 第二节第 3 步；框架修订 36）。
// Owner 只在本机引导页点三下（GitHub Create、GitHub Install、Cloudflare Create Token）并在 Windows 原生输入框粘贴一次令牌，其余全自动：
//   token    打开预填的 Cloudflare 创建令牌页，原生输入框读令牌，GET /accounts 读账户 ID，写环境 whimwren-ci-jit 的 secret 与 var
//   deploy   gh workflow run 首次部署（first_deploy=true），轮询到成功
//   app      本机页 POST manifest 到 GitHub，回调拿 code，换出 App id 与私钥（只在内存），立即写 Worker secret
//   install  打开 App 安装页，等安装回调
//   issuer   读 workers 子域名得签发地址，冒烟（POST 空体应回 400 INPUT_INVALID，503 即失败），输出签发地址
// 每步幂等：状态文件只记“哪步已完成”与非机密标识；失败从失败那步续跑。私钥只在进程内存，不打印、不落盘、不进命令行参数。
// 令牌在内存之外只以一份 DPAPI 密文（状态目录里的 token.enc，绑当前用户）留存，供失败后续跑免二次粘贴；全流程成功即删除。
// 建 GitHub App 之前先拿同一个令牌探测 Worker secrets 接口是否可写：Cloudflare 不认就到此为止，GitHub 上不会多出孤儿 App。
// 只用 Node 内置模块。网络、子进程、浏览器、令牌输入都经 run(deps) 注入，测试不碰真网络。
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { spawnHiddenPowerShell, spawnOwnerWindow } from './owner-window.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CF = 'https://api.cloudflare.com/client/v4';
const WORKER = 'whimwren-ci-runner-jit';
const WORKFLOW = 'whimwren-ci-runner-jit-deploy.yml';
const ENVIRONMENT = 'whimwren-ci-jit';
const TOKEN_SECRET = 'WHIMWREN_CI_JIT_CLOUDFLARE_TOKEN';
const ACCOUNT_VAR = 'WHIMWREN_CI_JIT_CLOUDFLARE_ACCOUNT_ID';
const OWNER_WAIT_MS = 30 * 60 * 1000;
const DEPLOY_POLLS = 720; // 每 5 秒一次，一小时；工作流自己的超时是 41 分钟。
const TOKEN_FILE = 'token.enc'; // 状态目录里的令牌密文（当前用户 DPAPI），全流程成功后删掉。
const PROBE_SECRET = 'WHIMWREN_CI_JIT_PROBE'; // 建 App 前对 Worker secrets 接口的可写探测。
const PUT_BACKOFF_MS = [1000, 2000, 4000, 8000, 16000, 32000]; // 写 Worker secret 的指数退避，累计约一分钟。
const CONVERT_BACKOFF_MS = [1000, 2000, 4000, 8000]; // manifest 换 App 的重试（code 一小时有效，重试无妨）。

export function newAppName() {
  return `whimwren-ci-runner-jit-${randomBytes(4).toString('hex')}`; // GitHub App 名全局唯一；随机后缀避开上一次的孤儿 App。
}

export function buildManifest(port, repoUrl, appName = newAppName()) {
  const base = `http://127.0.0.1:${port}`;
  return {
    name: appName, url: repoUrl, redirect_url: `${base}/created`, setup_url: `${base}/installed`, public: false,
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
// 不带 -NonInteractive：Get-Credential 要弹原生窗口，非交互模式下它根本弹不出来。
export function readTokenViaCredential(spawnFn = spawnSync) {
  const script = "$c = Get-Credential -UserName 'Cloudflare API token' -Message 'Paste the Cloudflare API token in the password box';" +
    'if ($null -eq $c) { exit 2 }; [Console]::Out.Write($c.GetNetworkCredential().Password)';
  const r = spawnOwnerWindow(script, { spawnFn });
  const token = (r.stdout ?? '').trim();
  if (r.status !== 0 || !token) {
    throw new Error(`读取 Cloudflare 令牌的输入框没有返回令牌（Get-Credential 退出码 ${r.status ?? '未知'}，${String(r.stderr).trim().slice(0, 200)}）：` +
      '请在有桌面的会话里重跑本脚本，并在弹出的输入框里粘贴令牌');
  }
  return token;
}
function realReadToken() {
  return readTokenViaCredential();
}

// 令牌密文：PowerShell 的 ConvertTo-SecureString / ConvertFrom-SecureString（DPAPI，绑当前用户账户）。
// 脚本经 -EncodedCommand 传入，令牌本身只走标准输入，既不在命令行参数里也不在脚本里。
export function runPowerShell(script, input, spawnFn = spawnSync) {
  const args = ['-NoProfile', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')];
  const r = spawnHiddenPowerShell(args, input, { spawnFn });
  return { status: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}
const dpapiCheck = (what, r) => {
  if (r.status !== 0) throw new Error(`${what}失败（powershell 退出码 ${r.status}）：${String(r.stderr).trim().slice(0, 200)}`);
  return r.stdout.trim();
};
export function encryptTokenWith(spawnFn, token) {
  const script = '$t = [Console]::In.ReadLine(); $s = ConvertTo-SecureString -AsPlainText -Force -String $t;' +
    '[Console]::Out.Write((ConvertFrom-SecureString -SecureString $s))';
  return dpapiCheck('加密令牌', runPowerShell(script, token, spawnFn));
}
export function decryptTokenWith(spawnFn, cipher) {
  const script = '$c = [Console]::In.ReadLine(); $s = ConvertTo-SecureString -String $c;' +
    '[Console]::Out.Write((New-Object -TypeName System.Management.Automation.PSCredential -ArgumentList @("dummy", $s)).GetNetworkCredential().Password)';
  return dpapiCheck('解密令牌', runPowerShell(script, cipher, spawnFn));
}
const realEncryptToken = (token) => encryptTokenWith(spawnSync, token);
const realDecryptToken = (cipher) => decryptTokenWith(spawnSync, cipher);

export async function run(overrides = {}) {
  const repoFromProfiles = () => JSON.parse(readFileSync(path.join(HERE, '..', 'self-hosted', 'node-profiles.json'), 'utf8')).repository;
  const deps = {
    fetch: globalThis.fetch, exec: realExec, openUrl: realOpenUrl, readToken: realReadToken, sleep: (ms) => delay(ms),
    encryptToken: realEncryptToken, decryptToken: realDecryptToken,
    log: (line) => console.log(line), statePath: path.join(process.env.LOCALAPPDATA ?? process.env.TEMP ?? '.', 'whimwren-ci-jit-bootstrap', 'state.json'),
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
  const tokenFile = path.join(path.dirname(deps.statePath), TOKEN_FILE);
  // 令牌只在内存与这份 DPAPI 密文里：续跑（部署失败、超时之后重跑）不必再让 Owner 粘贴一次。
  const getToken = async () => {
    if (token) return token;
    try { token = (await deps.decryptToken(readFileSync(tokenFile, 'utf8')))?.trim() || null; } catch { token = null; }
    if (!token) {
      token = (await deps.readToken())?.trim();
      if (!token) throw new Error('没有读到令牌');
      mkdirSync(path.dirname(tokenFile), { recursive: true });
      writeFileSync(tokenFile, await deps.encryptToken(token), { mode: 0o600 });
    }
    return token;
  };
  const dropTokenFile = () => { try { rmSync(tokenFile, { force: true }); } catch { /* 已经没了 */ } };
  const cf = async (method, pathname, body) => {
    const res = await deps.fetch(`${CF}${pathname}`, {
      method, headers: { authorization: `Bearer ${await getToken()}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    const payload = await res.json().catch(() => ({}));
    if (!res.ok || payload.success === false) {
      const codes = (payload.errors ?? []).map((e) => e?.code).filter((c) => c !== undefined).join(',');
      const error = new Error(`Cloudflare ${method} ${pathname.replace(/\/accounts\/[^/]+/, '/accounts/<id>')} 失败：HTTP ${res.status}${codes ? ` code ${codes}` : ''}`);
      error.statusCode = res.status;
      throw error;
    }
    return payload.result;
  };
  // 写 Worker secret：指数退避约一分钟；4xx（令牌不认）不重试，网络错误与 5xx 重试。
  const putSecret = async (name, text) => {
    for (let i = 0; ; i += 1) {
      try { return await cf('PUT', `/accounts/${account}/workers/scripts/${WORKER}/secrets`, { name, text, type: 'secret_text' }); } catch (error) {
        if (i >= PUT_BACKOFF_MS.length || (error.statusCode !== undefined && error.statusCode < 500)) throw error;
        await deps.sleep(PUT_BACKOFF_MS[i]);
      }
    }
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

  // 3. GitHub App：先探测 Cloudflare 可写，再创建、换私钥、立即写 Worker secret（私钥只在这一段的内存里）
  let server = null;
  try {
    if (done('app')) {
      // 什么都不做：状态里记着 appId/appSlug，说明 App 已建好且私钥已写进 Worker。
    } else if (state.appId && state.appSlug) {
      // 续跑复用：App 与私钥的记录在状态里，绝不再新建一个（新建会撞名、留孤儿）。
      log(`步骤 3/5：复用已有的 GitHub App ${state.appSlug}（id ${state.appId}）`);
      mark('app');
    } else {
      log('步骤 3/5：GitHub App（在打开的页面点 Create GitHub App）');
      // 先拿同一个令牌探一次 Worker secrets 接口：Cloudflare 不认这个令牌就到此为止，GitHub 上不会多出孤儿 App。
      try { await putSecret(PROBE_SECRET, 'probe'); } catch (error) {
        throw new Error(`Cloudflare Worker secrets 接口不可写，没有创建 GitHub App：${error.message}`);
      }
      const appName = newAppName();
      state.appName = appName; save();
      server = await startLocalServer(state.port);
      state.port = server.port; save();
      const manifest = buildManifest(server.port, `https://github.com/${deps.repo}`, appName);
      const appState = randomBytes(16).toString('hex');
      server.setPage(`<!doctype html><meta charset="utf-8"><title>whimwren-ci-runner-jit</title>` +
        `<form id="f" method="post" action="https://github.com/settings/apps/new?state=${appState}">` +
        `<input type="hidden" name="manifest" value="${escapeHtml(JSON.stringify(manifest))}"><button>前往 GitHub 创建 App</button></form>` +
        `<script>document.getElementById('f').submit()</script>`);
      const callback = server.expect('/created', appState, deps.waitMs);
      callback.catch(() => { /* openUrl 抛错时不让这个回调变成未处理拒绝 */ });
      await deps.openUrl(`http://127.0.0.1:${server.port}/`);
      const code = (await callback).get('code');
      if (!code) throw new Error('GitHub 回调里没有 code');
      // code 一小时有效：5xx 与网络错误都重试。
      let app = null;
      for (let i = 0; ; i += 1) {
        let res;
        try {
          res = await deps.fetch(`https://api.github.com/app-manifests/${encodeURIComponent(code)}/conversions`, {
            method: 'POST', headers: { accept: 'application/vnd.github+json', 'user-agent': 'whimwren-ci-jit-bootstrap', 'x-github-api-version': '2022-11-28' },
          });
        } catch (error) {
          if (i >= CONVERT_BACKOFF_MS.length) throw new Error(`manifest 换 App 失败（网络错误，已重试 ${i} 次）：${error.message}`);
          await deps.sleep(CONVERT_BACKOFF_MS[i]);
          continue;
        }
        if (res.status >= 500) {
          if (i >= CONVERT_BACKOFF_MS.length) throw new Error(`manifest 换 App 失败：HTTP ${res.status}（已重试 ${i} 次）`);
          await deps.sleep(CONVERT_BACKOFF_MS[i]);
          continue;
        }
        if (!res.ok) throw new Error(`manifest 换 App 失败：HTTP ${res.status}`);
        app = await res.json();
        break;
      }
      if (!app.id || !app.pem || !app.slug) throw new Error('manifest 换回的内容缺 id、slug 或 pem');
      await putSecret('GITHUB_APP_ID', String(app.id));
      await putSecret('GITHUB_APP_PRIVATE_KEY', app.pem);
      await cf('DELETE', `/accounts/${account}/workers/scripts/${WORKER}/secrets/${PROBE_SECRET}`).catch(() => { /* 探测用的 secret 留着也无害 */ });
      state.appId = app.id; state.appSlug = app.slug;
      mark('app'); // appId/appSlug 与“这一步完成”一次落盘：状态里有 appId 就意味着私钥已写进 Worker。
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
  dropTokenFile(); // 全流程成功，令牌密文不再需要（失败时留着，续跑不必再粘贴）。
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

if (import.meta.main) {
  run(parseArgs(process.argv.slice(2))).catch((error) => { console.error(`失败：${error.message}\n修好后重跑同一条命令，会从失败那步续跑。`); process.exitCode = 1; });
}
