#!/usr/bin/env node
// 重套件工作流的首个作业 place（丁′，PLAN-cicd-endstate-v3-20261130 1.4、2.2；PLAN-s6v3-ding-followup-20261130 第 2 条）：
// 用从 main 检出的这一份代码判定两件事并写进作业输出，后面的作业只读输出，不自己再判：
//   run：这次推送该不该真跑。main 推送，或列车登录名单（scripts/ci/whimwren-tree-reuse.mjs 的 TRAIN_LOGINS）里的 bot 推
//        clued-train/staging 或 clued-train/staging-hosted 的 S（改名窗口内也认 whimwren-train/staging 与
//        whimwren-train/staging-hosted）。其余一律不跑，作业带 -skipped 名字，必需检查保持缺失（失败即关）。
//   linux、linux_docker、windows：各组作业的 runs-on（JSON），由 scripts/ci/allocation.mjs 的表给出，只看两样，都在事件里：
//        仓库可见性（公开 → 托管机；私有 → 节点 runner）与引用（clued-train/staging-hosted 或 whimwren-train/staging-hosted → 托管机）。
// place 不联网、不读 runner 列表：“私有且没有在线合格节点 runner → 重套件托管兜底”由列车一拍在推 S 之前判，
// 判定的结果是它把 S 推到哪个暂存引用（staging-hosted 即托管）。place 自己的 runs-on 在工作流里按同样两样写死。
// C2（任务 a4980576，PLAN-s6v3-ding-followup-20261130 第 3 节）：main 推送时再问 whimwren-tree-reuse.mjs 的 evaluateStagingRun——
// 这个提交在暂存引用上已有本工作流由列车名单里的 bot 推送、必需名字都成功的运行，就输出 run=false，不再重跑；
// 证明不了（含任何读失败）照跑。日志打一行原因码。
// K9：暂存推送也问——S 的树等于另一次暂存运行（本工作流、列车 bot 推、必需名字各恰好成功一次、无 -skipped）的树就复用：输出 run=false、
// reuse=true、reuse_source=<来源运行 id>/<第几次尝试>，重作业跳过，<id>-verdict 作业见 reuse 判绿。读运行用作业令牌（GITHUB_TOKEN，actions: read）。
import fs from 'node:fs';
import { requiredRunsOn } from './allocation.mjs';
import { evaluateStagingRun, TRAIN_LOGINS } from './whimwren-tree-reuse.mjs';

// Rename window (B7-1b): the old clued-train/* refs and the new whimwren-train/* refs are both recognized, by explicit
// enumeration (no prefix match, so staging.tmp and other suffixes are refused).
const STAGING_REF = 'refs/heads/clued-train/staging';
const STAGING_HOSTED_REF = 'refs/heads/clued-train/staging-hosted';
const STAGING_REFS = Object.freeze([STAGING_REF, STAGING_HOSTED_REF,
  'refs/heads/whimwren-train/staging', 'refs/heads/whimwren-train/staging-hosted']);
const STAGING_HOSTED_REFS = Object.freeze([STAGING_HOSTED_REF, 'refs/heads/whimwren-train/staging-hosted']);
const isPublic = (visibility) => visibility === 'public' || visibility === undefined || visibility === null || visibility === '';

export function eligible({ event, ref, actor, defaultBranch = 'main' } = {}) {
  if (event !== 'push') return false;
  if (ref === `refs/heads/${defaultBranch || 'main'}`) return true;
  return STAGING_REFS.includes(ref) && TRAIN_LOGINS.includes(actor);
}

export function placeOutputs({ event, ref, actor, visibility, defaultBranch } = {}) {
  const run = eligible({ event, ref, actor, defaultBranch });
  const hosted = STAGING_HOSTED_REFS.includes(ref);
  const runsOn = requiredRunsOn({ visibility, hosted });
  const reason = isPublic(visibility) ? '仓库公开：托管机'
    : hosted ? '仓库私有、引用是暂存托管引用（clued-train/staging-hosted 或 whimwren-train/staging-hosted；列车一拍判定没有在线节点 runner）：托管机兜底'
      : '仓库私有：节点 runner';
  return { run, linux: JSON.stringify(runsOn.linux), linux_docker: JSON.stringify(runsOn.linux_docker),
    windows: JSON.stringify(runsOn.windows), reason };
}

export async function main(env = process.env, fetchImpl = fetch) {
  const payload = JSON.parse(fs.readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
  const out = placeOutputs({ event: env.GITHUB_EVENT_NAME, ref: env.GITHUB_REF, actor: env.GITHUB_ACTOR,
    visibility: payload?.repository?.visibility, defaultBranch: payload?.repository?.default_branch });
  let reuse = false;
  let reuseSource = '';
  if (out.run && [`refs/heads/${payload?.repository?.default_branch || 'main'}`, ...STAGING_REFS].includes(env.GITHUB_REF)) {
    // 工作流文件名取自 GITHUB_WORKFLOW_REF（<owner>/<repo>/.github/workflows/<file>@<ref>）。
    const workflow = /^[\w.-]+\/[\w.-]+\/\.github\/workflows\/([^/@]+)@/.exec(env.GITHUB_WORKFLOW_REF ?? '')?.[1] ?? '';
    const reused = await evaluateStagingRun({ ...env, REUSE_WORKFLOW: workflow }, fetchImpl);
    out.run = reused.run_heavy !== false;
    console.log(`place: ${STAGING_REFS.includes(env.GITHUB_REF) ? '暂存' : 'main'} 推送按暂存运行判定：${reused.reason} ${out.run ? '照跑'
      : `不重跑（${reused.qualification}：提交 ${reused.source_sha} 在 ${reused.source_branch} 上的运行 ${reused.source_run_id} 第 ${reused.source_attempt} 次）`}`);
    // K9：暂存推送命中同树运行时 run=false，但必需检查名字仍由 <id>-verdict 作业给出并判绿（reuse=true），来源写在 reuse_source。
    // main 推送命中仍是 run=false、reuse=false：必需检查保持缺失，靠暂存运行（同一提交）的结果。
    if (!out.run && env.GITHUB_REF !== `refs/heads/${payload?.repository?.default_branch || 'main'}`) {
      reuse = true;
      reuseSource = `${reused.source_run_id}/${reused.source_attempt}`;
    }
  }
  out.reuse = String(reuse);
  out.reuse_source = reuseSource;
  const lines = ['run', 'reuse', 'reuse_source', 'linux', 'linux_docker', 'windows'].map((key) => `${key}=${out[key]}`);
  fs.appendFileSync(env.GITHUB_OUTPUT, `${lines.join('\n')}\n`);
  console.log(`place: run=${out.run}; ${out.reason}; linux=${out.linux}; linux_docker=${out.linux_docker}; windows=${out.windows}`);
}

if (import.meta.main) await main();
