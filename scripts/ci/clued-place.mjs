#!/usr/bin/env node
// 重套件工作流的首个作业 place（丁′，PLAN-cicd-endstate-v3-20261130 1.4、2.2；PLAN-s6v3-ding-followup-20261130 第 2 条）：
// 用从 main 检出的这一份代码判定两件事并写进作业输出，后面的作业只读输出，不自己再判：
//   run：这次推送该不该真跑。main 推送，或列车登录名单（scripts/ci/clued-tree-reuse.mjs 的 TRAIN_LOGINS）里的 bot 推
//        clued-train/staging 或 clued-train/staging-hosted 的 S。其余一律不跑，作业带 -skipped 名字，必需检查保持缺失（失败即关）。
//   linux、linux_docker、windows：各组作业的 runs-on（JSON），由 scripts/ci/allocation.mjs 的表给出，只看两样，都在事件里：
//        仓库可见性（公开 → 托管机；私有 → 节点 runner）与引用（clued-train/staging-hosted → 托管机）。
// place 不联网、不读 runner 列表：“私有且没有在线合格节点 runner → 重套件托管兜底”由列车一拍在推 S 之前判，
// 判定的结果是它把 S 推到哪个暂存引用（staging-hosted 即托管）。place 自己的 runs-on 在工作流里按同样两样写死。
// C2（任务 a4980576，PLAN-s6v3-ding-followup-20261130 第 3 节）：main 推送时再问 clued-tree-reuse.mjs 的 evaluateStagingRun——
// 这个提交在暂存引用上已有本工作流由列车名单里的 bot 推送、必需名字都成功的运行，就输出 run=false，不再重跑；
// 证明不了（含任何读失败）照跑。日志打一行原因码。暂存推送不问。读运行用作业令牌（GITHUB_TOKEN，actions: read）。
import fs from 'node:fs';
import { requiredRunsOn } from './allocation.mjs';
import { evaluateStagingRun, TRAIN_LOGINS } from './clued-tree-reuse.mjs';

const STAGING_REF = 'refs/heads/clued-train/staging';
const STAGING_HOSTED_REF = 'refs/heads/clued-train/staging-hosted';
const isPublic = (visibility) => visibility === 'public' || visibility === undefined || visibility === null || visibility === '';

export function eligible({ event, ref, actor, defaultBranch = 'main' } = {}) {
  if (event !== 'push') return false;
  if (ref === `refs/heads/${defaultBranch || 'main'}`) return true;
  return (ref === STAGING_REF || ref === STAGING_HOSTED_REF) && TRAIN_LOGINS.includes(actor);
}

export function placeOutputs({ event, ref, actor, visibility, defaultBranch } = {}) {
  const run = eligible({ event, ref, actor, defaultBranch });
  const hosted = ref === STAGING_HOSTED_REF;
  const runsOn = requiredRunsOn({ visibility, hosted });
  const reason = isPublic(visibility) ? '仓库公开：托管机'
    : hosted ? '仓库私有、引用是 clued-train/staging-hosted（列车一拍判定没有在线节点 runner）：托管机兜底'
      : '仓库私有：节点 runner';
  return { run, linux: JSON.stringify(runsOn.linux), linux_docker: JSON.stringify(runsOn.linux_docker),
    windows: JSON.stringify(runsOn.windows), reason };
}

export async function main(env = process.env, fetchImpl = fetch) {
  const payload = JSON.parse(fs.readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
  const out = placeOutputs({ event: env.GITHUB_EVENT_NAME, ref: env.GITHUB_REF, actor: env.GITHUB_ACTOR,
    visibility: payload?.repository?.visibility, defaultBranch: payload?.repository?.default_branch });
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
