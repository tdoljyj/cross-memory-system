// GitHub 只读。口径与证据边界见 retrigger-counter.md。
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = 'tdoljyj/cross-memory-system';
const MAIN = 'main';
// Whimwren rename B7-1c-c：合并列车的暂存分支改名，改名前后的两个分支名都认，两套分支的规则与活动合并计数。
// B8 删旧名时去掉 'clued-train/staging'，只留 'whimwren-train/staging'。
const STAGINGS = ['clued-train/staging', 'whimwren-train/staging'];
const STAGING_SET = new Set(STAGINGS);
const LANDED_CHECK = 'kooyumi-train-landed';
// Whimwren rename B4: the ruleset pins the train under the old or the new name while both exist.
const LANDED_CHECKS = [LANDED_CHECK, 'whimwren-train-landed'];
const STAGING_GUARDS = ['creation', 'update', 'deletion'];
// 列车 App 私钥在这两个环境里，持有身份的作业都会留下部署记录。
// Whimwren rename B4-2：双读新旧环境。旧环境 clued-admission 里的部署记录是历史持有时间段（B4-2 之前），
// B4-2 起持有身份的作业（whimwren-train-hosted / clued-work-admission / whimwren-ci-usage-report）改在新环境
// whimwren-admission 留下记录，所以两边的持有时段都要读、合并后再判落地推送是否被覆盖；私钥环境的部署
// 分支策略也两边各核一遍。B8 删旧环境时去掉旧名，只留 whimwren-admission。
const ENVIRONMENTS = ['clued-admission', 'whimwren-admission'];
const DEPLOYMENT_END = new Set(['success', 'failure', 'error', 'inactive']);
const DEPLOYMENTS_QUERY = 'query($owner:String!,$name:String!,$env:String!,$after:String){repository(owner:$owner,name:$name){' +
  'deployments(environments:[$env],orderBy:{field:CREATED_AT,direction:DESC},first:100,after:$after){pageInfo{hasNextPage endCursor}' +
  'nodes{databaseId createdAt environment ref{name} statuses(first:100){totalCount nodes{state createdAt logUrl}}}}}}';
const ZERO = '0'.repeat(40);
const CHAIN_LIMIT = 16;
const NODE_CONTEXT = /^resident-queue\/([^/]+) \(info only\)$/;
const STALL = /^停摆（([A-Z][A-Z0-9_]{1,79})）：/u;
const HALT_TEXT = '执行器已停机，等 Owner 复位';
const REPO_NAME = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
// 撞限判据（任务 6f90b7e2）：403/429 且剩余为 0、带 retry-after 或 GitHub 的限流 message；本机 gh 入口退出码 75。
const RATE_MESSAGE = /^(?:API rate limit exceeded|You have exceeded a secondary rate limit)/;
const fail = (message, reason) => { throw Object.assign(new Error(message), { reason, readFailure: true }); };
const positive = n => Number.isSafeInteger(n) && n > 0;
const nonempty = s => typeof s === 'string' && s.length > 0;
const sha = s => typeof s === 'string' && /^[a-f0-9]{40}$/.test(s);
const commitSha = s => sha(s) && s !== ZERO;
const bot = actor => actor?.type === 'Bot' && nonempty(actor.login);
const user = actor => actor?.type === 'User' && nonempty(actor.login);
const actionReason = actor => bot(actor) ? 'workflow-bot-action' : user(actor) ? 'user-action' : 'action-actor-unverified';
const stamp = value => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value) || !Number.isFinite(Date.parse(value))) fail('时间须为带时区的 ISO 8601：' + value);
  return Date.parse(value);
};
const beijing = n => new Date(n + 8 * 3600_000).toISOString().replace(/(?:\.000)?Z$/, '+08:00');
const clockTime = n => beijing(n).slice(11, 19);
const pageRoute = route => route + (route.includes('?') ? '&' : '?') + 'per_page=100';
const activityRoute = ref => '/activity?' + new URLSearchParams({ ref: 'refs/heads/' + ref });

// 只用 GitHub Link 中的分页参数。始终从原仓库、原端点读取，保留原来的筛选条件。
function nextRoute(route, repo, headers) {
  const header = headers.find(line => /^link:/i.test(line));
  if (!header) return null;
  const links = header.slice(5).split(/,\s*(?=<)/).map(link => link.trim().match(/^<([^>]+)>\s*;\s*rel="([^"]+)"$/));
  if (links.some(link => !link)) fail('API Link 响应无效：' + route);
  const next = links.filter(link => link[2] === 'next');
  if (!next.length) return null;
  if (next.length !== 1) fail('API Link 有多个下一页：' + route);
  const url = new URL(next[0][1]);
  const source = new URL(route, 'https://api.github.com');
  const targetPath = url.pathname.replace(/^\/repositories\/\d+(?=\/)/, '/repos/' + repo);
  // GitHub 给 /commits/<ref>/statuses 的 Link 用同一端点的旧别名 /statuses/<ref>（12-11 实测）；只认同一 ref。
  const statusesRef = /^\/commits\/([^/]+)\/statuses$/.exec(source.pathname)?.[1];
  const samePath = targetPath === '/repos/' + repo + source.pathname ||
    (statusesRef !== undefined && targetPath === '/repos/' + repo + '/statuses/' + statusesRef);
  if (url.origin !== source.origin || url.username || url.password || url.hash || !samePath) {
    fail('API Link 指向其他端点：' + route);
  }
  const cursor = source.pathname === '/activity' ? 'after' : 'page';
  const params = url.searchParams;
  const value = params.get(cursor);
  if (!value || params.getAll(cursor).length !== 1 || (cursor === 'page' && !/^[1-9]\d*$/.test(value))) fail('API 下一页缺少游标：' + route);
  params.delete(cursor);
  source.searchParams.delete(cursor);
  params.sort();
  source.searchParams.sort();
  if (params.toString() !== source.searchParams.toString()) fail('API 下一页改变了筛选条件：' + route);
  source.searchParams.set(cursor, value);
  return source.pathname + source.search;
}

// gh 每次都带 --include，按响应头判撞限。撞限抛 global、rateLimited，由 collect 的 read 等到重置再读同一路由（任务 0f4789cf）。
// 等多久按 GitHub 文档：有 retry-after 按它；剩余为 0 时到 x-ratelimit-reset；都没有属二级限流，交给调用方退避。
function rateLimited(label, info) {
  return Object.assign(new Error('GitHub API 撞限：' + label), { readFailure: true, global: true, rateLimited: true, ...info });
}
function limitInfo(headers) {
  const after = Number(headers.get('retry-after')), reset = Number(headers.get('x-ratelimit-reset'));
  return {
    ...(headers.has('retry-after') && Number.isFinite(after) && after >= 0 ? { retryAfter: after } : {}),
    ...(headers.get('x-ratelimit-remaining') === '0' && Number.isFinite(reset) ? { reset: reset * 1000 } : {}),
  };
}

export function ghReader({ repo = REPO, spawn = spawnSync } = {}) {
  if (!REPO_NAME.test(repo)) fail('仓库名无效');
  // 各额度桶最近一次响应头里的余量与重置时刻，只供进度行显示。
  const latest = {};
  function exec(args, label, bucket = 'core') {
    const r = spawn('gh', args, { encoding: 'utf8', shell: false, timeout: 60_000, maxBuffer: 32 * 1024 * 1024, windowsHide: true });
    // 不回显 gh stderr，避免把本机认证诊断带进报告。
    if (r.error) fail('gh ' + label + ' 未完成');
    const gate = /GH_RATE_LIMITED\b[^\n]*?:\s*([a-z_]+)/.exec(r.stderr ?? '');
    if (r.status === 75 || /GH_RATE_LIMITED/.test(r.stderr ?? '')) throw rateLimited(label, { gate: true, resource: gate?.[1] ?? bucket });
    const payload = r.stdout ?? '';
    const boundary = /\r?\n\r?\n/.exec(payload);
    const status = Number(/^HTTP\/[\d.]+ (\d{3})\b/.exec(payload)?.[1]);
    if (!boundary || !status) fail('gh ' + label + ' 缺少 HTTP 响应头');
    const lines = payload.slice(0, boundary.index).split(/\r?\n/);
    const headers = new Map(lines.slice(1).map(line => /^([^:]+):\s*(.*)$/.exec(line)).filter(Boolean)
      .map(([, name, value]) => [name.trim().toLowerCase(), value.trim()]));
    const resource = headers.get('x-ratelimit-resource') || bucket;
    const remaining = Number(headers.get('x-ratelimit-remaining')), reset = Number(headers.get('x-ratelimit-reset'));
    if (headers.has('x-ratelimit-remaining') && Number.isFinite(remaining)) {
      latest[resource] = { remaining, reset: headers.has('x-ratelimit-reset') && Number.isFinite(reset) ? reset * 1000 : null };
    }
    let body;
    try { body = JSON.parse(payload.slice(boundary.index + boundary[0].length)); } catch { body = undefined; }
    if ((status === 403 || status === 429) && (headers.get('x-ratelimit-remaining') === '0' || headers.has('retry-after') ||
        RATE_MESSAGE.test(body?.message ?? ''))) throw rateLimited(label, { resource, ...limitInfo(headers) });
    if (body === undefined) fail('gh ' + label + ' 返回非 JSON');
    return { r, status, lines, headers, body };
  }
  function read(route, mode) {
    if (!/^\/[A-Za-z0-9_./?&=%:+-]*$/.test(route) || route.split(/[/?]/).some(p => p === '.' || p === '..')) fail('拒绝 API 路径');
    const args = ['api', '--method', 'GET', '-H', 'Accept: application/vnd.github+json',
      '-H', 'X-GitHub-Api-Version: 2022-11-28', '--include', 'repos/' + repo + (route === '/' ? '' : route)];
    const { r, status, lines, body } = exec(args, 'GET ' + route);
    // 只接受经典保护端点明确表示分支未受保护的 404。
    if (mode === 'protection' && r.status === 1 && status === 404 && body?.message === 'Branch not protected') return status;
    if (r.status !== 0 || status !== 200) fail('gh GET ' + route + ' 失败（' + (status ? 'HTTP ' + status : '退出码 ' + r.status) + '）');
    if (mode === 'protection') return status;
    return { body, next: mode === 'page' ? nextRoute(route, repo, lines) : null };
  }
  // GraphQL 走单独额度桶；errors 里的 RATE_LIMITED 同样判撞限，其余 errors 判读取失败。
  function graphql(query, variables = {}) {
    const args = ['api', 'graphql', '--include', '-f', 'query=' + query];
    for (const [name, value] of Object.entries(variables)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || typeof value !== 'string') fail('GraphQL 变量无效：' + name);
      args.push('-f', name + '=' + value);
    }
    const { r, status, headers, body } = exec(args, 'GraphQL', 'graphql');
    const errors = Array.isArray(body?.errors) ? body.errors : [];
    if (errors.some(e => e?.type === 'RATE_LIMITED')) throw rateLimited('GraphQL', { resource: 'graphql', ...limitInfo(headers) });
    if (r.status !== 0 || status !== 200 || errors.length || !body?.data) fail('gh GraphQL 失败（' + (errors.length ? errors.length + ' 个错误' : 'HTTP ' + status) + '）');
    return body.data;
  }
  // 本机 gh 入口拒绝（退出码 75）时不带重置时刻：读一次 rate_limit（GitHub 不计额度，入口直接放行）取该桶的重置时刻。
  function limitReset(resource) {
    const { r, status, body } = exec(['api', '--method', 'GET', '-H', 'Accept: application/vnd.github+json',
      '-H', 'X-GitHub-Api-Version: 2022-11-28', '--include', 'rate_limit'], 'GET rate_limit');
    const reset = Number(body?.resources?.[resource]?.reset);
    if (r.status !== 0 || status !== 200 || !positive(reset)) fail('读不到额度重置时刻：' + resource);
    return reset * 1000;
  }
  return {
    get: async route => read(route).body,
    getPage: async route => read(route, 'page'),
    getStatus: async route => read(route, 'protection'),
    graphql: async (query, variables) => graphql(query, variables),
    rate: () => structuredClone(latest),
    limitReset: async resource => limitReset(resource),
  };
}

// 只缓存内容不再变化的读取：按 SHA 的提交与比较（含各页）、已完成的作业与尝试。写临时文件再改名；读写出错只当未命中。
const DURABLE = [
  ['get', /^\/commits\/([0-9a-f]{40})$/, (v, m) => v?.sha === m[1]],
  ['get', /^\/compare\/[0-9a-f]{40}\.\.\.[0-9a-f]{40}$/, v => nonempty(v?.status)],
  ['getPage', /^\/compare\/[0-9a-f]{40}\.\.\.[0-9a-f]{40}\?per_page=100(?:&page=[1-9]\d*)?$/, v => nonempty(v?.body?.status)],
  ['get', /^\/actions\/jobs\/([1-9]\d*)$/, (v, m) => v?.id === Number(m[1]) && v.status === 'completed'],
  ['get', /^\/actions\/runs\/([1-9]\d*)\/attempts\/([1-9]\d*)$/,
    (v, m) => v?.id === Number(m[1]) && v.run_attempt === Number(m[2]) && v.status === 'completed'],
];
function durableRule(method, route) {
  for (const [kind, pattern, valid] of DURABLE) {
    const m = kind === method && pattern.exec(route);
    if (m) return value => valid(value, m);
  }
  return null;
}
export function defaultCacheDir(repo = REPO) {
  if (!REPO_NAME.test(repo)) fail('仓库名无效');
  return join(process.env.LOCALAPPDATA || join(homedir(), '.cache'), 'retrigger-counter', ...repo.split('/'));
}
function diskCache(dir) {
  const path = key => join(dir, createHash('sha256').update(key).digest('hex') + '.json');
  return {
    load(key) {
      try {
        const saved = JSON.parse(readFileSync(path(key), 'utf8'));
        return saved?.key === key ? { value: saved.value } : null;
      } catch { return null; }
    },
    save(key, value) {
      const target = path(key), temp = target + '.' + randomUUID() + '.tmp';
      try {
        mkdirSync(dir, { recursive: true });
        writeFileSync(temp, JSON.stringify({ key, value }));
        renameSync(temp, target);
      } catch {
        try { rmSync(temp, { force: true }); } catch { /* 落盘只是断点，失败不影响本轮 */ }
      }
    },
  };
}

function activityOrder(a, b) {
  return a.at - b.at || a.id - b.id;
}

function timelineIdentity(event) {
  if (positive(event?.id)) return event.event + ':' + event.id;
  if (nonempty(event?.node_id)) return event.node_id;
  if (event?.event === 'cross-referenced' && positive(event.source?.issue?.id) && nonempty(event.created_at)) {
    return event.event + ':' + event.source.issue.id + ':' + event.created_at;
  }
}

function requiredChecks(rules) {
  const required = new Map();
  if (!rules.every(rule => nonempty(rule?.type))) fail('main 规则集响应无效');
  for (const rule of rules.filter(rule => rule.type === 'required_status_checks')) {
    const entries = rule.parameters?.required_status_checks;
    if (!Array.isArray(entries) || !entries.length) fail('main 规则集缺少必需检查');
    for (const entry of entries) {
      const app = entry?.integration_id ?? null;
      if (!nonempty(entry?.context) || (app !== null && !positive(app))) fail('main 规则集的必需检查响应无效');
      if (!required.has(entry.context)) required.set(entry.context, new Set());
      required.get(entry.context).add(app);
    }
  }
  if (!required.size) fail('main 规则集没有可核实的必需检查');
  return required;
}

function haltSegments(statuses, end) {
  const nodes = new Map();
  for (const s of statuses) {
    if (!nodes.has(s.node)) nodes.set(s.node, []);
    nodes.get(s.node).push(s);
  }
  const segments = [];
  for (const [node, list] of nodes) {
    let open;
    const close = (at, ended) => {
      // 同秒恢复也关闭一段。用状态 ID 区分同秒开始的多段。
      if (open) segments.push({ ...open, node, end: Math.max(at, open.at + 1), ended });
      open = null;
    };
    for (const s of list.sort(activityOrder)) {
      const stall = STALL.exec(s.text);
      const code = stall && s.text.slice(stall[0].length).startsWith(HALT_TEXT) ? stall[1] : null;
      if (code) {
        if (open && open.code !== code) close(s.at, true);
        open ??= { ...s, code };
      } else if (stall) close(s.at, true);
    }
    close(end, false);
  }
  return segments.sort(activityOrder);
}

// 整轮报错也带 coverage（请求数、按段计数），据此定位停在哪一段（任务 6f90b7e2）。
const coverageOf = state => ({ requests: state.requests, routes: state.routes.size, stages: { ...state.stages }, cache_hits: state.cacheHits });
const version = () => createHash('sha256').update(readFileSync(fileURLToPath(import.meta.url))).digest('hex').slice(0, 12);
const realSleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const HEARTBEAT_MS = 60_000;
// progress(line)：进度行（main 接到 stderr）。每行带北京时间、段名、已发请求数、缓存命中数和最近一次响应头里的余量（任务 0f4789cf）。
export async function collect(options = {}) {
  const state = { requests: 0, routes: new Set(), stages: {}, stage: 'rules', cacheHits: 0, limitHits: 0, emit: () => {} };
  const now = options.now ?? Date.now, startedAt = now();
  const elapsed = () => Math.round((now() - startedAt) / 1000) + ' 秒';
  try {
    const result = await collectInner(options, state);
    state.emit('结束 ok，用时 ' + elapsed());
    return result;
  } catch (error) {
    state.emit('结束 error，用时 ' + elapsed() + '：' + (error?.message ?? String(error)));
    if (error instanceof Error) error.coverage = coverageOf(state);
    throw error;
  }
}

async function collectInner({ repo = REPO, since, until, exclude = [], api = ghReader({ repo }), retryDelayMs = 2000, cacheDir,
  progress, now = Date.now, sleep = realSleep } = {}, state) {
  const quota = () => {
    const rate = api.rate?.() ?? {};
    const parts = ['core', 'graphql'].filter(name => Number.isFinite(rate[name]?.remaining)).map(name => name + ' ' + rate[name].remaining +
      (Number.isFinite(rate[name].reset) ? '（重置 ' + clockTime(rate[name].reset) + '）' : ''));
    return parts.length ? '余量 ' + parts.join(' ') : '余量未知';
  };
  if (progress) {
    state.emit = message => {
      const at = now();
      state.lastLine = at;
      progress(beijing(at).slice(0, 19).replace('T', ' ') + ' [' + state.stage + '] 请求 ' + state.requests + ' 缓存 ' + state.cacheHits +
        ' ' + quota() + '：' + message);
    };
  }
  const shown = value => { try { return beijing(stamp(value)); } catch { return String(value); } };
  if (progress) state.emit('开始 版本 ' + version() + ' 时段 ' + shown(since) + ' 至 ' + shown(until));
  const start = stamp(since), end = stamp(until);
  if (start >= end || end > now()) fail('窗口须已结束且 since 早于 until');
  if (!Array.isArray(exclude) || !exclude.every(positive)) fail('排除项须为 PR 编号');
  const exclusions = new Set(exclude);
  const inWindow = at => start <= at && at < end;
  const web = 'https://github.com/' + repo;
  const rest = 'https://api.github.com/repos/' + repo;
  const commitLink = id => web + '/commit/' + id;

  const cache = new Map(), disk = cacheDir ? diskCache(cacheDir) : null;
  const enter = stage => {
    state.stage = stage;
    state.emit('进入 ' + stage);
  };
  // 撞限：有 retry-after 按它等；有重置时刻等到重置后 1 秒；入口拒绝时读一次 rate_limit 取重置时刻；
  // 都没有（二级限流）先等 60 秒，连续再撞按次翻倍（GitHub 文档的做法）。等待不占网络重试名额，主限额每小时重置。
  async function pause(error) {
    state.limitHits++;
    const at = now();
    let until = NaN;
    if (Number.isFinite(error.retryAfter)) until = at + error.retryAfter * 1000;
    else if (Number.isFinite(error.reset)) until = error.reset + 1000;
    else if (error.gate && api.limitReset) {
      try { until = await api.limitReset(error.resource ?? 'core') + 1000; } catch { /* 查不到按二级限流退避 */ }
    }
    if (!(until > at)) until = at + 60_000 * 2 ** (state.limitHits - 1);
    state.emit('撞限（' + (error.resource ?? '未知') + '），等到 ' + clockTime(until) + '（北京）');
    await sleep(until - at);
  }
  async function read(route, method = 'get', call = () => api[method](route)) {
    const durable = disk ? durableRule(method, route) : null, key = repo + ' ' + method + ' ' + route;
    if (durable) {
      const hit = disk.load(key);
      if (hit && durable(hit.value)) {
        state.cacheHits++;
        return hit.value;
      }
    }
    let last;
    for (let retry = 0; retry <= 3;) {
      if (now() - state.lastLine >= HEARTBEAT_MS) state.emit('心跳 ' + route);
      state.requests++;
      state.stages[state.stage] = (state.stages[state.stage] ?? 0) + 1;
      state.routes.add(route);
      try {
        const value = await call();
        state.limitHits = 0;
        if (durable?.(value)) disk.save(key, value);
        return value;
      } catch (error) {
        // 撞限：等到重置再读同一路由，不占重试名额。
        if (error?.rateLimited) {
          await pause(error);
          continue;
        }
        last = error;
        retry++;
        if (retry <= 3 && retryDelayMs > 0) await sleep(retryDelayMs * retry);
      }
    }
    // 重试后仍失败：打读取失败标记，交给单样本段降级；TypeError 等代码缺陷不打标记，照样整轮报错。
    throw Object.assign(last, { readFailure: true });
  }
  async function get(route) {
    if (!cache.has(route)) cache.set(route, await read(route));
    return cache.get(route);
  }
  const listDrift = route => 'API 列表不完整、缺少条目身份或读取期间变化：' + route;
  // newestFirst：只追加、按该键严格递减的页码分页列表。读取期间头部追加会把已读页末尾原样挤到下一页开头，
  // 这段重复丢掉照常读；内容、位置或顺序不符，或拼接后键不严格递减，仍判读取期间变化（任务 0f4789cf）。
  const appendShift = (rows, raw, identities, ids) => {
    let shift = 0;
    while (shift < raw.length && ids.has(identities[shift])) shift++;
    return shift && JSON.stringify(raw.slice(0, shift)) !== JSON.stringify(rows.slice(-shift)) ? -1 : shift;
  };
  const descending = keys => keys.every((value, i) => i === 0 || value < keys[i - 1]);
  async function list(route, { key, id = row => row?.id, limit, countKey = 'total_count', stop, inspect, newestFirst } = {}) {
    for (let round = 0; round < 3; round++) {
      let path = pageRoute(route), expected;
      const rows = [], visited = new Set(), ids = new Set();
      let stable = true;
      while (path !== null) {
        if (visited.has(path)) fail('API 分页循环：' + route);
        visited.add(path);
        const { body, next } = await read(path, 'getPage');
        if (next !== null && !nonempty(next)) fail('API 缺少分页证据：' + route);
        const raw = key ? body?.[key] : body;
        const count = limit ? body?.[countKey] : undefined;
        const identities = Array.isArray(raw) ? raw.map(id) : [];
        const shift = newestFirst && Array.isArray(raw) ? appendShift(rows, raw, identities, ids) : 0;
        const page = Array.isArray(raw) ? raw.slice(Math.max(shift, 0)) : raw;
        if (limit && count >= limit) {
          throw Object.assign(new Error('列表达到 ' + limit + ' 条上限，结果可能被截断：' + route), { readFailure: true });
        }
        if (!Array.isArray(raw) || raw.length > 100 || (next && !raw.length) ||
            identities.some(value => !positive(value) && !nonempty(value)) ||
            new Set(identities).size !== identities.length || shift < 0 || identities.slice(shift).some(value => ids.has(value)) ||
            (newestFirst && !descending([...rows.slice(-1), ...page].map(newestFirst))) ||
            (limit && (!Number.isSafeInteger(count) || count < 0 || (expected !== undefined && count !== expected)))) {
          stable = false;
          break;
        }
        expected ??= count;
        inspect?.(body);
        identities.forEach(value => ids.add(value));
        rows.push(...page);
        path = stop?.(raw) ? null : next;
      }
      if (stable && (expected === undefined || expected === rows.length)) return rows;
    }
    fail(listDrift(route));
  }

  // 私钥环境只许 main 部署，否则别的分支上的工作流也能持有列车身份。新旧两个环境各核一遍。
  async function environmentProblems() {
    const problems = [];
    for (const environment of ENVIRONMENTS) {
      const env = await get('/environments/' + environment);
      if (env?.name !== environment) fail('读不到列车 App 私钥所在环境：' + environment);
      const policy = env.deployment_branch_policy;
      const custom = policy?.custom_branch_policies === true && policy.protected_branches === false;
      const names = custom ? (await list('/environments/' + environment + '/deployment-branch-policies', {
        key: 'branch_policies', limit: 1000 })).map(p => (p?.type ?? 'branch') + ':' + p?.name) : [];
      if (names.length === 1 && names[0] === 'branch:' + MAIN) continue;
      problems.push('环境 ' + environment + ' 的部署分支策略须恰为 main（现为 ' + (custom ? names.join('、') || '空' : JSON.stringify(policy ?? null)) + '）');
    }
    return problems;
  }

  enter('rules');
  const ruleId = rule => JSON.stringify(rule);
  const mainRules = await list('/rules/branches/' + MAIN, { id: ruleId });
  const required = requiredChecks(mainRules);
  const landedPins = LANDED_CHECKS.map(name => required.get(name)).filter(Boolean);
  const landedApps = landedPins.length ? new Set(landedPins.flatMap(apps => [...apps])) : undefined;
  const trainApp = landedApps ? [...landedApps][0] : null;
  if (landedApps && (landedApps.size !== 1 || !positive(trainApp))) {
    fail('main 规则集未给必需检查钉住唯一列车 App：' + LANDED_CHECKS.join(' / '), 'train-app-unverified');
  }
  if (await read('/branches/' + MAIN + '/protection', 'getStatus') !== 404) fail('main 存在经典分支保护，无法只用规则集核实必需检查');
  // 新旧两个暂存分支名各读一遍规则，按规则内容去重后合起来核（改名期间两边都可能出现）。
  const stagingRules = [];
  for (const staging of STAGINGS) {
    for (const rule of await list('/rules/branches/' + encodeURIComponent(staging), { id: ruleId })) {
      if (!stagingRules.some(seen => ruleId(seen) === ruleId(rule))) stagingRules.push(rule);
    }
  }
  // 旁路逐条核，不符项收集后一次报全。证明落在推送记录发起者上，暂存规则集多一个 App 旁路只让结果更严。
  const landedRulesets = new Set(mainRules.filter(rule => rule.type === 'required_status_checks' &&
    rule.parameters.required_status_checks.some(check => LANDED_CHECKS.includes(check.context))).map(rule => rule.ruleset_id));
  const stagingGuards = new Set(stagingRules.filter(rule => STAGING_GUARDS.includes(rule.type)).map(rule => rule.ruleset_id));
  const problems = [], checkedRulesets = new Set(), stagingExtraBypass = new Set();
  for (const rule of [...mainRules, ...stagingRules]) {
    const id = rule?.ruleset_id;
    if (!positive(id) || !nonempty(rule.type)) fail('生效的分支规则缺少规则集身份');
    if (checkedRulesets.has(id)) continue;
    checkedRulesets.add(id);
    const detail = await get('/rulesets/' + id);
    if (detail?.id !== id || detail.target !== 'branch' || detail.enforcement !== 'active' || !Array.isArray(detail.bypass_actors)) {
      fail('无法读取生效规则集的旁路名单：#' + id);
    }
    if (!trainApp) continue;
    const bypass = detail.bypass_actors;
    for (const actor of bypass.filter(actor => actor?.actor_type !== 'Integration')) {
      problems.push('规则集 #' + id + ' 有非 App 旁路：' + (actor?.actor_type ?? '未知类型') + (actor?.actor_id == null ? '' : ' ' + actor.actor_id));
    }
    const apps = bypass.filter(actor => actor?.actor_type === 'Integration');
    const train = apps.filter(actor => actor.actor_id === trainApp);
    const trainAlways = train.length === 1 && train[0].bypass_mode === 'always';
    if (landedRulesets.has(id)) {
      if (apps.length !== 1 || !trainAlways) problems.push('main 列车落地规则集 #' + id + ' 的旁路须恰为列车 App（always）');
    } else if (stagingGuards.has(id)) {
      if (!trainAlways) problems.push('暂存分支规则集缺少列车 App 的 always 旁路：#' + id);
      for (const actor of apps.filter(actor => actor.actor_id !== trainApp)) {
        if (positive(actor.actor_id)) stagingExtraBypass.add(actor.actor_id);
        else problems.push('暂存分支规则集 #' + id + ' 的 App 旁路缺少编号');
      }
    } else if (apps.length && (apps.length !== 1 || !trainAlways)) problems.push('规则集存在非列车 App 的旁路或旁路模式不符：#' + id);
  }
  if (trainApp) {
    for (const type of STAGING_GUARDS) if (!stagingRules.some(rule => rule.type === type)) problems.push('暂存分支缺少规则：' + type);
    problems.push(...await environmentProblems());
  }
  if (problems.length) fail(problems.join('；'));
  enter('main-activity');
  const metadata = await get('/');
  const owner = metadata?.owner?.login;
  if (!nonempty(owner)) fail('仓库没有 Owner 登录');
  const mainRef = await get('/git/ref/heads/' + MAIN);
  if (!commitSha(mainRef?.object?.sha)) fail('读不到 main 的分支端点');

  async function activities(ref, boundary) {
    const route = activityRoute(ref);
    const rows = await list(route, { stop: boundary === undefined ? undefined : page => page.some(row => stamp(row.timestamp) < boundary) });
    const records = rows.map(row => {
      if (!positive(row.id) || row.ref !== 'refs/heads/' + ref || !sha(row.before) || !sha(row.after)) fail('活动记录缺少身份、分支或前后 SHA：' + route);
      const { activity_type: type, before, after } = row;
      const valid = (type === 'branch_creation' && before === ZERO && commitSha(after)) ||
        (type === 'branch_deletion' && commitSha(before) && after === ZERO) ||
        (['push', 'force_push', 'pr_merge', 'merge_queue_merge'].includes(type) && commitSha(before) && commitSha(after));
      if (!valid) fail('活动记录类型或端点无法核实：' + route + ' #' + row.id);
      return { ...row, at: stamp(row.timestamp) };
    });
    for (let i = 1; i < records.length; i++) {
      const newer = records[i - 1], older = records[i];
      if (activityOrder(newer, older) <= 0 || newer.before !== older.after) fail('活动记录不相接：' + route + ' #' + older.id + ' → #' + newer.id);
    }
    return records.reverse();
  }

  const main = await activities(MAIN, start);
  if (main.at(-1)?.after !== mainRef.object.sha) fail('main 活动缺少最新分支端点');
  const first = main[0];
  if (first.at >= start && first.activity_type !== 'branch_creation') fail('main 活动缺少窗口起点前的记录');

  async function commit(id) {
    const c = await get('/commits/' + id);
    if (c?.sha !== id || !Array.isArray(c.parents) || !c.parents.every(parent => commitSha(parent?.sha)) || !commitSha(c.commit?.tree?.sha)) {
      fail('提交响应缺少身份、父提交或树：' + id);
    }
    return c;
  }
  async function ancestry(base, head) {
    if (base === head) return 'identical';
    const c = await get('/compare/' + base + '...' + head);
    if (!['ahead', 'behind', 'identical', 'diverged'].includes(c?.status)) fail('无法证明提交祖先关系：' + base + '...' + head);
    return c.status;
  }
  async function firstParents(after, atBase, requireMerge = false) {
    const chain = [];
    for (let id = after; !(await atBase(id));) {
      if (chain.length === CHAIN_LIMIT) fail('第一父链未在 ' + CHAIN_LIMIT + ' 步内到达基点：' + after);
      const c = await commit(id);
      if (!c.parents.length || (requireMerge && c.parents.length !== 2)) fail('第一父链缺少批次父提交或无法到达基点：' + id);
      chain.push(c);
      id = c.parents[0].sha;
    }
    return chain.reverse();
  }

  async function identify(commitId, matches) {
    const candidates = (await list('/commits/' + commitId + '/pulls', { id: row => row?.number }))
      .filter(pr => pr.merged_at && pr.base?.ref === MAIN && pr.base?.repo?.full_name === repo && matches(pr));
    if (candidates.length !== 1) fail('落地提交无法唯一绑定已合入的 PR：' + commitLink(commitId));
    const pr = await get('/pulls/' + candidates[0].number);
    if (pr?.number !== candidates[0].number || !pr.merged_at || pr.base?.ref !== MAIN || pr.base?.repo?.full_name !== repo ||
        !commitSha(pr.head?.sha) || !matches(pr)) fail('落地提交与 PR 详情不一致：' + commitLink(commitId));
    return pr;
  }

  const samples = new Map();
  function remember(pr, land, chainCommit) {
    if (samples.has(pr.number)) fail('PR 重复出现在 main 落地链：#' + pr.number);
    const created = stamp(pr.created_at);
    if (created > land.at) fail('PR 建立时刻晚于落地：#' + pr.number);
    const sample = { pr, created, land, chainCommit, first: null, pushes: null, heads: new Set([pr.head.sha]), issues: [], trainPushes: [] };
    samples.set(pr.number, sample);
  }
  function issue(sample, reason, evidence, details = {}) {
    const finding = { pr: sample.pr.number, reason, evidence, ...details };
    sample.issues.push(finding);
    return finding;
  }
  // 只包只关乎单个（或少数）样本的读取段：读取失败时给 targets 每个样本记 read-unverified，返回 null；
  // 全局读取失败（global）与未打读取失败标记的代码缺陷原样重抛，整轮报错。
  async function attempt(targets, stage, route, fn) {
    try {
      return await fn();
    } catch (error) {
      if (!error.readFailure || error.global) throw error;
      for (const sample of targets) issue(sample, 'read-unverified', rest + route, { stage, error: error.message });
      return null;
    }
  }

  enter('landings');
  const landings = main.filter(r => inWindow(r.at));
  for (const [index, land] of landings.entries()) {
    const landed = pr => state.emit('#' + pr.number + ' ' + (index + 1) + '/' + landings.length);
    if (land.activity_type === 'branch_creation' || land.activity_type === 'branch_deletion' || land.before === land.after) fail('main 变化缺少可核实的落地范围：#' + land.id);
    if (land.activity_type === 'pr_merge' || land.activity_type === 'merge_queue_merge') {
      await firstParents(land.after, id => id === land.before);
      const pr = await identify(land.after, p => p.merge_commit_sha === land.after);
      remember(pr, land, land.after);
      landed(pr);
    } else {
      const chain = await firstParents(land.after, id => id === land.before, true);
      for (const c of chain) {
        const head = c.parents[1].sha;
        if (['behind', 'identical'].includes(await ancestry(c.parents[0].sha, head))) fail('落地链再次引入已经在 main 的 PR head：' + commitLink(c.sha));
        const pr = await identify(head, p => p.head?.sha === head);
        remember(pr, land, c.sha);
        landed(pr);
      }
    }
  }

  async function pushChecks(sample, record) {
    const { before, after, actor, activity_type: type } = record;
    const details = { activity_id: record.id, before, after, actor: actor?.login ?? null };
    const evidence = before === ZERO ? commitLink(after) : web + '/compare/' + before + '...' + after;
    if (bot(actor)) {
      issue(sample, 'workflow-bot-action', evidence, { kind: 'branch-push', ...details });
      return;
    }
    if (!user(actor)) issue(sample, 'push-actor-unverified', evidence, details);

    // 创建分支没有旧 ref。以本次落地前的 main 与首个 head 的共同祖先核对初始内容。
    let base = before;
    if (type === 'branch_creation') {
      const landingBase = sample.land.before;
      base = landingBase === after ? after : (await get('/compare/' + landingBase + '...' + after))?.merge_base_commit?.sha;
      if (!commitSha(base)) {
        issue(sample, 'initial-push-base-unverified', evidence, details);
        return;
      }
      details.comparison_base = base;
    }

    const changed = (await commit(base)).commit.tree.sha !== (await commit(after)).commit.tree.sha;
    let status = 'identical', commits = [];
    if (base !== after) {
      const route = '/compare/' + base + '...' + after;
      // 比较端点不设自定上限（1000 是脚本自定的，无依据）；仍用 total_commits 核读全。
      commits = await list(route, { key: 'commits', id: c => c?.sha, limit: Infinity, countKey: 'total_commits', inspect(body) {
        if (!['ahead', 'behind', 'identical', 'diverged'].includes(body.status)) fail('比较结果无法核实：' + route);
        if (status !== 'identical' && status !== body.status) fail('比较分页状态不一致：' + route);
        status = body.status;
      } });
      if (!commits.every(c => commitSha(c.sha) && Array.isArray(c.parents) && c.parents.every(p => commitSha(p?.sha))) ||
          (['ahead', 'diverged'].includes(status) && commits.at(-1)?.sha !== after)) fail('比较结果缺少完整的提交范围：' + route);
    }
    // 三项各自记录，强推不能掩盖空变更或合并提交。
    if (!changed) issue(sample, 'push-tree-unchanged', evidence, details);
    if (type === 'force_push' || status !== 'ahead') issue(sample, 'push-not-forward', evidence, details);
    // 合并提交按推送汇总为一条，证据取第一个合并提交，避免大比较展开成上千条。
    const merges = commits.filter(c => c.parents.length > 1);
    if (merges.length) issue(sample, 'push-contains-merge', commitLink(merges[0].sha), { ...details, merge_commits: merges.length });
  }

  enter('samples');
  const branchCache = new Map(), allStatuses = new Map();
  for (const [index, sample] of [...samples.values()].entries()) {
    const { pr, land } = sample;
    const ref = pr.head.ref;
    if (nonempty(ref) && pr.head.repo?.full_name === repo) {
      if (!branchCache.has(ref)) {
        // 分支活动读不全时给所有用这个 ref 的样本各记一条；失败结果缓存，同一路由不对每个样本重试。
        const members = [...samples.values()].filter(s => s.pr.head.ref === ref && s.pr.head.repo?.full_name === repo);
        branchCache.set(ref, await attempt(members, 'branch-history', activityRoute(ref), () => activities(ref)));
      }
      const records = branchCache.get(ref);
      // 读不全（records 为 null）：first、pushes 保持 null，heads 只留 pr.head.sha，不再做推送检查。
      if (records) {
        const beforeLanding = records.filter(r => activityOrder(r, land) < 0);
        const creation = beforeLanding.findLastIndex(r => r.activity_type === 'branch_creation');
        const rows = beforeLanding.slice(Math.max(0, creation));
        for (const r of rows) if (commitSha(r.after)) sample.heads.add(r.after);
        if (creation < 0 || rows[0].at > sample.created || rows.at(-1)?.after !== pr.head.sha) {
          issue(sample, 'branch-history-incomplete', rest + pageRoute(activityRoute(ref)), { ref, head: pr.head.sha });
        } else {
          sample.first = rows[0].at;
          sample.pushes = rows.length;
          for (const r of rows) await attempt([sample], 'push', activityRoute(ref), () => pushChecks(sample, r));
        }
      }
    } else issue(sample, 'branch-history-unavailable', web + '/pull/' + pr.number, { ref: ref ?? null, head: pr.head.sha });

    const timelineRoute = '/issues/' + pr.number + '/timeline';
    const timeline = await attempt([sample], 'timeline', timelineRoute, () => list(timelineRoute, { id: timelineIdentity }));
    if (timeline) {
      if (!timeline.some(e => ['merged', 'closed'].includes(e.event) && stamp(e.created_at) >= sample.created)) {
        issue(sample, 'timeline-landing-unverified', rest + timelineRoute);
      }
      for (const event of timeline.filter(e => e.event === 'reopened')) {
        if (!positive(event.id)) fail('重开事件缺少 ID：#' + pr.number);
        if (stamp(event.created_at) <= land.at) issue(sample, 'pr-reopened', web + '/pull/' + pr.number + '#event-' + event.id);
      }
    }

    for (const head of sample.heads) {
      if (allStatuses.has(head)) continue;
      // 节点状态会套到所有在途样本，读不全给全部样本各记一条；失败缓存为空，同一路由不重读。
      const statusesRoute = '/commits/' + head + '/statuses';
      const rows = await attempt([...samples.values()], 'node-statuses', statusesRoute, async () =>
        (await list(statusesRoute, { newestFirst: s => s.id })).flatMap(s => {
          const context = NODE_CONTEXT.exec(s.context ?? '');
          if (!context) return [];
          if (!positive(s.id) || !nonempty(s.creator?.login) || typeof s.description !== 'string') fail('节点状态缺少 ID、发布者或描述：' + head);
          return s.creator.login === owner ? [{ id: s.id, node: context[1], at: stamp(s.created_at), text: s.description, head }] : [];
        }));
      allStatuses.set(head, rows ?? []);
    }
    state.emit('#' + pr.number + ' ' + (index + 1) + '/' + samples.size);
  }

  const statuses = new Map();
  for (const rows of allStatuses.values()) for (const s of rows) statuses.set(s.id, s);
  for (const segment of haltSegments(statuses.values(), end)) {
    for (const sample of samples.values()) {
      if (Math.max(segment.at, sample.created) >= Math.min(segment.end, sample.land.at)) continue;
      issue(sample, 'halt', rest + '/commits/' + segment.head + '/statuses', {
        node: segment.node, code: segment.code, status_id: segment.id, started_at: beijing(segment.at),
        ended_at: segment.ended ? beijing(segment.end) : null, head: segment.head,
      });
    }
  }

  const checkRuns = head => list('/commits/' + head + '/check-runs?filter=all', {
    key: 'check_runs', limit: 1000, inspect(body) {
      if (!body.check_runs.every(check => check.head_sha === head && positive(check.check_suite?.id) &&
          nonempty(check.name) && positive(check.app?.id))) fail('检查响应缺少身份或与提交不符：' + head);
    },
  });
  const batches = [], deskReconciliation = [];
  let stagingSince = null, executorRuns = [];
  if (samples.size) {
    const byHead = new Map();
    for (const sample of samples.values()) for (const head of sample.heads) {
      if (!byHead.has(head)) byHead.set(head, []);
      byHead.get(head).push(sample);
    }
    const membersByHead = new Map(byHead);
    const checksByHead = new Map();
    async function checksFor(head) {
      if (!checksByHead.has(head)) {
        // 检查读不全只挂这个 head 的成员；失败结果缓存，同一路由不对每个样本重试。
        checksByHead.set(head, await attempt(membersByHead.get(head) ?? [], 'checks',
          '/commits/' + head + '/check-runs?filter=all', () => checkRuns(head)));
      }
      return checksByHead.get(head);
    }
    enter('checks');
    const loginBySample = new Map(), loginsByLanding = new Map();
    const fromTrain = (actor, login) => bot(actor) && actor.login === login;
    for (const sample of samples.values()) {
      const { pr, land } = sample;
      if (!trainApp) break;
      const logins = new Set(((await checksFor(pr.head.sha)) ?? [])
        .filter(check => check.app.id === trainApp && nonempty(check.app.slug))
        .map(check => check.app.slug + '[bot]'));
      if (logins.size !== 1) continue;
      const [login] = logins;
      loginBySample.set(sample, login);
      if (!loginsByLanding.has(land.after)) loginsByLanding.set(land.after, new Set());
      loginsByLanding.get(land.after).add(login);
    }
    function trainLogin(sample) {
      const login = loginBySample.get(sample);
      const { land } = sample;
      // 同批登录冲突时，仅有该 head 的登录与 main 推送者相符的成员可以继续核对暂存证据。
      if (loginsByLanding.get(land.after)?.size > 1 && !fromTrain(land.actor, login)) return null;
      return login;
    }
    enter('staging');
    const earliest = Math.min(...[...samples.values()].map(s => s.first ?? s.created));
    stagingSince = beijing(earliest);
    const lastLand = [...samples.values()].at(-1).land;
    // 新旧两个暂存分支名各读一遍：每个分支的分支端点与活动各自相接，两套记录按时间排序后一起判。
    const candidates = [];
    for (const staging of STAGINGS) {
      const stagingRef = 'refs/heads/' + staging;
      const refs = await list('/git/matching-refs/heads/' + staging, { id: row => row?.ref });
      const tip = refs.find(row => row.ref === stagingRef);
      if (tip && (tip.object?.type !== 'commit' || !commitSha(tip.object?.sha))) fail('读不到暂存分支端点');
      const staged = await activities(staging, earliest);
      if ((staged.at(-1)?.after ?? ZERO) !== (tip?.object.sha ?? ZERO)) fail('暂存活动缺少最新分支端点');
      if (staged[0]?.at >= earliest && staged[0].activity_type !== 'branch_creation') fail('暂存分支活动缺少首次推送前的记录');
      candidates.push(...staged.filter(r => r.at >= earliest && activityOrder(r, lastLand) < 0 && commitSha(r.after)));
    }
    candidates.sort(activityOrder);
    const mainHistory = candidates.length && main[0].at >= candidates[0].at && main[0].activity_type !== 'branch_creation'
      ? await activities(MAIN, candidates[0].at) : main;
    if (mainHistory.at(-1)?.after !== mainRef.object.sha) fail('main 活动缺少最新分支端点');
    const stagedMembers = new Map(), stagedLandings = new Set();
    for (const record of candidates) {
      // 证据链接指向记录所在的那个暂存分支（新旧两套都可能）。
      const branchEvidence = rest + pageRoute(activityRoute(record.ref.slice('refs/heads/'.length)));
      const base = mainHistory.findLast(r => activityOrder(r, record) < 0)?.after;
      if (!commitSha(base)) fail('暂存活动缺少当时的 main 基点：#' + record.id);
      const chain = await firstParents(record.after, async id => ['ahead', 'identical'].includes(await ancestry(id, base)), true);
      const linked = chain.flatMap(c => byHead.get(c.parents[1].sha) ?? []);
      for (const sample of new Set(linked)) {
        if (record.at < (sample.first ?? sample.created) || activityOrder(record, sample.land) >= 0) continue;
        if (!stagedMembers.has(record.after)) stagedMembers.set(record.after, new Set());
        stagedMembers.get(record.after).add(sample);
        if (record.after === sample.land.after) stagedLandings.add(sample);
        const login = trainLogin(sample);
        if (['branch_creation', 'push', 'force_push'].includes(record.activity_type) && fromTrain(record.actor, login)) {
          sample.trainPushes.push({ record, kind: 'staging-push', evidence: branchEvidence });
          continue;
        }
        const reason = user(record.actor) || (bot(record.actor) && login && record.actor.login !== login)
          ? actionReason(record.actor) : 'train-app-unverified';
        issue(sample, reason, branchEvidence, { kind: 'staging-push', activity_id: record.id,
          activity_type: record.activity_type, before: record.before, after: record.after, actor: record.actor?.login ?? null });
      }
    }

    for (const sample of samples.values()) {
      const { land, chainCommit } = sample;
      const login = trainLogin(sample);
      let reason;
      if (land.activity_type === 'push' && !trainApp) reason = 'train-app-unverified';
      else if (land.activity_type !== 'push' || !bot(land.actor)) reason = actionReason(land.actor);
      else if (!login) reason = 'train-app-unverified';
      else if (!fromTrain(land.actor, login)) reason = 'workflow-bot-action';
      else if (!stagedLandings.has(sample)) reason = 'train-app-unverified';
      if (reason) issue(sample, reason, commitLink(chainCommit), { kind: 'landing', activity_id: land.id,
        activity_type: land.activity_type, before: land.before, after: land.after, actor: land.actor?.login ?? null });
      else sample.trainPushes.push({ record: land, kind: 'landing', evidence: commitLink(chainCommit) });
    }

    for (const [head, members] of stagedMembers) membersByHead.set(head, [...new Set([...(byHead.get(head) ?? []), ...members])]);
    enter('runs');
    const runs = [], runIds = new Set();
    for (const head of membersByHead.keys()) {
      const route = '/actions/runs?head_sha=' + head;
      // 运行列表读不全只挂这个 head 的成员。
      const listed = await attempt(membersByHead.get(head), 'runs', route, () => list(route, { key: 'workflow_runs', limit: 1000 }));
      if (!listed) continue;
      for (const run of listed) {
        if (!positive(run.id) || !positive(run.run_attempt) || run.head_sha !== head || !positive(run.workflow_id) ||
            !positive(run.check_suite_id) || !nonempty(run.event) || runIds.has(run.id)) fail('运行响应缺少身份、重复或与提交不符：' + route);
        runIds.add(run.id);
        runs.push(run);
      }
    }

    const runsBySuite = new Map(runs.map(run => [run.check_suite_id, run]));
    if (runsBySuite.size !== runs.length) fail('同一检查套件对应多个运行，无法核实工作流');
    const requiredWorkflows = new Set(), observedSuites = new Set();
    for (const [head, members] of membersByHead) {
      const route = '/commits/' + head + '/check-runs?filter=all';
      for (const check of await checksFor(head) ?? []) {
        const suite = check.check_suite?.id;
        const run = runsBySuite.get(suite);
        if (run && run.head_sha !== head) fail('检查套件与运行的提交不一致：' + suite);
        observedSuites.add(suite);
        const apps = required.get(check.name);
        if (!apps?.has(null) && !apps?.has(check.app.id)) continue;
        if (run) requiredWorkflows.add(run.workflow_id);
        else if (check.app.slug === 'github-actions') {
          for (const member of members) issue(member, 'required-workflow-unverified', rest + route, {
            head, check_suite_id: suite, check: check.name,
          });
        }
      }
    }

    async function checkAttempt(run, n) {
      const a = await get('/actions/runs/' + run.id + '/attempts/' + n);
      if (a?.id !== run.id || a.run_attempt !== n || a.head_sha !== run.head_sha) fail('attempt 响应与运行不一致：' + run.id + ':' + n);
      return a;
    }

    // 人工＝workflow_dispatch 的发起者是 User，或该作业所在尝试（第 2 次起）的 triggering_actor 是 User。
    // schedule、workflow_run 的 triggering_actor 继承仓库 Owner，不能只看 actor；Bot 发起的 dispatch 属自动。
    async function executorRun(id, job) {
      const run = await get('/actions/runs/' + id);
      if (run?.id !== id || !positive(run.run_attempt) || !nonempty(run.event) || !sha(run.head_sha)) fail('执行者运行响应无效：' + id);
      let attempt = 1;
      if (run.run_attempt > 1) {
        const j = await get('/actions/jobs/' + job);
        if (j?.id !== job || j.run_id !== id || !positive(j.run_attempt) || j.run_attempt > run.run_attempt) fail('执行者作业与运行不一致：' + id + '/' + job);
        attempt = j.run_attempt;
      }
      const initiators = run.event === 'workflow_dispatch' ? [run.actor] : [];
      if (attempt > 1) initiators.push((await checkAttempt(run, attempt)).triggering_actor);
      const human = initiators.find(actor => !bot(actor));
      return { event: run.event, attempt, manual: human === undefined ? false : user(human) ? true : null, actor: human?.login ?? null };
    }
    // 部署连状态按页从 GraphQL 读（独立额度桶，游标分页不受头部追加影响）；环境里也有非 main 的部署，在这里筛掉。
    // 重复 databaseId 内容不一致判读取期间变化；某条状态超过本页条数时对该条回退 REST，读到的少于 totalCount 报错。
    // 每个私钥环境各读一遍（新旧的持有时段合并），游标与已读条目按环境各自独立，label 带环境避免串缓存。
    async function deployments(environment, from) {
      const [owner, name] = repo.split('/');
      const seen = new Map(), cursors = new Set(), rows = [];
      for (let after = null; ;) {
        const label = 'graphql:deployments[' + environment + ']' + (after === null ? '' : '?after=' + after);
        const data = await read(label, 'graphql', () => api.graphql(DEPLOYMENTS_QUERY,
          { owner, name, env: environment, ...(after === null ? {} : { after }) }));
        const connection = data?.repository?.deployments, info = connection?.pageInfo, nodes = connection?.nodes;
        if (!Array.isArray(nodes) || nodes.length > 100 || typeof info?.hasNextPage !== 'boolean' ||
            (info.hasNextPage && (!nonempty(info.endCursor) || !nodes.length || cursors.has(info.endCursor)))) fail('GraphQL 部署列表响应无效');
        for (const d of nodes) {
          if (!positive(d?.databaseId)) fail(listDrift('GraphQL deployments'));
          const content = JSON.stringify(d);
          if (seen.has(d.databaseId)) {
            if (seen.get(d.databaseId) !== content) fail(listDrift('GraphQL deployments #' + d.databaseId));
            continue;
          }
          seen.set(d.databaseId, content);
          rows.push(d);
        }
        if (!info.hasNextPage || nodes.some(d => stamp(d.createdAt) < from)) return rows;
        cursors.add(info.endCursor);
        after = info.endCursor;
      }
    }
    async function deploymentStatuses(d) {
      const page = d.statuses;
      if (!Number.isSafeInteger(page?.totalCount) || !Array.isArray(page.nodes)) fail('GraphQL 部署状态响应无效：' + d.databaseId);
      if (page.totalCount <= page.nodes.length) {
        return page.nodes.map(s => ({ state: String(s?.state ?? '').toLowerCase(), created_at: s?.createdAt, log_url: s?.logUrl }));
      }
      const route = '/deployments/' + d.databaseId + '/statuses';
      const rows = await list(route);
      if (rows.length < page.totalCount) fail('部署状态读不全（' + rows.length + '/' + page.totalCount + '）：' + route);
      return rows.map(s => ({ state: s?.state, created_at: s?.created_at, log_url: s?.log_url }));
    }
    async function deploymentRef(d) {
      if (d.ref !== null) return d.ref?.name;
      // 分支已删时 GraphQL 的 ref 为空，按 REST 取当时的 ref 名。
      const detail = await get('/deployments/' + d.databaseId);
      if (detail?.id !== d.databaseId) fail('部署详情与列表不一致：' + d.databaseId);
      return detail.ref;
    }
    // 运行详情按工作流预取进 get 缓存（任务 0f4789cf 甲-C）：单取一个未缓存的持有作业运行得到 workflow_id，
    // 从新到旧翻该工作流的运行（不带筛选，不受“带筛选最多 1000 条”限制），读到早于 from 的那页即停；
    // 读不全的工作流不报错，其运行照旧单取。
    async function prefetchRuns(held, from) {
      const listed = new Set(), missing = h => positive(h.run) && !cache.has('/actions/runs/' + h.run);
      for (let h = held.find(missing); h; h = held.find(missing)) {
        const workflow = (await get('/actions/runs/' + h.run))?.workflow_id;
        if (!positive(workflow) || listed.has(workflow)) continue;
        listed.add(workflow);
        const route = '/actions/workflows/' + workflow + '/runs';
        try {
          const runs = await list(route, { key: 'workflow_runs', newestFirst: run => run?.id,
            stop: page => page.some(run => !(Date.parse(run?.created_at) >= from)) });
          for (const run of runs) {
            if (positive(run?.id) && !cache.has('/actions/runs/' + run.id)) cache.set('/actions/runs/' + run.id, run);
          }
        } catch (error) {
          if (!error.readFailure || error.global) throw error;
        }
      }
    }
    // 持有身份的作业时段：部署状态 in_progress 到首个终态。log_url 认不出作业时 manual 为 null，覆盖的推送不算证实。
    // 新旧私钥环境的持有时间段合并成一份（历史时段在旧环境，B4-2 起在新环境），调用方按图论覆不覆盖判断不变。
    async function holdingJobs(from, to) {
      const runsPrefix = web + '/actions/runs/';
      const jobLink = url => url.startsWith(runsPrefix) ? /^([1-9]\d*)\/job\/([1-9]\d*)$/.exec(url.slice(runsPrefix.length)) : null;
      const recorded = [];
      for (const environment of ENVIRONMENTS) recorded.push(...await deployments(environment, from));
      const held = [];
      for (const d of recorded) {
        const created = stamp(d.createdAt);
        if (created < from || created > to) continue;
        if (!ENVIRONMENTS.includes(d.environment)) fail('部署记录与环境不符：' + d.databaseId);
        if (await deploymentRef(d) !== MAIN) continue;
        const statuses = await deploymentStatuses(d);
        const started = statuses.filter(s => s.state === 'in_progress').map(s => stamp(s.created_at));
        if (!started.length) continue;
        const start = Math.min(...started);
        const ends = statuses.filter(s => DEPLOYMENT_END.has(s.state)).map(s => stamp(s.created_at)).filter(at => at >= start);
        const links = new Set(statuses.map(s => s.log_url).filter(nonempty));
        const link = links.size === 1 ? jobLink([...links][0]) : null;
        held.push({ run: link ? Number(link[1]) : null, job: link ? Number(link[2]) : null, from: start, to: ends.length ? Math.min(...ends) : Infinity });
      }
      await prefetchRuns(held, from - 3600_000);
      const jobs = [];
      for (const h of held) {
        const who = positive(h.run) && positive(h.job) ? await executorRun(h.run, h.job) : { event: null, attempt: null, manual: null, actor: null };
        jobs.push({ run: h.run, job: h.job, ...who, from: h.from, to: h.to });
      }
      return jobs.sort((a, b) => a.from - b.from || a.run - b.run);
    }

    enter('attempts');
    const attemptLink = (run, n) => web + '/actions/runs/' + (run.id ?? run) + '/attempts/' + n;
    const startedAt = attempt => {
      const at = Date.parse(attempt?.run_started_at ?? attempt?.created_at ?? '');
      return Number.isFinite(at) ? at : null;
    };
    for (const run of runs) {
      const requiredWorkflow = requiredWorkflows.has(run.workflow_id);
      const missingChecks = !observedSuites.has(run.check_suite_id) && (run.run_attempt > 1 || run.event === 'workflow_dispatch');
      if (!requiredWorkflow && !missingChecks && run.run_attempt === 1 && run.event !== 'workflow_dispatch') continue;
      const members = membersByHead.get(run.head_sha);
      const batch = stagedMembers.get(run.head_sha);
      if (batch && requiredWorkflow && run.event === 'push' && STAGING_SET.has(run.head_branch)) {
        batches.push({ run: run.id, head_sha: run.head_sha, prs: [...batch].map(s => s.pr.number) });
      }
      if (!requiredWorkflow && missingChecks) {
        for (const member of members) issue(member, 'required-workflow-unverified', attemptLink(run, run.run_attempt), {
          head: run.head_sha, run: run.id, check_suite_id: run.check_suite_id,
        });
        continue;
      }

      // 必需工作流的人工与 Bot 发起均记。非必需工作流（如上车门）只记早于落地的非 Bot 发起；
      // disposable 工作流第 1 次失败后由 github-actions[bot] 自动重跑是正常路径。
      const markAttempt = (n, actor, kind, at) => {
        if (!requiredWorkflow && bot(actor)) return;
        const evidence = attemptLink(run, n);
        const details = { kind, run: run.id, attempt: n, head: run.head_sha, actor: actor?.login ?? null };
        for (const sample of members) {
          if (!requiredWorkflow && at !== null && at >= sample.land.at) continue;
          const finding = issue(sample, actionReason(actor), evidence, details);
          if (user(actor) && actor.login === owner) deskReconciliation.push(finding);
        }
      };
      if (run.event === 'workflow_dispatch') {
        // dispatch 首发与额外尝试读不全只挂这个 head 的成员。
        const first = await attempt(members ?? [], 'attempts', '/actions/runs/' + run.id + '/attempts/1', async () => {
          const value = run.run_attempt > 1 ? await checkAttempt(run, 1) : run;
          if (!nonempty(value.actor?.login) || value.actor.login !== run.actor?.login || value.actor.type !== run.actor?.type) {
            fail('dispatch 首次发起者与运行记录不一致：' + run.id);
          }
          return value;
        });
        if (first) markAttempt(1, [first.actor, first.triggering_actor].find(user) ?? first.triggering_actor ?? first.actor, 'dispatch', startedAt(first));
      }
      for (let n = 2; n <= run.run_attempt; n++) {
        const retried = await attempt(members ?? [], 'attempts', '/actions/runs/' + run.id + '/attempts/' + n, () => checkAttempt(run, n));
        if (retried) markAttempt(n, retried.triggering_actor, 'attempt', startedAt(retried));
      }
    }

    // 执行者运行：列车 App 私钥在环境 clued-admission / whimwren-admission，可被手动派发或重跑的工作流持有，身份本身不算证明。
    // 每次列车推送须落在自动发起的持有身份作业时段内；人工发起的持有身份运行与在途时段相交即记人工干预。
    if (trainApp) {
      const lastLand = Math.max(...[...samples.values()].map(s => s.land.at));
      enter('executor');
      executorRuns = await holdingJobs(earliest - 3600_000, lastLand);
      for (const sample of samples.values()) {
        for (const { record, kind, evidence } of sample.trainPushes) {
          const covering = executorRuns.filter(h => h.from <= record.at && record.at <= h.to);
          if (covering.length && covering.every(h => h.manual === false)) continue;
          issue(sample, 'train-app-unverified', evidence, { kind: 'executor', push: kind, activity_id: record.id,
            pushed_at: beijing(record.at), runs: covering.map(h => h.run) });
        }
        const seen = new Set(), from = sample.first ?? sample.created;
        for (const h of executorRuns.filter(h => h.manual !== false && h.from < sample.land.at && h.to > from)) {
          if (seen.has(h.run + ':' + h.attempt)) continue;
          seen.add(h.run + ':' + h.attempt);
          // 认不出发起方式（log_url 只到运行层或发起者不是 User／Bot）时只记未证实，不当人工干预销账。
          if (h.manual === null) {
            issue(sample, 'train-app-unverified', positive(h.run) ? attemptLink(h.run, h.attempt) : null,
              { kind: 'executor-run', run: h.run, job: h.job, attempt: h.attempt });
            continue;
          }
          const finding = issue(sample, 'user-action', attemptLink(h.run, h.attempt), { kind: 'executor-run', run: h.run,
            job: h.job, attempt: h.attempt, actor: h.actor });
          if (h.actor === owner) deskReconciliation.push(finding);
        }
      }
    }
  }

  let current_streak = 0;
  const prs = [...samples.values()].map(({ pr, land, chainCommit, first, pushes, issues }) => {
    const excluded = exclusions.has(pr.number), proven = issues.length === 0;
    if (!excluded) current_streak = proven ? current_streak + 1 : 0;
    return { number: pr.number, excluded, proven, push_count: pushes, first_push_at: first === null ? null : beijing(first),
      landed_at: beijing(land.at), landing_commit: chainCommit, unverified: issues };
  });
  return {
    schema_version: 2, status: 'ok', repo, window: { since: beijing(start), until: beijing(end), bounds: '[since,until)' },
    train_landing: trainApp ? 'enabled' : 'not-enabled', exclude: [...exclusions], prs, current_streak,
    unverified: prs.flatMap(pr => pr.unverified), batches, desk_reconciliation: deskReconciliation,
    executor_runs: executorRuns.map(({ run, job, event, attempt, manual, from, to }) => ({ run, job, event, attempt, manual,
      from: beijing(from), to: Number.isFinite(to) ? beijing(to) : null })),
    config: { staging_extra_bypass: [...stagingExtraBypass].sort((a, b) => a - b) },
    coverage: { ...coverageOf(state), staging_activity_since: stagingSince },
  };
}

// stdout 只出一行 JSON；进度写 stderr（log）。撞限等到重置接着读；进程被杀后用同一 --cache 目录再跑只补缺的读取。
export async function main(argv, { api, write = line => process.stdout.write(line + '\n'), log = line => process.stderr.write(line + '\n'),
  now, sleep, retryDelayMs } = {}) {
  try {
    const options = { exclude: [] };
    for (let i = 0; i < argv.length; i += 2) {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) fail('参数缺少值：' + argv[i]);
      if (argv[i] === '--exclude' && /^[1-9]\d*$/.test(value) && positive(Number(value))) options.exclude.push(Number(value));
      else if (['--repo', '--since', '--until'].includes(argv[i])) options[argv[i].slice(2)] = value;
      else if (argv[i] === '--cache') options.cacheDir = value;
      else fail('无效参数：' + argv[i]);
    }
    // 注入 api（测试回放）时不落默认缓存目录，避免回放数据混进真实断点。
    if (!api && options.cacheDir === undefined) options.cacheDir = defaultCacheDir(options.repo);
    write(JSON.stringify(await collect({ ...options, progress: log, ...(api ? { api } : {}), ...(now ? { now } : {}),
      ...(sleep ? { sleep } : {}), ...(retryDelayMs === undefined ? {} : { retryDelayMs }) })));
    return 0;
  } catch (e) {
    write(JSON.stringify({ schema_version: 2, status: 'error', reason: e.reason, error: e.message, coverage: e.coverage }));
    return 1;
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
