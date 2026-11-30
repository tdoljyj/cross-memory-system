// 定向测试派到所有机器（任务 d54f6375，规划 D:/w/tmp/PLAN-agent-tests-all-machines-20261130.md §1、§3；DESK 11-30 追加：
// 同一次派发同时排 GitHub 托管机 windows-2025 与节点池）。入口不变：--run-files <套件> <文件...> --only-named 在 Windows 本机
// 走到 runTargetedFiles 时调这里。本机照常排槽位，同时把工作树快照推到 refs/heads/clued-test/<sha>，派一次
// clued-targeted-tests.yml；本机、托管作业、节点作业谁先开跑用谁，其余撤掉（本机撤票据，远端 gh run cancel）。
//
// 去重（DESK 本身就是节点）：一律“先开跑的赢”，不认机器名。节点作业落到 DESK 自己的 runner 上开跑，入口就撤本机票据，
// 同一份快照在 DESK 上只跑一处；本机先拿到槽位，入口就取消整个运行。工作流里每个作业第一步按同一规则判自己是不是
// 最先开跑的，不是就不跑测试。
//
// 辅助功能：任何一条前置不满足（点名文件带 [needs:、仓库有排队中的运行、gh 不可用、快照/推前检查/推送/派发失败），
// 打一行“托管未用：原因”，只走本机，出错只能“不做”。
import { spawn as spawnChild, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { HOST_CAPABILITIES, hostLacksSwitches } from './ci-required-selection.mjs';
import { preflight as pushPreflight } from './push-preflight.mjs';

export const REPOSITORY = 'tdoljyj/cross-memory-system';
export const REPOSITORY_URL = `https://github.com/${REPOSITORY}.git`;
export const WORKFLOW = 'clued-targeted-tests.yml';
export const REF_PREFIX = 'refs/heads/clued-test/';
// 只有 clued-targeted-tests.yml 设它（targeted-remote.test.mjs）：GITHUB_ACTIONS 下 --run-files 只在它在时放行。
export const REMOTE_VARIABLE = 'CLUED_CI_TARGETED_REMOTE';
// 工作流运行步骤打的两行（ASCII：PowerShell 5.1 的管道编码不吞它们）。
export const BEGIN_MARKER = 'clued-targeted-begin';
export const EXIT_MARKER = 'clued-targeted-exit';
// 和 gh run watch 同类的前台等待间隔；一个在等的入口每小时约 360 次 API 读。
export const POLL_MS = 10_000;
const FIND_RUN_TRIES = 30;
const FIND_RUN_MS = 2_000;
const SHA = /^[0-9a-f]{40}$/;

const oneLine = (text) => String(text ?? '').replace(/\s+/g, ' ').trim().slice(-300);

// 唯一的一种推送写法：<sha>:refs/heads/clued-test/<sha>，不 force。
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

// 带 [needs:<能力>] 的用例要的能力托管机不一定有（HOST_CAPABILITIES）：静态读点名文件，含这个标记就只走本机。
// 标记的模式就是托管机跳过它们的那一个（hostLacksSwitches 对全部登记能力）：注释里讲到 [needs:<能力>] 的文件照常派。
const NEEDS_MARK = new RegExp(hostLacksSwitches(Object.keys(HOST_CAPABILITIES))[0].replace(/^--test-skip-pattern=/, ''));
export function needsMarked(root, files) {
  return files.filter((file) => {
    try { return NEEDS_MARK.test(readFileSync(path.join(root, file), 'utf8')); } catch { return false; }
  });
}

const SNAPSHOT_IDENTITY = {
  GIT_AUTHOR_NAME: 'clued-targeted-tests', GIT_AUTHOR_EMAIL: 'clued-targeted-tests@users.noreply.github.com',
  GIT_COMMITTER_NAME: 'clued-targeted-tests', GIT_COMMITTER_EMAIL: 'clued-targeted-tests@users.noreply.github.com',
};

// 工作树快照：拷一份索引作临时索引，add -A、write-tree、commit-tree -p HEAD。和本机 --run-files 一样以工作树字节为准
// （暂存、未暂存、未忽略的新文件），被忽略的不进；调用者的 HEAD、索引、分支都不动。
export function snapshotCommit(root, { env = process.env } = {}) {
  const git = (args, extra = {}) => {
    const run = spawnSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true, env: { ...env, ...extra } });
    if (run.status !== 0) throw new Error(`git ${args[0]} 退出 ${run.status ?? run.error?.message}：${oneLine(run.stderr)}`);
    return run.stdout.trim();
  };
  const head = git(['rev-parse', 'HEAD']);
  const index = path.resolve(root, git(['rev-parse', '--git-path', 'index']));
  const temp = path.join(os.tmpdir(), `clued-test-index-${randomUUID()}`);
  try {
    if (existsSync(index)) copyFileSync(index, temp);
    const own = { GIT_INDEX_FILE: temp };
    git(['add', '-A'], own);
    const tree = git(['write-tree'], own);
    const sha = git(['commit-tree', tree, '-p', head, '-m', `clued-test snapshot of the working tree on ${head}`], SNAPSHOT_IDENTITY);
    return { sha, head, tree };
  } finally {
    rmSync(temp, { force: true });
  }
}

// 远端作业里谁最先开跑：已有 runner、在跑或已跑完，按开跑时间、再按作业号。工作流第一步用的是同一规则。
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

class RemoteRun {
  constructor({ id, url, sha, base, gh, git, log, pollMs, sleep }) {
    Object.assign(this, { id, url, sha, base, gh, git, log, pollMs, sleep });
    this.finished = false;
  }

  async jobs() {
    const read = await this.gh(['api', `repos/${REPOSITORY}/actions/runs/${this.id}/jobs?per_page=100`]);
    if (read.status !== 0) return null;
    try { return JSON.parse(read.stdout).jobs ?? []; } catch { return null; }
  }

  // { job }：有作业开跑了；{ dead: true }：作业全结束却没有一个开跑过（被取消、起不来）；{}：还在排。
  async started() {
    const jobs = await this.jobs();
    if (!jobs) return {};
    const job = firstStarted(jobs);
    if (job) return { job };
    return jobs.length > 0 && jobs.every((each) => each.status === 'completed') ? { dead: true } : {};
  }

  async cancel() {
    await this.gh(['run', 'cancel', String(this.id), '-R', REPOSITORY]);
  }

  async deleteRef() {
    await this.git(['push', REPOSITORY_URL, '--delete', `${REF_PREFIX}${this.sha}`]);
  }

  // 收尾（含失败、超时、被撤）：取消运行（排着没开跑的那个作业随之撤掉），删掉自己的 ref。
  async finish() {
    if (this.finished) return;
    this.finished = true;
    await this.cancel();
    await this.deleteRef();
  }

  async follow(job) {
    const where = (job.labels ?? []).includes('self-hosted') ? '节点池' : 'GitHub 托管机 windows-2025';
    this.log(`run-files 在 ${job.runner_name}（${where}）开跑：${job.html_url ?? this.url}，快照 ${this.sha}，基准 ${this.base}`);
    let state = job;
    while (state.status !== 'completed') {
      await this.sleep(this.pollMs);
      const read = await this.gh(['api', `repos/${REPOSITORY}/actions/jobs/${job.id}`]);
      if (read.status !== 0) continue;
      try { state = JSON.parse(read.stdout); } catch { /* 下一轮再读 */ }
    }
    const logs = await this.gh(['api', `repos/${REPOSITORY}/actions/jobs/${job.id}/logs`]);
    const { lines, status } = remoteResult(logs.status === 0 ? logs.stdout : '');
    for (const line of lines) this.log(line);
    if (status === null) {
      this.log(`run-files 远端作业 ${job.id} 结束（${state.conclusion}），日志里读不到退出码，退出 2：${job.html_url ?? this.url}`);
      return 2;
    }
    this.log(`run-files 远端（${job.runner_name}）退出 ${status} —— 定向结果，不是套件结论`);
    return status;
  }

  // runLocal(signal, claim)：signal 撤本机票据；claim 在本机槽位批下、开跑之前调用（异步）。
  async race(runLocal) {
    const local = new AbortController();
    let winner = null;
    let dead = false;
    const take = (job) => {
      winner = { job };
      local.abort();
    };
    const claim = async () => {
      if (winner) return;
      const seen = dead ? {} : await this.started();
      if (winner) return;
      if (seen.job) return take(seen.job);
      winner = 'local';
      this.log('run-files 本机先拿到槽位，撤掉远端运行');
      await this.finish();
    };
    let localEnded;
    const localDone = new Promise((resolve) => { localEnded = resolve; });
    Promise.resolve().then(() => runLocal(local.signal, claim)).then(
      (status) => localEnded({ status }), (error) => localEnded({ error }));
    const settled = localDone.then((result) => {
      if (!winner) winner = 'local';
      return result;
    });
    while (!winner && !dead) {
      const seen = await this.started();
      if (winner) break;
      if (seen.job) { take(seen.job); break; }
      if (seen.dead) {
        dead = true;
        this.log('run-files 远端运行没有作业开跑就结束了，只等本机');
        break;
      }
      await Promise.race([this.sleep(this.pollMs), settled]);
    }
    if (winner?.job) {
      await settled; // 本机票据撤完（返回 130）再看远端
      try { return await this.follow(winner.job); } finally { await this.finish(); }
    }
    const result = await settled;
    await this.finish();
    if (result.error) throw result.error;
    return result.status;
  }
}

async function cleanupStale({ gh, git }) {
  const listed = await git(['ls-remote', REPOSITORY_URL, `${REF_PREFIX}*`]);
  if (listed.status !== 0) return;
  const refs = listed.stdout.split(/\r?\n/).map((line) => line.split('\t'))
    .filter(([sha, ref]) => SHA.test(sha ?? '') && ref === `${REF_PREFIX}${sha}`).map(([sha, ref]) => ({ sha, ref }));
  if (refs.length === 0) return;
  const read = await gh(['api', `repos/${REPOSITORY}/actions/workflows/${WORKFLOW}/runs?per_page=100`]);
  if (read.status !== 0) return;
  let runs;
  try { runs = JSON.parse(read.stdout).workflow_runs ?? []; } catch { return; }
  // 只删“有运行、且它的运行都已结束”的：刚推上去还没派出的别人的 ref 不动。
  const stale = refs.filter(({ sha }) => {
    const mine = runs.filter((run) => String(run.display_title ?? '').includes(sha));
    return mine.length > 0 && mine.every((run) => run.status === 'completed');
  });
  if (stale.length) await git(['push', REPOSITORY_URL, '--delete', ...stale.map(({ ref }) => ref)]);
}

// 返回可竞速的远端运行；不满足前置就打一行原因、返回 null（只走本机）。
export async function startRemote({ root, suite, files, base, env = process.env, log = console.log, run = runCommand,
  preflight = pushPreflight, snapshot = snapshotCommit, nonce = randomUUID(), pollMs = POLL_MS, sleep = delay } = {}) {
  const skip = (reason) => {
    log(`run-files 托管未用：${reason}；只走本机`);
    return null;
  };
  const marked = needsMarked(root, files);
  if (marked.length) return skip(`点名文件带 [needs: 标记（${marked.join(', ')}），缺能力的用例只在本机跑`);
  if (!SHA.test(String(base))) return skip(`基准不是 40 位提交号（${base}）`);
  const gh = (args) => run('gh', args, { cwd: root, env });
  const git = (args) => run('git', args, { cwd: root, env });
  // 工作流不在默认分支上（合入之前）或已停用：派不出去，也就不推快照。
  const workflow = await gh(['api', `repos/${REPOSITORY}/actions/workflows/${WORKFLOW}`, '--jq', '.state']);
  if (workflow.status !== 0 && /HTTP 404|Not Found/i.test(workflow.stderr)) return skip(`${WORKFLOW} 不在默认分支上`);
  if (workflow.status !== 0) return skip(`gh 不可用（${oneLine(workflow.stderr) || `退出 ${workflow.status}`}）`);
  if (String(workflow.stdout).trim() !== 'active') return skip(`${WORKFLOW} 未启用（${oneLine(workflow.stdout)}）`);
  const queued = await gh(['api', `repos/${REPOSITORY}/actions/runs?status=queued&per_page=1`, '--jq', '.total_count']);
  if (queued.status !== 0) return skip(`gh 不可用（${oneLine(queued.stderr) || `退出 ${queued.status}`}）`);
  const count = Number(String(queued.stdout).trim());
  if (!Number.isInteger(count)) return skip(`读不出仓库排队中的运行数（${oneLine(queued.stdout)}）`);
  if (count > 0) return skip(`仓库有 ${count} 个排队中的运行，不挤占必需检查`);
  try { await cleanupStale({ gh, git }); } catch { /* 清旧 ref 是顺手，出错不做 */ }
  let snap;
  try { snap = snapshot(root, { env }); } catch (error) { return skip(`打快照失败（${oneLine(error.message)}）`); }
  const { refused, errors } = preflight(root, `${base}..${snap.sha}`, { env });
  if (refused.length || errors.length) return skip(`推送前检查未过（${[...refused, ...errors].map(oneLine).join('；')}）`);
  const pushed = await git(['push', REPOSITORY_URL, refspecFor(snap.sha)]);
  if (pushed.status !== 0) return skip(`推送快照失败（${oneLine(pushed.stderr)}）`);
  const remote = new RemoteRun({ id: null, url: null, sha: snap.sha, base, gh, git, log, pollMs, sleep });
  const dispatched = await gh(['workflow', 'run', WORKFLOW, '-R', REPOSITORY, '--ref', 'main',
    '-f', `sha=${snap.sha}`, '-f', `base=${base}`, '-f', `suite=${suite}`, '-f', `files=${files.join(' ')}`, '-f', `nonce=${nonce}`]);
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
    return skip(`派发后找不到带 ${nonce} 的运行`);
  }
  log(`run-files 已派 GitHub 托管机 windows-2025 与节点池：${remote.url}，快照 ${snap.sha}，基准 ${base}；谁先开跑用谁`);
  return remote;
}
