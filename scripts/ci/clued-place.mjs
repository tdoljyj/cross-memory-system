#!/usr/bin/env node
// 重套件工作流的首个作业 place（丁′，PLAN-cicd-endstate-v3-20261130 1.4、2.2）：在托管 slim 上，从 main 检出的这一份代码
// 判定两件事并写进作业输出，后面的作业只读输出，不自己再判：
//   run：这次推送该不该真跑。main 推送，或列车登录名单（scripts/ci/clued-tree-reuse.mjs 的 TRAIN_LOGINS）里的 bot 推
//        clued-train/staging 的 S。其余一律不跑，作业带 -skipped 名字，必需检查保持缺失（失败即关）。
//   linux、linux_docker、windows：各组作业的 runs-on（JSON），由 scripts/ci/allocation.mjs 的表按仓库可见性给出：
//        公开 → 托管机；私有 → 节点 runner；私有而没有在线合格的节点 runner → 托管机兜底。
// 可见性取事件载荷里的仓库对象，不读网络；只有私有时才读 runner 列表（要仓库 Administration 读权限：工作流传
// CLUED_RUNNERS_READ_TOKEN，与 clued-ci-health.yml 读 runner 快照的是同一个令牌；作业令牌读不到），读不到按表落节点。
// C2（任务 a4980576，PLAN-s6v3-ding-followup-20261130 第 3 节）：main 推送时再问 clued-tree-reuse.mjs 的 evaluateStagingRun——
// 这个提交在暂存引用上已有本工作流由列车名单里的 bot 推送、必需名字都成功的运行，就输出 run=false，不再重跑；
// 证明不了（含任何读失败）照跑。日志打一行原因码。暂存推送不问。读运行用作业令牌（GITHUB_TOKEN，actions: read）。
import fs from 'node:fs';
import { requiredRunsOn } from './allocation.mjs';
import { evaluateStagingRun, TRAIN_LOGINS } from './clued-tree-reuse.mjs';

const STAGING_REF = 'refs/heads/clued-train/staging';
const isPublic = (visibility) => visibility === 'public' || visibility === undefined || visibility === null || visibility === '';

export function eligible({ event, ref, actor, defaultBranch = 'main' } = {}) {
  if (event !== 'push') return false;
  if (ref === `refs/heads/${defaultBranch || 'main'}`) return true;
  return ref === STAGING_REF && TRAIN_LOGINS.includes(actor);
}

export function placeOutputs({ event, ref, actor, visibility, runners, defaultBranch } = {}) {
  const run = eligible({ event, ref, actor, defaultBranch });
  const runsOn = requiredRunsOn({ visibility, runners: isPublic(visibility) ? undefined : runners });
  const reason = isPublic(visibility) ? '仓库公开：托管机'
    : !Array.isArray(runners) ? '仓库私有：读不到 runner 列表，照表落节点 runner'
      : '仓库私有：各组有在线合格节点 runner 的落节点，没有的落托管机兜底';
  return { run, linux: JSON.stringify(runsOn.linux), linux_docker: JSON.stringify(runsOn.linux_docker),
    windows: JSON.stringify(runsOn.windows), reason };
}

// 仓库的自建 runner 列表；任何失败（权限、网络、残缺）都返回 null。
export async function readRunners({ repository, token, apiUrl = 'https://api.github.com', fetchImpl = fetch } = {}) {
  if (!repository || !token) return null;
  try {
    const runners = [];
    for (let page = 1; page <= 10; page += 1) {
      const response = await fetchImpl(`${apiUrl}/repos/${repository}/actions/runners?per_page=100&page=${page}`, {
        headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${token}`, 'x-github-api-version': '2022-11-28',
          'user-agent': 'clued-place' } });
      if (response.status !== 200) return null;
      const body = await response.json();
      if (!Array.isArray(body?.runners) || !Number.isSafeInteger(body.total_count)) return null;
      runners.push(...body.runners);
      if (runners.length >= body.total_count) return runners;
      if (body.runners.length === 0) return null;
    }
    return null;
  } catch {
    return null;
  }
}

export async function main(env = process.env, fetchImpl = fetch) {
  const payload = JSON.parse(fs.readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
  const visibility = payload?.repository?.visibility;
  const runners = isPublic(visibility) ? undefined
    : await readRunners({ repository: env.GITHUB_REPOSITORY, token: env.CLUED_RUNNERS_READ_TOKEN || env.GITHUB_TOKEN, apiUrl: env.GITHUB_API_URL, fetchImpl });
  const out = placeOutputs({ event: env.GITHUB_EVENT_NAME, ref: env.GITHUB_REF, actor: env.GITHUB_ACTOR, visibility, runners,
    defaultBranch: payload?.repository?.default_branch });
  if (out.run && env.GITHUB_REF === `refs/heads/${payload?.repository?.default_branch || 'main'}`) {
    // 工作流文件名取自 GITHUB_WORKFLOW_REF（<owner>/<repo>/.github/workflows/<file>@<ref>）。
    const workflow = /^[\w.-]+\/[\w.-]+\/\.github\/workflows\/([^/@]+)@/.exec(env.GITHUB_WORKFLOW_REF ?? '')?.[1] ?? '';
    const reuse = await evaluateStagingRun({ ...env, REUSE_WORKFLOW: workflow }, fetchImpl);
    out.run = reuse.run_heavy !== false;
    console.log(`place: main 推送按暂存运行判定：${reuse.reason} ${out.run ? '照跑'
      : `不重跑（同一提交在 ${reuse.source_branch} 上的运行 ${reuse.source_run_id} 第 ${reuse.source_attempt} 次）`}`);
  }
  const lines = ['run', 'linux', 'linux_docker', 'windows'].map((key) => `${key}=${out[key]}`);
  fs.appendFileSync(env.GITHUB_OUTPUT, `${lines.join('\n')}\n`);
  console.log(`place: run=${out.run}; ${out.reason}; linux=${out.linux}; linux_docker=${out.linux_docker}; windows=${out.windows}`);
}

if (import.meta.main) await main();
