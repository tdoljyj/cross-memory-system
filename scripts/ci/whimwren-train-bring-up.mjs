// 列车带起（PLAN-train-drift-automerge-20261203 §2 块 A；框架修订 17）：受保护文件漂移退回（FRONT_NEEDS_MAIN_MERGE）后，列车在同一拍
// 用执行者 App 把 main 合进该 PR 一次，并在合并提交上发 whimwren-main-merge 证明。之后全走现有链路：准入读到证明
// （whimwren-work-admission.mjs#mainMergeSource），把同一认领对旧 head 的授权沿一跳带到合并提交（carryMainMerge → 服务端
// work_claim_carry_main_merge_v1），Grant 对新 head 重新问门，通过即入队。这里不做任何授权动作，也不持有 Whimwren 凭据。
//
// 核心取自旧的车头带起（已删，任务 f44b11aa），不带它的 phaseGate、不选车头、不读
// 列车：调用方（whimwren-train-hosted.mjs）只对“本拍刚因受保护文件漂移退回成功”的成员调用一次。三步：
//   1. PUT update-branch，expected_head_sha = 退回时的 head（GitHub 自己合 main；冲突或 head 已变即拒）；
//   2. 读新 head：必须是 GitHub 做的合并提交（web-flow、签名已验证），父恰为 [旧 head, main]；
//   3. 以执行者 App 在新 head 上发 whimwren-main-merge（external_id 为 main-merge:1:<pr>:<旧 head>:<main>）。
// 任何一步不成立：不发证明，返回原因，不重试（成员保持今天的退回状态，由持有者合 main 推新提交）。从不抛：读写出错也是一条结论。
import { ADMISSION_APP_ID, MAIN_MERGE_CHECK, appJwt, mainMergeExternalId } from './whimwren-work-admission.mjs';
import { appRequest, renamedSetting } from './whimwren-managed-auto-merge.mjs';

export const BRING_UP_PERMISSIONS = Object.freeze({ contents: 'write', pull_requests: 'write', checks: 'write' });
// main 改过工作流文件时 update-branch 需要 workflows: write；安装上有才申请（每次读安装，Owner 授予或收回，令牌跟着变）。
const WORKFLOWS_PERMISSION = Object.freeze({ workflows: 'write' });
// update-branch 答 202 后异步合并；新 head 每隔这么久读一次，最多读这么多次（与旧的车头带起同值）。
export const HEAD_READ_EVERY_MS = 3_000;
export const HEAD_READS = 20;
const SHA = /^[0-9a-f]{40}$/;

// 读 App 安装、铸一枚只限本仓库的安装令牌；permissionsOf 从安装已有的权限得出本次申请的权限。
async function installationToken({ env, fetchImpl, now }, permissionsOf) {
  // Whimwren 改名 B4：先认 WHIMWREN_ADMISSION_APP_*（非空就用），没有再认旧的 CLUED_ADMISSION_APP_*。
  const appId = String(renamedSetting(env, 'ADMISSION_APP_ID') ?? '').trim(), key = String(renamedSetting(env, 'ADMISSION_APP_PRIVATE_KEY') ?? '').trim();
  if (!appId || !key) return { token: null, reason: '执行者 App 未配置（WHIMWREN_ADMISSION_APP_ID / WHIMWREN_ADMISSION_APP_PRIVATE_KEY）' };
  const jwt = appJwt(appId, key, Math.floor(now() / 1000));
  const installation = await appRequest(fetchImpl, env, 'GET', `/repos/${env.GITHUB_REPOSITORY}/installation`, jwt);
  if (installation.status !== 200 || !installation.body?.id) return { token: null, reason: `读 App 安装返回 HTTP ${installation.status}` };
  const permissions = permissionsOf(installation.body.permissions ?? {});
  const minted = await appRequest(fetchImpl, env, 'POST', `/app/installations/${installation.body.id}/access_tokens`, jwt,
    { repositories: [env.GITHUB_REPOSITORY.split('/')[1]], permissions });
  if (minted.status === 201 && minted.body?.token) return { token: minted.body.token, reason: null, permissions };
  return { token: null, permissions,
    reason: `执行者 App 取不到带 ${Object.entries(permissions).map(([k, v]) => `${k}: ${v}`).join('、')} 的令牌（HTTP ${minted.status}）` };
}

async function bringUpToken(args) {
  const { token, reason, permissions } = await installationToken(args,
    granted => granted.workflows === 'write' ? { ...BRING_UP_PERMISSIONS, ...WORKFLOWS_PERMISSION } : BRING_UP_PERMISSIONS);
  return { token, reason, workflows: permissions?.workflows === 'write' };
}

// -> { result, reason, pr, head_sha, merged_head_sha?, main_sha? }。result：merged（已合入并发了证明）；refused（update-branch 被拒：
// 冲突、head 已变、缺权限）；none（PR 已不是本仓库开着的非草稿 PR，或 head 已变）；skipped（取不到令牌）；unconfirmed（已受理但新
// head 没出现）；unattested（新 head 不是 GitHub 对 [旧 head, main] 的合并，或证明没发出去）；error（读写出错）。
export async function trainBringUp({ env, fetchImpl, pr, head, now = () => Date.now(), sleep = ms => new Promise(r => setTimeout(r, ms)) }) {
  const done = (result, reason, extra = {}) => ({ result, reason, pr: Number.isSafeInteger(pr) ? pr : null, head_sha: head ?? null, ...extra });
  try {
    const repository = env?.GITHUB_REPOSITORY;
    if (!Number.isSafeInteger(pr) || pr < 1 || !SHA.test(head ?? '') || typeof repository !== 'string' || !repository.includes('/'))
      return done('refused', '带起入参不全（PR 号、完整 head、仓库）');
    const { token, reason, workflows } = await bringUpToken({ env, fetchImpl, now });
    if (!token) return done('skipped', reason);
    const get = async route => {
      const reply = await appRequest(fetchImpl, env, 'GET', route, token);
      if (reply.status !== 200) throw new Error(`GET ${route.replace(`/repos/${repository}`, '')} 返回 HTTP ${reply.status}`);
      return reply.body;
    };
    const pull = await get(`/repos/${repository}/pulls/${pr}`);
    const main = pull?.base?.repo?.default_branch;
    if (pull?.state !== 'open' || pull.draft !== false || !main || pull.base?.ref !== main || pull.base?.repo?.full_name !== repository
      || pull.head?.repo?.full_name !== repository) return done('none', 'PR 已不是本仓库开着的、合入默认分支的非草稿 PR');
    if (pull.head.sha !== head) return done('none', `PR 的 head 已变为 ${String(pull.head.sha).slice(0, 12)}`);
    const tip = (await get(`/repos/${repository}/branches/${encodeURIComponent(main)}`))?.commit?.sha;
    if (!SHA.test(tip ?? '')) return done('error', `读不出 ${main} 的尖端`);
    const update = await appRequest(fetchImpl, env, 'PUT', `/repos/${repository}/pulls/${pr}/update-branch`, token, { expected_head_sha: head });
    // 422：合并冲突或 head 已变；403 且令牌不带 workflows: write：main 改了工作流文件而 App 的安装没有 workflows 权限。
    if (update.status !== 202) return done('refused', `update-branch 返回 HTTP ${update.status}：${String(update.body?.message ?? '').slice(0, 300)}`
      + (update.status === 403 && !workflows ? '（可能是 main 改了工作流文件且 App 无 workflows 权限）' : ''));
    let merged = null;
    for (let read = 0; read < HEAD_READS && !merged; read++) {
      await sleep(HEAD_READ_EVERY_MS);
      const current = await get(`/repos/${repository}/pulls/${pr}`);
      if (current?.head?.sha && current.head.sha !== head) merged = current.head.sha;
    }
    if (!SHA.test(merged ?? '')) return done('unconfirmed', 'update-branch 已受理，但新 head 没有出现');
    const commit = await get(`/repos/${repository}/commits/${merged}`);
    const parents = Array.isArray(commit?.parents) ? commit.parents.map(p => p?.sha) : [];
    const mainNow = (await get(`/repos/${repository}/branches/${encodeURIComponent(main)}`))?.commit?.sha;
    const wrong = [];
    if (commit?.sha !== merged || parents.length !== 2 || parents[0] !== head || ![tip, mainNow].includes(parents[1]))
      wrong.push(`父提交不是 [${head.slice(0, 12)}, ${main}]`);
    if (commit?.committer?.login !== 'web-flow' || commit?.commit?.verification?.verified !== true) wrong.push('不是 GitHub 签名的合并提交');
    if (wrong.length) return done('unattested', `新 head ${merged.slice(0, 12)} ${wrong.join('，')}；未发证明`, { merged_head_sha: merged });
    const check = await appRequest(fetchImpl, env, 'POST', `/repos/${repository}/check-runs`, token, {
      name: MAIN_MERGE_CHECK, head_sha: merged, status: 'completed', conclusion: 'success',
      external_id: mainMergeExternalId({ pr, from: head, main: parents[1] }),
      output: { title: `main ${parents[1].slice(0, 12)} merged into ${head.slice(0, 12)}`,
        summary: `The merge train sent ${head.slice(0, 12)} back: ${main} had changed a protected file this pull request changes. The clued-admission App `
          + `brought ${main} in (update-branch, GitHub's own merge); nothing else changed. The admission carries the holder's authorization of ${head} `
          + 'to this commit; the Owner Grant is asked again for this head.' } });
    if (check.status !== 201 || Number(check.body?.app?.id ?? ADMISSION_APP_ID) !== ADMISSION_APP_ID)
      return done('unattested', `新 head ${merged.slice(0, 12)} 上的证明没发出去（HTTP ${check.status}）`, { merged_head_sha: merged });
    return done('merged', `main ${parents[1].slice(0, 12)} 已合入 ${head.slice(0, 12)}，新 head ${merged.slice(0, 12)}`,
      { merged_head_sha: merged, main_sha: parents[1] });
  } catch (error) {
    return done('error', error instanceof Error ? error.message : String(error));
  }
}

// 结果通知（任务 86ff3f0b，D:/w/tmp/PLAN-86ff3f0b-train-card-20261226.md §2.6；框架修订 44）：已合入、已退队、上车门红的状态检查写成之后，
// 用执行者 App 在 PR 上发一条评论。检查是唯一依据，评论只是通知：读不出、发不出只记一行日志，从不抛、不重试。
export const COMMENT_PERMISSIONS = Object.freeze({ pull_requests: 'write' });
const COMMENT_TIMEOUT_MS = 10_000;
const COMMENT_PAGE = 100;
// 首行标记：同一 head 同一结果只发一次；退队按批分开（重新入队后再次退队要再通知）。
const resultMarker = ({ headSha, state, batchId }) =>
  `<!-- whimwren-train-result:v1 head=${headSha} state=${state} batch=${(state === 'released' && batchId) || 'none'} -->`;

export async function postTrainResults({ env, fetchImpl, notices, now = () => Date.now(), log = console.log }) {
  const skip = (notice, reason) => {
    try { log(JSON.stringify({ train_comment: 'skipped', pr: notice?.pr ?? null, reason: String(reason).slice(0, 300) })); }
    catch { /* 只是日志 */ }
  };
  const why = error => error instanceof Error ? error.message : String(error);
  const timed = (url, init) => fetchImpl(url, { ...init, signal: AbortSignal.timeout(COMMENT_TIMEOUT_MS) });
  let token = null, reason = null;
  try {
    ({ token, reason } = await installationToken({ env, fetchImpl: timed, now }, () => COMMENT_PERMISSIONS));
  } catch (error) { reason = why(error); }
  for (const notice of Array.isArray(notices) ? notices : []) {
    try {
      if (!token) { skip(notice, reason); continue; }
      const route = `/repos/${env.GITHUB_REPOSITORY}/issues/${notice.pr}/comments`, marker = resultMarker(notice);
      const listed = await appRequest(timed, env, 'GET', `${route}?per_page=${COMMENT_PAGE}`, token);
      // 读不出、或首页已满（看不全就认不准发没发过）都不发。
      if (listed.status !== 200 || !Array.isArray(listed.body)) { skip(notice, `读评论返回 HTTP ${listed.status}`); continue; }
      if (listed.body.length >= COMMENT_PAGE) { skip(notice, `评论已满 ${COMMENT_PAGE} 条`); continue; }
      if (listed.body.some(comment => comment?.performed_via_github_app?.id === ADMISSION_APP_ID
        && String(comment.body ?? '').split(/\r?\n/)[0] === marker)) continue;
      const posted = await appRequest(timed, env, 'POST', route, token,
        { body: `${marker}\n${notice.headline}\n\n**下一步**：${notice.next}\n\n详情：${notice.detailsUrl}` });
      if (posted.status !== 201) skip(notice, `发评论返回 HTTP ${posted.status}`);
    } catch (error) { skip(notice, why(error)); }
  }
}
