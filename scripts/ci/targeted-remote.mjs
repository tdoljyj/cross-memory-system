// 定向测试按现场空闲分配、一次只派一处（任务 0365176c，规划 PLAN-targeted-balanced-allocation-20261130 第 3.2、3.6、12 节）。
// 入口不变：--run-files <套件> <文件...> --only-named 在 Windows 节点上走到 runTargetedFiles 时调这里。
//
// 先后：入口先在发起节点（跑入口的这台）排队。当场批下就在发起节点跑，这里什么都不做：不打快照、不推送、不跑推前检查。
// 第一次被挡（排队函数的 onBlocked）才向 allocation.mjs 要溢出去向，并且只派一处：
//   公开且托管机没有作业在排 → GitHub 托管机；
//   私有 → 别的节点的空闲 runner，但要凭定向测试准入（规划第 8、9 步）；准入到位之前一律未溢出，工作流里也没有节点作业
//   （runner 钩子对 main 上的 workflow_dispatch 直接放行，节点作业会把任意提交不经准入跑到节点上）。
// 有去向才打快照、过推前检查（与推送入口同一套规则）、推 refs/heads/whimwren-test/<sha>、派一次 whimwren-targeted-tests.yml。
// 发起节点的票据一直排着：它先批下就撤远端；托管作业先开跑就撤票据（开跑的托管作业不杀）。
//
// 让出（七项先于定向测试，GitHub 不分优先级也不能抢占，所以由入口撤）：托管作业还没开跑时出现托管排队即撤。
// 节点那一路（runWithOverflow 跟随节点运行、让出后至多改派一次、远端以 130 退出算让出；runOnTargetNode 作业内自停）
// 留给第 8、9 步接上。
//
// 这里不认识任何机器。辅助功能：任何一条前置不满足，打一行“未溢出：原因；只等发起节点”，出错只能“不做”。
import { spawn as spawnChild, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { HOSTED, NODE, hostedJobsQueued, jobsQueuedFor, neverPickedUp, queuedJobsElsewhere as queuedJobsElsewhereAllocated, targetedOverflow } from './allocation.mjs';
import { HOST_CAPABILITIES, hostLacksSwitches, suitePlatforms } from './ci-required-selection.mjs';
import { LOCAL_INTERRUPTED_EXIT } from './local-suite-slots.mjs';
import { NEEDS_APP_DEPENDENCIES } from './local-verify.mjs';
import { preflight as pushPreflight } from './push-preflight.mjs';

export const REPOSITORY = 'tdoljyj/cross-memory-system';
export const REPOSITORY_URL = `https://github.com/${REPOSITORY}.git`;
export const WORKFLOW = 'whimwren-targeted-tests.yml';
const WORKFLOW_PATH = `.github/workflows/${WORKFLOW}`;
export const REF_PREFIX = 'refs/heads/whimwren-test/';
// B7 改名：改名前推的快照在旧前缀下，清旧 ref 时一并扫（列车切换后删）。
export const LEGACY_REF_PREFIX = 'refs/heads/clued-test/';
// 只有 whimwren-targeted-tests.yml 设它，值是作业的去向（hosted 或 node；targeted-remote.test.mjs）：
// GITHUB_ACTIONS 下 --run-files 只在它是这两个值之一时放行。Whimwren 改名 B4：入口先认新名，旧名兜底，过渡期工作流两名都设。
export const REMOTE_VARIABLE = 'WHIMWREN_CI_TARGETED_REMOTE';
export const LEGACY_REMOTE_VARIABLE = 'CLUED_CI_TARGETED_REMOTE';
// 工作流运行步骤打的两行（ASCII：PowerShell 5.1 的管道编码不吞它们）。
export const BEGIN_MARKER = 'clued-targeted-begin';
export const EXIT_MARKER = 'clued-targeted-exit';
// 和 gh run watch 同类的前台等待间隔。
export const POLL_MS = 10_000;
const FIND_RUN_TRIES = 30;
const FIND_RUN_MS = 2_000;
// 派发窗口：推上快照到放弃找运行最长这么久（找运行的总时长）；没有运行、比它还旧的引用算没人要了。
export const DISPATCH_WINDOW_MS = FIND_RUN_TRIES * FIND_RUN_MS;
const SHA = /^[0-9a-f]{40}$/;

const oneLine = (text) => String(text ?? '').replace(/\s+/g, ' ').trim().slice(-300);

// 唯一的一种推送写法：<sha>:refs/heads/whimwren-test/<sha>，不 force。
export function refspecFor(sha) {
  if (!SHA.test(String(sha))) throw new Error(`快照须是 40 位提交号：${sha}`);
  return `${sha}:${REF_PREFIX}${sha}`;
}

export function runCommand(command, args, { cwd, env } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnChild(command, args, { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      resolve({ status: null, stdout: '', stderr: error.message });
      return;
    }
    const out = [];
    const err = [];
    child.stdout.on('data', (chunk) => out.push(chunk));
    child.stderr.on('data', (chunk) => err.push(chunk));
    child.on('error', (error) => resolve({ status: null, stdout: '', stderr: error.message }));
    child.on('close', (status) => resolve({ status, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') }));
  });
}

// 带 [needs:<能力>] 的用例要的能力别的机器不一定有（HOST_CAPABILITIES）：静态读点名文件，含这个标记就只在发起节点跑。
// 标记的模式就是托管机跳过它们的那一个（hostLacksSwitches 对全部登记能力）：注释里讲到 [needs:<能力>] 的文件照常派。
const NEEDS_MARK = new RegExp(hostLacksSwitches(Object.keys(HOST_CAPABILITIES))[0].replace(/^--test-skip-pattern=/, ''));
export function needsMarked(root, files) {
  return files.filter((file) => {
    try { return NEEDS_MARK.test(readFileSync(path.join(root, file), 'utf8')); } catch { return false; }
  });
}

const SNAPSHOT_IDENTITY = {
  GIT_AUTHOR_NAME: 'whimwren-targeted-tests', GIT_AUTHOR_EMAIL: 'whimwren-targeted-tests@users.noreply.github.com',
  GIT_COMMITTER_NAME: 'whimwren-targeted-tests', GIT_COMMITTER_EMAIL: 'whimwren-targeted-tests@users.noreply.github.com',
};

// 工作树快照：拷一份索引作临时索引，add -A、write-tree、commit-tree -p HEAD。和发起节点上的 --run-files 一样以工作树字节
// 为准（暂存、未暂存、未忽略的新文件），被忽略的不进；调用者的 HEAD、索引、分支都不动。
export function snapshotCommit(root, { env = process.env } = {}) {
  const git = (args, extra = {}) => {
    const run = spawnSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true, env: { ...env, ...extra } });
    if (run.status !== 0) throw new Error(`git ${args[0]} 退出 ${run.status ?? run.error?.message}：${oneLine(run.stderr)}`);
    return run.stdout.trim();
  };
  const head = git(['rev-parse', 'HEAD']);
  const index = path.resolve(root, git(['rev-parse', '--git-path', 'index']));
  const temp = path.join(os.tmpdir(), `whimwren-test-index-${randomUUID()}`);
  try {
    if (existsSync(index)) copyFileSync(index, temp);
    const own = { GIT_INDEX_FILE: temp };
    git(['add', '-A'], own);
    const tree = git(['write-tree'], own);
    const sha = git(['commit-tree', tree, '-p', head, '-m', `whimwren-test snapshot of the working tree on ${head}`], SNAPSHOT_IDENTITY);
    return { sha, head, tree };
  } finally {
    rmSync(temp, { force: true });
  }
}

// 远端作业里谁开跑了：已有 runner、在跑或已跑完，按开跑时间、再按作业号。一次只派一处，没被选中的那个作业是跳过的，没有 runner。
export function firstStarted(jobs) {
  const started = (jobs ?? []).filter((job) => job.runner_name && (job.status === 'in_progress' || job.status === 'completed'));
  started.sort((a, b) => String(a.started_at).localeCompare(String(b.started_at)) || a.id - b.id);
  return started[0] ?? null;
}

// 作业日志：去掉每行的时间戳，取 BEGIN 与 EXIT 两行之间原样打印；退出码取最后一个 EXIT 行，读不到为 null。
export function remoteResult(text) {
  const lines = String(text ?? '').split(/\r?\n/).map((line) => line.replace(/^\uFEFF?\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z ?/, ''));
  const exit = new RegExp(`^${EXIT_MARKER} (\\d+)$`);
  let end = -1;
  for (let index = lines.length - 1; index >= 0; index--) if (exit.test(lines[index])) { end = index; break; }
  const begin = lines.lastIndexOf(BEGIN_MARKER, end < 0 ? lines.length : end);
  const body = lines.slice(begin + 1, end < 0 ? lines.length : end).filter((line) => line !== '');
  return { lines: body, status: end < 0 ? null : Number(exit.exec(lines[end])[1]) };
}

// 发起节点自己的 runner：节点登记里按主机名找到那台节点，取它登记的全部 runner 名。没登记的主机为空。
export function ownRunnersOf(hostname, profiles) {
  const host = (profiles?.hosts ?? []).find((each) => String(each.hostname).toLowerCase() === String(hostname).toLowerCase() && each.state !== 'retired');
  if (!host) return [];
  return [host.windows_runner, host.linux_runner, ...(host.additional_linux_runners ?? [])].filter(Boolean).map((each) => each.name);
}

// “被接走、没有排队”的读法：排队中和进行中的运行（进行中的运行也会有还在排的作业）各自的作业里状态为 queued 的。
// 定向测试工作流自己的运行不算：七项、准入、列车一拍先于定向测试，定向测试之间不互相让。读不全返回 null（不当成“没有”）。
export async function queuedJobsElsewhere(api) {
  return queuedJobsElsewhereAllocated(api, { repository: REPOSITORY, exceptPaths: [WORKFLOW_PATH] });
}

// 节点作业里的自查（规划 12.2 末条）：自己的标签取本次运行里落在本 runner 上的那个作业所要的那一组；
// 别的工作流有作业排着、所要标签全在其中，就该让。读不到返回 null：不因为一次读失败自停。
export async function queuedOntoThisJob({ api, runId, runnerName }) {
  const mine = await api(`repos/${REPOSITORY}/actions/runs/${runId}/jobs?per_page=100`);
  const job = (mine?.jobs ?? []).find((each) => each.runner_name === runnerName);
  if (!job) return null;
  const queued = await queuedJobsElsewhere(api);
  if (!queued) return null;
  const waiting = jobsQueuedFor(queued, job.labels);
  return waiting.length ? `${waiting.length} 个作业排到同一组标签` : null;
}

// 作业里没有 gh 可依赖：用作业的只读令牌直接读 API。缺令牌或缺运行信息就不自查。
export function jobQueueReader({ token, env = process.env, request = globalThis.fetch } = {}) {
  if (!token || !env.GITHUB_RUN_ID || !env.RUNNER_NAME) return async () => null;
  const base = env.GITHUB_API_URL || 'https://api.github.com';
  const api = async (route) => {
    try {
      const response = await request(`${base}/${route}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' } });
      return response.ok ? await response.json() : null;
    } catch {
      return null;
    }
  };
  return () => queuedOntoThisJob({ api, runId: env.GITHUB_RUN_ID, runnerName: env.RUNNER_NAME });
}

// 派出去的那一处。节点那一路的测试直接构造它（入口在第 8、9 步之前不派节点）。
export class RemoteRun {
  constructor({ id, url, sha, base, target, gh, git, log, mustYield }) {
    Object.assign(this, { id, url, sha, base, target, gh, git, log, mustYield });
    this.finished = false;
  }

  async jobs() {
    const read = await this.gh(['api', `repos/${REPOSITORY}/actions/runs/${this.id}/jobs?per_page=100`]);
    if (read.status !== 0) return null;
    try { return JSON.parse(read.stdout).jobs ?? []; } catch { return null; }
  }

  // { job }：作业开跑了；{}：还在排或读不到。
  async started() {
    const job = firstStarted(await this.jobs());
    return job ? { job } : {};
  }

  async cancel() {
    await this.gh(['run', 'cancel', String(this.id), '-R', REPOSITORY]);
  }

  async deleteRef() {
    await this.git(['push', REPOSITORY_URL, '--delete', `${REF_PREFIX}${this.sha}`]);
  }

  // 收尾（含失败、被撤、让出）：取消运行（GitHub 自己的取消，runner 负责结束整棵进程树），删掉自己的 ref。
  async finish() {
    if (this.finished) return;
    this.finished = true;
    await this.cancel();
    await this.deleteRef();
  }

  announce(job) {
    const where = this.target === HOSTED ? 'GitHub 托管机 windows-2025' : '节点 runner';
    this.log(`run-files 在 ${job.runner_name}（${where}）开跑：${job.html_url ?? this.url}，快照 ${this.sha}，基准 ${this.base}`);
  }

  // 跑完的作业的日志：{ lines, status }（remoteResult）。先读后判：以中断码退出的是让出，不打印。
  async result(job) {
    const logs = await this.gh(['api', `repos/${REPOSITORY}/actions/jobs/${job.id}/logs`]);
    return remoteResult(logs.status === 0 ? logs.stdout : '');
  }

  // 按发起节点的格式打印它的输出，退出码取日志末行。
  report(job, { lines, status }) {
    for (const line of lines) this.log(line);
    // 结论以作业的 conclusion 为准：success 即成功；退出码读不到只在作业没有终态时才算未知。
    if (job.conclusion === 'success') {
      this.log(`run-files 远端（${job.runner_name}）成功 —— 定向结果，不是套件结论`);
      return 0;
    }
    if (status === null) {
      this.log(`run-files 远端作业 ${job.id} 结束（${job.conclusion}），日志里读不到退出码，退出 2：${job.html_url ?? this.url}`);
      return 2;
    }
    this.log(`run-files 远端（${job.runner_name}）退出 ${status} —— 定向结果，不是套件结论`);
    return status;
  }
}

const parsed = (read) => {
  if (read.status !== 0) return null;
  try { return JSON.parse(read.stdout); } catch { return null; }
};
const snapshotOf = (run) => /(?:^|[^0-9a-f])([0-9a-f]{40})(?![0-9a-f])/.exec(String(run.display_title ?? ''))?.[1] ?? null;

// 清旧（顺手，出错不做）：
// - 引用：有运行且运行都已结束的删；没有运行、推上来已超过一个派发窗口的也删（推它的入口早已放弃找运行，或中途退出）；
//   刚推的、运行没结束的、读不到推送时间的不动。推送时间取仓库活动里这条引用的 branch_creation。
// - 运行：引用已经没了、还没结束的撤（派发后找不到运行时，入口放弃之后才冒出来的那种）。
// 先读运行再读引用：读引用时已有的运行，它的引用一定已经推上去了（先推后派），不会被误当成“引用已没了”。
export async function cleanupStale({ gh, git, now = Date.now }) {
  const runs = parsed(await gh(['api', `repos/${REPOSITORY}/actions/workflows/${WORKFLOW}/runs?per_page=100`]))?.workflow_runs;
  if (!Array.isArray(runs)) return;
  const listed = await git(['ls-remote', REPOSITORY_URL, `${REF_PREFIX}*`, `${LEGACY_REF_PREFIX}*`]);
  if (listed.status !== 0) return;
  const refs = listed.stdout.split(/\r?\n/).map((line) => line.split('\t'))
    .filter(([sha, ref]) => SHA.test(sha ?? '') && (ref === `${REF_PREFIX}${sha}` || ref === `${LEGACY_REF_PREFIX}${sha}`))
    .map(([sha, ref]) => ({ sha, ref }));
  const stale = [];
  for (const { sha, ref } of refs) {
    const mine = runs.filter((run) => snapshotOf(run) === sha);
    if (mine.length > 0) {
      if (mine.every((run) => run.status === 'completed')) stale.push(ref);
      continue;
    }
    const activity = parsed(await gh(['api', `repos/${REPOSITORY}/activity?ref=${ref}&activity_type=branch_creation&per_page=1`]));
    const pushedAt = Date.parse(Array.isArray(activity) ? activity[0]?.timestamp : undefined);
    if (Number.isFinite(pushedAt) && now() - pushedAt > DISPATCH_WINDOW_MS) stale.push(ref);
  }
  if (stale.length) await git(['push', REPOSITORY_URL, '--delete', ...stale]);
  const live = new Set(refs.map(({ sha }) => sha));
  for (const run of runs) {
    const sha = snapshotOf(run);
    if (sha && run.status !== 'completed' && !live.has(sha)) await gh(['run', 'cancel', String(run.id), '-R', REPOSITORY]);
  }
}

// 发起节点第一次被挡时调用：向 allocation.mjs 要去向，只派一处。返回派出去的那个运行；
// 不满足前置就打一行原因、返回 null（只等发起节点）。
// 私有仓库的去向是别的节点的 runner，要凭定向测试准入（规划第 8、9 步：服务端签发、常驻收件箱）；到位之前一律未溢出，
// 不读 runner、不打快照、不推，工作流里也没有节点作业。
export async function startRemote({ root, suite, files, base, env = process.env, log = console.log, run = runCommand,
  preflight = pushPreflight, snapshot = snapshotCommit, nonce = randomUUID(), sleep = delay } = {}) {
  const skip = (reason) => {
    log(`run-files 未溢出：${reason}；只等发起节点`);
    return null;
  };
  // 远端是 Windows，入口在那里也不装应用依赖（远端跳过 linkSuiteDependencies）：平台不含 win32 或要应用依赖的套件派出去必红。
  if (!suitePlatforms(suite).includes('win32')) return skip(`套件 ${suite} 不在 Windows 上跑（平台 ${suitePlatforms(suite).join(', ')}），远端是 Windows`);
  if (NEEDS_APP_DEPENDENCIES.has(suite)) return skip(`套件 ${suite} 要装应用依赖，远端不装`);
  const marked = needsMarked(root, files);
  if (marked.length) return skip(`点名文件带 [needs: 标记（${marked.join(', ')}），缺能力的用例只在发起节点跑`);
  if (!SHA.test(String(base))) return skip(`基准不是 40 位提交号（${base}）`);
  const gh = (args) => run('gh', args, { cwd: root, env });
  const git = (args) => run('git', args, { cwd: root, env });
  const api = async (route) => {
    const read = await gh(['api', route]);
    if (read.status !== 0) return null;
    try { return JSON.parse(read.stdout); } catch { return null; }
  };
  // 可见性读不到按公开（规划第 2 节）。
  const seen = await gh(['api', `repos/${REPOSITORY}`, '--jq', '.visibility']);
  const visibility = seen.status === 0 ? String(seen.stdout).trim() : undefined;
  // 工作流不在默认分支上（合入之前）或已停用：派不出去，也就不推快照。
  const workflow = await gh(['api', `repos/${REPOSITORY}/actions/workflows/${WORKFLOW}`, '--jq', '.state']);
  if (workflow.status !== 0 && /HTTP 404/.test(workflow.stderr)) return skip(`${WORKFLOW} 不在默认分支上`);
  if (workflow.status !== 0) return skip(`gh 不可用（${oneLine(workflow.stderr) || `退出 ${workflow.status}`}）`);
  if (String(workflow.stdout).trim() !== 'active') return skip(`${WORKFLOW} 未启用（${oneLine(workflow.stdout)}）`);
  const queued = await queuedJobsElsewhere(api);
  if (!queued) return skip('读不出排队中的作业');
  const hostedWaiting = hostedJobsQueued(queued).length;
  const { overflow, reason } = targetedOverflow({ visibility, hostedQueued: hostedWaiting > 0 });
  if (!overflow) return skip(hostedWaiting ? `托管机有 ${hostedWaiting} 个作业在排队，不挤占必需检查` : reason);
  if (overflow === NODE) return skip('私有仓库溢出到别的节点 runner 要等定向测试准入（规划第 8、9 步）到位，暂不派');
  try { await cleanupStale({ gh, git }); } catch { /* 清旧 ref 是顺手，出错不做 */ }
  let snap;
  try { snap = snapshot(root, { env }); } catch (error) { return skip(`打快照失败（${oneLine(error.message)}）`); }
  const { refused, errors } = await preflight(root, `${base}..${snap.sha}`, { env });
  if (refused.length || errors.length) return skip(`推送前检查未过（${[...refused, ...errors].map(oneLine).join('；')}）`);
  const pushed = await git(['push', REPOSITORY_URL, refspecFor(snap.sha)]);
  if (pushed.status !== 0) return skip(`推送快照失败（${oneLine(pushed.stderr)}）`);
  const mustYield = async () => {
    const now = await queuedJobsElsewhere(api);
    if (!now) return null; // 读不到不撤：一次读失败不当成“七项来了”
    const count = hostedJobsQueued(now).length;
    return count ? `托管机有 ${count} 个作业在排队` : null;
  };
  const remote = new RemoteRun({ id: null, url: null, sha: snap.sha, base, target: overflow, gh, git, log, mustYield });
  const dispatched = await gh(['workflow', 'run', WORKFLOW, '-R', REPOSITORY, '--ref', 'main',
    '-f', `sha=${snap.sha}`, '-f', `base=${base}`, '-f', `suite=${suite}`, '-f', `files=${files.join(' ')}`, '-f', `nonce=${nonce}`,
    '-f', `target=${overflow}`]);
  if (dispatched.status !== 0) {
    await remote.deleteRef();
    return skip(`派发 ${WORKFLOW} 失败（${oneLine(dispatched.stderr)}）`);
  }
  for (let attempt = 0; attempt < FIND_RUN_TRIES && remote.id === null; attempt++) {
    if (attempt > 0) await sleep(FIND_RUN_MS);
    const read = await gh(['api', `repos/${REPOSITORY}/actions/workflows/${WORKFLOW}/runs?event=workflow_dispatch&per_page=20`]);
    if (read.status !== 0) continue;
    let found;
    try { found = (JSON.parse(read.stdout).workflow_runs ?? []).find((each) => String(each.display_title ?? '').includes(nonce)); } catch { continue; }
    if (found) Object.assign(remote, { id: found.id, url: found.html_url });
  }
  if (remote.id === null) {
    await remote.deleteRef();
    // GitHub 建运行有延迟，可能放弃找之后才出现：删掉引用后再看一眼，带这次 nonce 的撤掉；
    // 再晚才冒出来的，由下一次 cleanupStale 按“引用已没了、还没结束”撤。
    const late = parsed(await gh(['api', `repos/${REPOSITORY}/actions/workflows/${WORKFLOW}/runs?event=workflow_dispatch&per_page=20`]));
    for (const each of late?.workflow_runs ?? []) {
      if (String(each.display_title ?? '').includes(nonce)) await gh(['run', 'cancel', String(each.id), '-R', REPOSITORY]);
    }
    return skip(`派发后找不到带 ${nonce} 的运行`);
  }
  log(`run-files 发起节点没批下，已派一处（GitHub 托管机 windows-2025）：${remote.url}，快照 ${snap.sha}，基准 ${base}`);
  return remote;
}

// 发起节点的票据与溢出的那一处。runLocal(signal, { onBlocked, claim })：signal 撤票据；onBlocked 在票据被挡时调用
// （只认第一次）；claim 在票据批下、开跑之前调用（异步）。start() 就是 startRemote：第一次被挡才调，让出后至多再调一次。
// 返回退出码：谁跑完取谁的。
export async function runWithOverflow({ runLocal, start, log = console.log, pollMs = POLL_MS, sleep = delay } = {}) {
  const local = new AbortController();
  let remote = null; // 派出去、还作数的那一处
  let running = null; // 它已经开跑的作业
  let starting = null; // 最近一次派发
  let localWon = false;
  let remoteWon = false;
  let localEnded = false;
  let respilled = false;
  const drop = async () => {
    const gone = remote;
    remote = null;
    running = null;
    if (gone) await gone.finish();
  };
  // 让出（有作业排到它的标签上，或远端以中断码退出）：撤掉；节点 runner 让出后还有别的节点的空闲 runner 就改派一次，
  // 票据一直在排，不用重新排。
  const yieldRemote = async (current, reason) => {
    const again = current.target === NODE && !respilled;
    log(`run-files 撤回远端运行：${reason}${again ? '' : '；只等发起节点'}`);
    await drop();
    if (again && !localWon && !localEnded) {
      respilled = true;
      begin();
    }
  };
  const begin = () => {
    starting = (async () => {
      let found = null;
      try { found = await start(); } catch (error) { log(`run-files 未溢出：${oneLine(error.message)}；只等发起节点`); }
      if (!found) return;
      // 派发途中发起节点已经批下（或已结束）：派完即撤，不留运行、不留 ref。
      if (localWon || localEnded) await found.finish();
      else remote = found;
    })();
  };
  const takeRemote = () => {
    remoteWon = true;
    local.abort();
  };
  const onBlocked = () => {
    if (!starting && !localWon && !localEnded) begin();
  };
  const claim = async () => {
    if (remoteWon) return;
    const current = remote;
    if (current?.target === HOSTED && !running) {
      // 两次轮询之间托管作业可能已经开跑：批下这一刻复查，先开跑的赢。
      const seen = await current.started();
      if (remoteWon) return;
      if (seen.job && remote === current) {
        running = seen.job;
        current.announce(seen.job);
        takeRemote();
        return;
      }
    }
    localWon = true;
    if (remote) {
      log('run-files 发起节点先批下，撤掉远端运行');
      await drop();
    }
  };
  const settled = Promise.resolve().then(() => runLocal(local.signal, { onBlocked, claim }))
    .then((status) => ({ status }), (error) => ({ error }))
    .then((result) => { localEnded = true; return result; });
  const pause = () => (localEnded ? sleep(pollMs) : Promise.race([settled, sleep(pollMs)]));
  for (;;) {
    if (localEnded && !remoteWon) break;
    const current = remote;
    if (!current) {
      await pause();
      continue;
    }
    const jobs = await current.jobs();
    if (remote !== current) continue;
    if (jobs) {
      const job = running ? jobs.find((each) => each.id === running.id) ?? running : firstStarted(jobs);
      if (job && !running) {
        current.announce(job);
        // 托管作业开跑就撤票据（开跑的不杀）；节点作业随时可能要让给七项，票据照旧排着。
        if (current.target === HOSTED) takeRemote();
      }
      running = job;
      if (running?.status === 'completed') {
        const result = await current.result(running);
        if (remote !== current) continue;
        // 远端入口在目标节点批不下或自停都以票据的中断码退出：那是让出，不是结果；发起节点的票据还在排就不撤。
        if (result.status === LOCAL_INTERRUPTED_EXIT && !remoteWon) {
          await yieldRemote(current, `远端以 ${LOCAL_INTERRUPTED_EXIT} 退出（目标节点批不下或自停），算让出`);
          continue;
        }
        takeRemote();
        await settled; // 票据撤完（返回 130）再报远端结果
        try { return current.report(running, result); } finally { await drop(); }
      }
      if (!running && jobs.length > 0 && jobs.every((each) => each.status === 'completed')) {
        const refused = current.target === HOSTED && jobs.some(neverPickedUp);
        log(`run-files ${refused ? '托管未接（作业没被机器接走就结束）' : '远端运行没有作业开跑就结束了'}；只等发起节点`);
        await drop();
        continue;
      }
    }
    if (!(current.target === HOSTED && running)) {
      const reason = await current.mustYield();
      if (remote !== current) continue;
      if (reason) {
        await yieldRemote(current, reason);
        continue;
      }
    }
    await pause();
  }
  const result = await settled;
  if (starting) await starting;
  await drop();
  if (result.error) throw result.error;
  return result.status;
}

// 节点作业里的入口（规划 12.2 末条、12.3 第 4 条）：经同一个节点放行函数进场。当场批不下就撤票据退出，不占着 runner 等；
// 跑的过程中每个轮询间隔自查一次 queued()，有别的作业排到同一组标签就自停（发起入口不在时没人替它撤）。
// runLocal(signal, { onBlocked })；返回它的退出码（被撤时是票据的中断码，非 0）。
export async function runOnTargetNode({ runLocal, queued, log = console.log, pollMs = POLL_MS, sleep = delay } = {}) {
  const stop = new AbortController();
  let ended = false;
  const onBlocked = (message) => {
    if (stop.signal.aborted) return;
    log(`run-files 目标节点没余量（${oneLine(message)}），不占着 runner 等`);
    stop.abort();
  };
  const settled = Promise.resolve().then(() => runLocal(stop.signal, { onBlocked }))
    .then((status) => ({ status }), (error) => ({ error }))
    .then((result) => { ended = true; return result; });
  while (!ended && !stop.signal.aborted) {
    await Promise.race([settled, sleep(pollMs)]);
    if (ended || stop.signal.aborted) break;
    let reason = null;
    try { reason = await queued(); } catch { /* 读不到不自停 */ }
    if (reason && !ended) {
      log(`run-files 自停：${reason}，把 runner 让出来`);
      stop.abort();
    }
  }
  const result = await settled;
  if (result.error) throw result.error;
  return result.status;
}
