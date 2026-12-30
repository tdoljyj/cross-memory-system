export const RELEASE_REPOSITORY = 'tdoljyj/cross-memory-system';
export const RELEASE_OWNER = 'tdoljyj';
export const RELEASE_API_VERSION = '2022-11-28';
const sha = /^[0-9a-f]{40}$/;
const ACTIONS_APP_ID = 15368;

export function insist(condition, code, detail) {
  if (!condition) throw Object.assign(new Error(code), { code, detail });
}

// 逐项判定（任务 9d29171f）：全部判完再抛一次；顶层码不变，每项不符一行挂在 detail.checks。行是 [ok, 行码, 字段, 实际, 期望]；
// 实际与期望只记标量，对象与数组只记类型，所以凭据不会因整块值进 detail。可读行与 Stop-FleetRefusal（928b1d76）同一格式。
const shown = v => v === undefined || v === null || ['string', 'number', 'boolean'].includes(typeof v) ? (v ?? null)
  : `<${Array.isArray(v) ? 'array' : typeof v}>`;
export const checksOf = rows => rows.filter(([ok]) => !ok)
  .map(([, code, field, actual, expected]) => ({ code, field, actual: shown(actual), expected: shown(expected) }));
export const checkLines = checks => checks.map(c => `${c.code} ${c.field}: actual ${c.actual ?? 'null'}, expected ${c.expected ?? 'null'}`);
export function insistEach(code, rows, detail = {}) {
  const checks = checksOf(rows);
  if (checks.length) throw Object.assign(new Error(code), { code, detail: { ...detail, checks } });
}

async function requiredActionsChecks(api, base) {
  const unreadable = 'FLEET_RELEASE_CHECKS_UNREADABLE';
  const checks = new Map();
  for (let page = 1; ; page++) {
    insist(page <= 10, unreadable);
    let rules;
    try {
      rules = await api(`${base}/rules/branches/main?per_page=100&page=${page}`);
    } catch (error) {
      insist(false, unreadable, error?.detail);
    }
    insist(Array.isArray(rules) && rules.length <= 100, unreadable);
    for (const rule of rules) {
      insist(typeof rule?.type === 'string' && rule.type, unreadable);
      if (rule.type !== 'required_status_checks') continue;
      const required = rule.parameters?.required_status_checks;
      insist(Array.isArray(required), unreadable);
      for (const check of required) {
        if (check?.integration_id !== ACTIONS_APP_ID) continue;
        insist(typeof check.context === 'string' && check.context.trim(), unreadable);
        checks.set(`${ACTIONS_APP_ID}/${check.context}`, null);
      }
    }
    if (rules.length < 100) break;
  }
  insist(checks.size > 0, unreadable);
  return [...checks.keys()].map(key => key.slice(`${ACTIONS_APP_ID}/`.length));
}

// The newest candidate of one required check on one evidence commit, read by name and App: unfiltered, the scheduled checks on main's
// tip outgrow GitHub's 1000-row list. A candidate started by `until`; a newer queued, skipped or failed one supersedes an older green.
async function newestCheck(api, base, at, name, until) {
  const unreadable = 'FLEET_RELEASE_CHECKS_UNREADABLE';
  const seen = new Set();
  let newest = null;
  for (let page = 1; ; page++) {
    insist(page <= 10, unreadable);
    const result = await api(`${base}/commits/${at}/check-runs?check_name=${encodeURIComponent(name)}&app_id=${ACTIONS_APP_ID}&filter=all&per_page=100&page=${page}`);
    const rows = result?.check_runs;
    insist(Array.isArray(rows) && rows.length <= 100 && Number.isSafeInteger(result.total_count) && result.total_count <= 1000, unreadable);
    for (const row of rows) {
      insist(Number.isSafeInteger(row?.id) && !seen.has(row.id) && row.head_sha === at, unreadable);
      seen.add(row.id);
      if (row.name !== name || row.app?.id !== ACTIONS_APP_ID) continue;
      if (until !== Infinity) {
        const startedAt = typeof row.started_at === 'string' ? Date.parse(row.started_at) : NaN;
        insist(Number.isFinite(startedAt), unreadable);
        if (startedAt > until) continue;
      }
      if (row.id > (newest?.id ?? 0)) newest = row;
    }
    if (seen.size === result.total_count) break;
    insist(rows.length === 100 && seen.size < result.total_count, unreadable);
  }
  return newest;
}

// Stale or tampered (task 976a131c). By default main's ref must be this commit: every caller about to dispatch at main asks that.
// `behind` is for a run already dispatched at the commit and for the publisher's last gate after its runs: main may have moved on,
// and the commit must still be one of its ancestors (compare main...<commit> is "behind"). A rewritten or diverged main ("ahead",
// "diverged") is refused as before.
export async function admitFleetRelease({ api, repository, commit, behind = false }) {
  const subject = 'FLEET_RELEASE_SUBJECT_REFUSED';
  insistEach(subject, [
    [repository === RELEASE_REPOSITORY, subject, 'repository', repository, RELEASE_REPOSITORY],
    [sha.test(commit), subject, 'commit', commit, '40 lowercase hex'],
  ]);
  const base = `repos/${repository}`;
  const readMain = async () => {
    const ref = await api(`${base}/git/ref/heads/main`);
    const tip = ref?.object?.sha;
    insist(ref?.ref === 'refs/heads/main' && ref.object?.type === 'commit' && sha.test(tip ?? ''),
      'FLEET_RELEASE_MAIN_CHANGED', { expected: commit, actual: tip });
    if (tip === commit) return;
    // exact 模式下 main 不是这个提交：拒绝不变，只多读一次 compare 把过时（behind：main 前进了）和改写（ahead、diverged）分开写进
    // detail.status（任务 9d29171f）；这次读失败只是不分类（status 为 null），不改拒绝。behind 模式的 compare 是判定本身，照旧。
    const compare = () => api(`${base}/compare/main...${commit}`);
    const status = behind ? (await compare())?.status : await compare().then(answer => answer?.status ?? null, () => null);
    insist(behind && status === 'behind', 'FLEET_RELEASE_MAIN_CHANGED', { expected: commit, actual: tip, status });
  };
  await readMain();
  const { evidence, blocked } = await requiredChecksVerdict(api, base, commit);
  insist(blocked.length === 0, 'FLEET_RELEASE_CHECKS_NOT_GREEN', { commit, evidence, blocked: blocked.map(({ name }) => `${ACTIONS_APP_ID}/${name}`) });
  await readMain();
  return { commit, evidence };
}

// The one judgment of "every required check of this commit is green", for the fleet release above and the Worker release below.
// The evidence is every commit with main's tree: the commit itself, and its second parent when that has the same tree (a merge of a
// pull request, or a single-member train S that contained the tip). On the second parent only checks started by the time the commit
// was made count: a check GitHub adds there afterwards (a skipped one from the closed event) does not speak for main.
async function requiredChecksVerdict(api, base, commit) {
  const tip = await api(`${base}/commits/${commit}`);
  const tree = tip?.commit?.tree?.sha, landed = Date.parse(tip?.commit?.committer?.date ?? '');
  insist(tip?.sha === commit && sha.test(tree) && Number.isFinite(landed), 'FLEET_RELEASE_COMMIT_UNREADABLE', { commit });
  const evidence = [{ sha: commit, until: Infinity }];
  const second = tip.parents?.[1]?.sha;
  if (second !== undefined) {
    const parent = await api(`${base}/commits/${second}`);
    insist(parent?.sha === second && sha.test(parent.commit?.tree?.sha), 'FLEET_RELEASE_COMMIT_UNREADABLE', { commit });
    if (parent.commit.tree.sha === tree) evidence.push({ sha: second, until: landed });
  }
  const names = await requiredActionsChecks(api, base);

  // Per required check, the first evidence commit with a candidate decides (the commit itself first): its newest must be a completed
  // success, so a newer queued or red one on the commit itself is never outvoted by an older green on the second parent. Every check
  // that is not green is listed, with what its newest candidate says (null: no candidate at all).
  const blocked = [];
  for (const name of names) {
    let row = null;
    for (const { sha: at, until } of evidence) {
      row = await newestCheck(api, base, at, name, until);
      if (row) break;
    }
    if (!(row?.status === 'completed' && row.conclusion === 'success')) blocked.push({ name, actual: row ? row.conclusion ?? row.status : null });
  }
  return { evidence: evidence.map(({ sha: at }) => at), blocked };
}

// 任务 57445713（PLAN-57445713-cd-status-20261211 §三 第 3 步）：Worker 发布（deploy、release）的全绿门＋尖端判定。必需检查与
// “全绿”同上（requiredChecksVerdict，规则集 rules/branches/main 为唯一来源）；另要本次提交就是此刻 main 的尖端，不是就 not_tip
// （重跑旧运行、触发后 main 又前进都在这里停，生产不变）。读不到、不是尖端、检查不绿各成一行，全部判完一次抛出（逐项报全）。
export async function admitWorkerRelease({ api, repository, commit }) {
  const subject = 'WORKER_RELEASE_SUBJECT_REFUSED';
  insistEach(subject, [
    [repository === RELEASE_REPOSITORY, subject, 'repository', repository, RELEASE_REPOSITORY],
    [sha.test(commit ?? ''), subject, 'commit', commit, '40 lowercase hex'],
  ]);
  const base = `repos/${repository}`;
  const rows = [];
  let main = null, status = null;
  try {
    const ref = await api(`${base}/git/ref/heads/main`);
    if (ref?.ref === 'refs/heads/main' && ref.object?.type === 'commit' && sha.test(ref.object.sha ?? '')) main = ref.object.sha;
  } catch {}
  rows.push([main !== null, 'main_unreadable', 'refs/heads/main', null, 'commit']);
  if (main !== null && main !== commit) {
    // 过时（behind：main 前进了）还是改写（ahead、diverged）只记进 detail.status；读不到只是不分类，拒绝不变。
    status = await api(`${base}/compare/main...${commit}`).then(answer => answer?.status ?? null, () => null);
  }
  rows.push([main === null || main === commit, 'not_tip', 'refs/heads/main', main, commit]);
  let verdict = null;
  try {
    verdict = await requiredChecksVerdict(api, base, commit);
  } catch (error) {
    rows.push([false, 'checks_unreadable', 'required checks', error?.code ?? null, 'readable']);
  }
  for (const { name, actual } of verdict?.blocked ?? []) rows.push([false, 'check_not_green', name, actual, 'success']);
  insistEach('WORKER_RELEASE_REFUSED', rows, { commit, main, status });
  return { commit, evidence: verdict.evidence };
}

export const githubApi = token => async endpoint => {
  const answer = await fetch(`https://api.github.com/${endpoint}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': RELEASE_API_VERSION },
    redirect: 'error', signal: AbortSignal.timeout(15_000),
  });
  insist(answer.ok, 'FLEET_RELEASE_GITHUB_UNREADABLE', answer.status);
  return answer.json();
};

// 谁在叫发布准入（任务 9d29171f 逐项报全；任务 51776de0 加 push 链）。两条路，逐项判完一次报全；GH_TOKEN 只记有无，token 本身不进 detail。
//  - push 链：main 上的 push 触发 whimwren-migrate-on-main.yml，由它自己调用；提交取本次运行自己的 GITHUB_SHA（EXPECTED_RELEASE_SHA 若给了必须相同）。
//    调用方工作流只认 main 上的那一份（GITHUB_WORKFLOW_REF 是调用方，whimwren-test/** 上的同名工作流不是）；只认第 1 次尝试（不接受人手重跑）。
//  - workflow_dispatch：Owner 手动触发，提交取 EXPECTED_RELEASE_SHA，与运行的 GITHUB_SHA 相同；触发人与发起人都是 Owner。
export function fleetSubject(env) {
  const refused = 'FLEET_RELEASE_WORKFLOW_SUBJECT_REFUSED';
  const event = env.GITHUB_EVENT_NAME;
  if (event === 'push') {
    const caller = `${RELEASE_REPOSITORY}/.github/workflows/whimwren-migrate-on-main.yml@refs/heads/main`;
    insistEach(refused, [
      [env.GITHUB_REF === 'refs/heads/main', refused, 'GITHUB_REF', env.GITHUB_REF, 'refs/heads/main'],
      [env.GITHUB_WORKFLOW_REF === caller, refused, 'GITHUB_WORKFLOW_REF', env.GITHUB_WORKFLOW_REF, caller],
      [env.GITHUB_RUN_ATTEMPT === '1', refused, 'GITHUB_RUN_ATTEMPT', env.GITHUB_RUN_ATTEMPT, '1'],
      [env.GITHUB_REPOSITORY === RELEASE_REPOSITORY, refused, 'GITHUB_REPOSITORY', env.GITHUB_REPOSITORY, RELEASE_REPOSITORY],
      [sha.test(env.GITHUB_SHA ?? ''), refused, 'GITHUB_SHA', env.GITHUB_SHA, '40 lowercase hex'],
      [!env.EXPECTED_RELEASE_SHA || env.EXPECTED_RELEASE_SHA === env.GITHUB_SHA, refused, 'EXPECTED_RELEASE_SHA', env.EXPECTED_RELEASE_SHA, env.GITHUB_SHA],
      [Boolean(env.GH_TOKEN), refused, 'GH_TOKEN', env.GH_TOKEN ? 'set' : 'missing', 'set'],
    ]);
    return { commit: env.GITHUB_SHA, via: 'push' };
  }
  const commit = env.EXPECTED_RELEASE_SHA;
  insistEach(refused, [
    [event === 'workflow_dispatch', refused, 'GITHUB_EVENT_NAME', event, 'workflow_dispatch'],
    [env.GITHUB_REF === 'refs/heads/main', refused, 'GITHUB_REF', env.GITHUB_REF, 'refs/heads/main'],
    [env.GITHUB_SHA === commit, refused, 'GITHUB_SHA', env.GITHUB_SHA, commit],
    [env.GITHUB_ACTOR === RELEASE_OWNER, refused, 'GITHUB_ACTOR', env.GITHUB_ACTOR, RELEASE_OWNER],
    [env.GITHUB_TRIGGERING_ACTOR === RELEASE_OWNER, refused, 'GITHUB_TRIGGERING_ACTOR', env.GITHUB_TRIGGERING_ACTOR, RELEASE_OWNER],
    [env.GITHUB_RUN_ATTEMPT === '1', refused, 'GITHUB_RUN_ATTEMPT', env.GITHUB_RUN_ATTEMPT, '1'],
    [Boolean(env.GH_TOKEN), refused, 'GH_TOKEN', env.GH_TOKEN ? 'set' : 'missing', 'set'],
  ]);
  return { commit, via: 'dispatch' };
}


// `release-admission.mjs worker`: the Worker release gate of whimwren-cloud-production-release.yml (deploy and release), on this run's
// own commit. Any other invocation is the fleet release admission, as before.
if (import.meta.main && process.argv[2] === 'worker') {
  const env = process.env;
  await Promise.resolve().then(async () => {
    const refused = 'WORKER_RELEASE_WORKFLOW_SUBJECT_REFUSED';
    insistEach(refused, [
      [env.GITHUB_REF === 'refs/heads/main', refused, 'GITHUB_REF', env.GITHUB_REF, 'refs/heads/main'],
      [sha.test(env.GITHUB_SHA ?? ''), refused, 'GITHUB_SHA', env.GITHUB_SHA, '40 lowercase hex'],
      [Boolean(env.GH_TOKEN), refused, 'GH_TOKEN', env.GH_TOKEN ? 'set' : 'missing', 'set'],
    ]);
    const answer = await admitWorkerRelease({ repository: env.GITHUB_REPOSITORY, commit: env.GITHUB_SHA, api: githubApi(env.GH_TOKEN) });
    console.log(`Worker release gate: ${answer.commit} is main's tip and every required check is green (evidence ${answer.evidence.join(', ')})`);
  }).catch(error => {
    console.error(error.code ?? 'WORKER_RELEASE_ADMISSION_UNREADABLE', JSON.stringify(error.detail ?? null));
    for (const line of checkLines(error.detail?.checks ?? [])) console.error(`::error title=发布门::${line}`);
    if (error.detail?.checks?.some(check => check.code === 'not_tip')) {
      console.error('::error title=发布门::not_tip：本次提交已不是 main 尖端，没有改动任何生产对象；发布 main 的新尖端，不要重跑这一次');
    }
    process.exitCode = 1;
  });
} else if (import.meta.main) {
  const env = process.env;
  await Promise.resolve().then(async () => {
    const { commit } = fleetSubject(env);
    const api = githubApi(env.GH_TOKEN);
    await admitFleetRelease({ repository: env.GITHUB_REPOSITORY, commit, api, behind: true });
  }).catch(error => {
    console.error(error.code ?? 'FLEET_RELEASE_ADMISSION_UNREADABLE', JSON.stringify(error.detail ?? null));
    process.exitCode = 1;
  });
}
