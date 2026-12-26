// 庚′ 尾段（PLAN-s6v3-geng-tail-20261201 §2）：列车一拍给暂存分支 S 上跑完的重套件运行记账。
// 必需检查的四个作业把选择器写下的不稳记录（ci-required-selection.mjs recordTests，每进程一个 <uuid>.jsonl）上传成工件
// whimwren-flaky-record-<job>-<attempt>（改名前是 clued-flaky-record-…）；这里按运行尝试（source run:<id>:<n>）问服务端哪些还没记，逐个读工件、交 ci_flaky_record。
// 服务端只在同一 source 上记一次（replayed），所以一拍重来、两拍交叠都不会重复计数。
// 某个尝试的工件读不全（过期、下载失败、摘要不符、包读不了）就不记它、留给下一拍：不能把丢掉的事件当“无事件”记下。
// 列运行失败、服务端答复不对就抛：调用方（whimwren-train-hosted.mjs main）只记一行 {flaky:'skipped'}，一拍照常往下走。
import { createHash } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';
import { VERIFY_RPC } from './whimwren-work-admission.mjs';
import { STAGING_REF, WHIMWREN_STAGING_REF, TRAIN_STAGING_WORKFLOW_ALIASES } from '../../work/actions-hosted-migration/independent-ci-v1/src/independent-control-checks-v2/train-landing.mjs';
// B4 批三 PR-α（双认）：按运行时新旧两份暂存工作流文件名都查，结果合并（每个运行只在一个文件名下，按 path 过滤掉串门的分页）。
const STAGING_WORKFLOW_FILES = Object.freeze(Object.values(TRAIN_STAGING_WORKFLOW_ALIASES).flat());

export const FLAKY_ARTIFACT_PREFIX = 'whimwren-flaky-record-';
// 改名过渡：改名前的运行上传的是 clued-flaky-record-…，按历史记账时两个前缀都认。
export const FLAKY_ARTIFACT_PREFIXES = Object.freeze([FLAKY_ARTIFACT_PREFIX, 'clued-flaky-record-']);
export const FLAKY_PENDING_ACTION = 'ci_flaky_pending';
export const FLAKY_RECORD_ACTION = 'ci_flaky_record';
// B7-2：节点暂存分支新旧两条都查（新名在前），每条一个运行列表，按 run.id 去重。
// B7: 旧前缀 clued-train/ 过渡期兼容，列车切换后删
const STAGING_BRANCHES = Object.freeze([WHIMWREN_STAGING_REF, STAGING_REF].map(ref => ref.replace(/^heads\//, '')));
const API = 'https://api.github.com';
const SHA = /^[0-9a-f]{40}$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
// 与服务端 ci_flaky_record_v1 的事件校验一致：不合格的行在这里丢掉，不让一行坏数据拖垮整次记账。
const SUITE = /^[a-z0-9][a-z0-9-]*$/;
const FINGERPRINT = /^[0-9a-f]{16}$/;

class Skip extends Error {}
const skip = reason => { throw new Skip(reason); };

// 工件 zip 只在内存里解：可有多个条目，只认存储（0）与 deflate（8）；完整性由工件摘要保证。
export function readFlakyZip(bytes) {
  const buf = Buffer.from(bytes);
  if (buf.length < 22) skip('archive_size');
  let end = buf.length - 22;
  while (end >= 0 && buf.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < 0) skip('archive_directory');
  const count = buf.readUInt16LE(end + 10);
  let pos = buf.readUInt32LE(end + 16);
  const texts = [];
  for (let i = 0; i < count; i++) {
    if (pos + 46 > end || buf.readUInt32LE(pos) !== 0x02014b50) skip('archive_entry');
    const flags = buf.readUInt16LE(pos + 8), method = buf.readUInt16LE(pos + 10);
    const packed = buf.readUInt32LE(pos + 20), unpacked = buf.readUInt32LE(pos + 24);
    const nameSize = buf.readUInt16LE(pos + 28), extra = buf.readUInt16LE(pos + 30), comment = buf.readUInt16LE(pos + 32);
    const local = buf.readUInt32LE(pos + 42);
    if ((flags & 1) !== 0 || ![0, 8].includes(method) || local + 30 > buf.length || buf.readUInt32LE(local) !== 0x04034b50)
      skip('archive_shape');
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    if (start + packed > buf.length) skip('archive_local_entry');
    const data = buf.subarray(start, start + packed);
    const raw = method === 0 ? data : inflateRawSync(data);
    if (raw.length !== unpacked) skip('archive_unpacked_size');
    if (!buf.subarray(pos + 46, pos + 46 + nameSize).toString().endsWith('/')) texts.push(raw.toString('utf8'));
    pos += 46 + nameSize + extra + comment;
  }
  return texts;
}

const validEvent = e => (e.kind === 'flaky' || e.kind === 'quarantined' || e.kind === 'failed') && typeof e.suite === 'string' && SUITE.test(e.suite)
  && typeof e.file === 'string' && e.file !== '' && Array.isArray(e.path) && e.path.length > 0
  && e.path.every(part => typeof part === 'string') && typeof e.fingerprint === 'string' && FINGERPRINT.test(e.fingerprint);

// 一个尝试的事件：逐行 v:1，且 run_id、run_attempt、sha 分别是该运行、该尝试、该运行的 head_sha；其余行丢掉。
export function flakyEvents(texts, run, attempt) {
  const events = [];
  for (const text of texts) {
    for (const lineText of text.split('\n')) {
      if (!lineText.trim()) continue;
      let row;
      try { row = JSON.parse(lineText); } catch { continue; }
      if (row === null || typeof row !== 'object' || row.v !== 1 || row.run_id !== String(run.id)
        || row.run_attempt !== String(attempt) || row.sha !== run.head_sha) continue;
      const event = { kind: row.kind, suite: row.suite, file: row.file, path: row.path, fingerprint: row.fingerprint };
      if (validEvent(event)) events.push(event);
    }
  }
  return events;
}

export async function recordTrainFlaky({ actions, rpc, repository, log }) {
  if (typeof actions?.getJson !== 'function' || typeof actions?.download !== 'function') throw new Error('flaky_actions_port_missing');
  const getJson = route => actions.getJson(route);

  // 1. 两份重套件工作流在 S 上 push 触发、已结束的运行（第一页、默认条数）；每个运行的第 1..run_attempt 次尝试各一个 source。
  const attempts = [];
  const seenRuns = new Set();
  for (const branch of STAGING_BRANCHES) {
  const query = new URLSearchParams({ branch, event: 'push', status: 'completed' });
  for (const workflow of STAGING_WORKFLOW_FILES) {
    const file = workflow.slice(workflow.lastIndexOf('/') + 1);
    let body;
    // 新文件名此刻可能还不存在（PR-β 才改名），GitHub 对该路径答 404：按“没有运行”跳过。
    try { body = await getJson(`/actions/workflows/${file}/runs?${query}`); }
    catch (error) {
      if (error?.status === 404 || /actions_github_404|github_http_404/.test(String(error?.message ?? ''))) continue;
      throw error;
    }
    if (!Array.isArray(body?.workflow_runs)) throw new Error('flaky_github_runs_unreadable');
    for (const run of body.workflow_runs) {
      if (run?.path !== workflow || seenRuns.has(run.id) || run.head_branch !== branch || run.event !== 'push' || run.status !== 'completed'
        || !(Number.isSafeInteger(run.id) && run.id > 0) || !(Number.isSafeInteger(run.run_attempt) && run.run_attempt > 0)
        || !SHA.test(run.head_sha ?? '')) continue;
      seenRuns.add(run.id);
      for (let n = 1; n <= run.run_attempt; n++) attempts.push({ run, attempt: n, source: `run:${run.id}:${n}` });
    }
  }
  }
  const counts = { pending: 0, recorded: 0, replayed: 0, skipped: 0 };
  if (attempts.length) {
    // 2. 问服务端哪些还没记。
    const reply = await rpc(VERIFY_RPC, { action: FLAKY_PENDING_ACTION, sources: attempts.map(a => a.source) });
    if (reply?.status !== 'ok' || !Array.isArray(reply.pending))
      throw new Error(`flaky_pending_${reply?.error_code ?? reply?.status ?? 'unreadable'}`);
    const pending = new Set(reply.pending);
    const todo = attempts.filter(a => pending.has(a.source));
    counts.pending = todo.length;

    // 3. 尝试开始时间作 at，按它升序逐个记。
    const dated = [];
    for (const item of todo) {
      try {
        const body = await getJson(`/actions/runs/${item.run.id}/attempts/${item.attempt}`);
        const at = body?.run_started_at;
        if (typeof at !== 'string' || !Number.isFinite(Date.parse(at))) skip('attempt_started_unreadable');
        dated.push({ ...item, at, conclusion: body?.conclusion ?? null });
      } catch { counts.skipped++; }
    }
    dated.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    const listings = new Map();
    for (const item of dated) {
      let events;
      try {
        const current = await attemptEvents(item, listings);
        // 第 2 次起的尝试结论为 success 时，把上一尝试工件里最终失败的测试（kind=failed）并入本 source，记为 flaky；
        // 其它情况下 failed 行丢掉，第 1 次尝试的 source 照旧只含 flaky、quarantined。
        const previous = item.attempt >= 2 && item.conclusion === 'success'
          ? (await attemptEvents({ run: item.run, attempt: item.attempt - 1 }, listings)).filter(event => event.kind === 'failed')
            .map(event => ({ ...event, kind: 'flaky' }))
          : [];
        events = [...previous, ...current.filter(event => event.kind !== 'failed')];
      } catch { counts.skipped++; continue; }
      const result = await rpc(VERIFY_RPC, { action: FLAKY_RECORD_ACTION, source: item.source, at: item.at, events });
      if (result?.status === 'recorded') counts.recorded++;
      else if (result?.status === 'replayed') counts.replayed++;
      else throw new Error(`flaky_record_${result?.error_code ?? result?.status ?? 'unreadable'}`);
    }
  }
  log(JSON.stringify({ flaky: counts }));
  return counts;

  // 该尝试的 flaky 工件逐个下载、核摘要、读出事件；没有这类工件即无事件。
  function attemptEvents(item, listings) { return attemptEventsOf(actions, item, listings); }
}

// 该尝试的 flaky 工件逐个下载、核摘要、读出事件；没有这类工件即无事件。
async function attemptEventsOf(actions, { run, attempt }, listings, budget = null) {
  const getJson = route => actions.getJson(route);
  if (!listings.has(run.id)) listings.set(run.id, getJson(`/actions/runs/${run.id}/artifacts?per_page=100`));
  const listing = await listings.get(run.id);
  if (!Array.isArray(listing?.artifacts) || listing.artifacts.length !== listing.total_count) skip('artifact_listing_incomplete');
  const selected = listing.artifacts.filter(item => typeof item?.name === 'string' && item.name.endsWith(`-${attempt}`)
    && FLAKY_ARTIFACT_PREFIXES.some(prefix => item.name.startsWith(prefix) && item.name.length > prefix.length + `-${attempt}`.length));
  if (budget) { if (selected.length > budget.left) throw budget; budget.left -= selected.length; }
  const events = [];
  for (const item of selected) {
    if (item.expired !== false || !DIGEST.test(item.digest ?? '') || !Number.isSafeInteger(item.id)) skip('artifact_unusable');
    let bytes;
    try { bytes = await actions.download(`/actions/artifacts/${item.id}/zip`); }
    catch { skip('artifact_download'); }
    if (`sha256:${createHash('sha256').update(bytes).digest('hex')}` !== item.digest) skip('artifact_digest');
    events.push(...flakyEvents(readFlakyZip(bytes), run, attempt));
  }
  return events;
}

// K10 / A2 逃逸计数（PLAN-pr-to-merge-latency-20261202 §2 A2）：对分最后定位到单个红成员，而这个成员 head 上的 affected-tests 是绿的，
// 记一条 affected_escape（PR、失败用例、改动文件）。affected 只认 'success'（调用方从已读过的上车门检查结果取，不新增 GitHub 读取）；
// 读不到、不是绿、PR 或 head 不合格都返回 null——辅助功能出错只“不做”，不抛、不挡合入。
// failed：S 上该成员红的用例（flakyEvents 里 kind=failed 的行，或同形状的 { suite, file, path }）；files：成员的改动文件。
export function affectedEscape({ affected, pr, headSha, failed, files } = {}) {
  try {
    if (affected !== 'success' || !Number.isSafeInteger(pr) || pr < 1 || !SHA.test(headSha ?? '')) return null;
    const cases = (Array.isArray(failed) ? failed : []).filter(c => c && typeof c.file === 'string' && c.file !== '' && Array.isArray(c.path))
      .slice(0, 50).map(c => ({ ...(typeof c.suite === 'string' ? { suite: c.suite } : {}), file: c.file, path: c.path.map(String) }));
    const changed = (Array.isArray(files) ? files : []).filter(f => typeof f === 'string' && f !== '').slice(0, 200);
    return { kind: 'affected_escape', pr, headSha, failed: cases, files: changed };
  } catch { return null; }
}

// 一行日志（与 { flaky: counts } 同一处记）；每条逃逸之后登记缺陷、补依赖边由人按这一行做。
export function logAffectedEscape(log, record) {
  try { if (record) log(JSON.stringify({ affected_escape: record })); } catch { /* 只是记录 */ }
}

// K10 接线：S（testSha）上跑完的重套件运行里 kind=failed 的用例（recordTrainFlaky 同一份工件读法：同样的运行列表、摘要核验）。
// 读不全就抛（调用方把它当“拿不到”→ 空数组），不猜。
// 下载工件最多 FAILED_CASES_MAX_ARTIFACTS 个；超过就放弃取用例（failed 允许为空），不去下更多。
const FAILED_CASES_MAX_ARTIFACTS = 10;
export async function failedCasesAt({ actions, testSha }) {
  if (!SHA.test(testSha ?? '') || typeof actions?.getJson !== 'function' || typeof actions?.download !== 'function') return [];
  const listings = new Map(), cases = new Map(), budget = { left: FAILED_CASES_MAX_ARTIFACTS }, seenRuns = new Set();
  try {
  for (const branch of STAGING_BRANCHES) {
  const query = new URLSearchParams({ branch, event: 'push', status: 'completed' });
  for (const workflow of STAGING_WORKFLOW_FILES) {
    let body;
    try { body = await actions.getJson(`/actions/workflows/${workflow.slice(workflow.lastIndexOf('/') + 1)}/runs?${query}`); }
    catch (error) {
      if (error?.status === 404 || /actions_github_404|github_http_404/.test(String(error?.message ?? ''))) continue;
      throw error;
    }
    if (!Array.isArray(body?.workflow_runs)) throw new Error('flaky_github_runs_unreadable');
    for (const run of body.workflow_runs) {
      if (run?.path !== workflow || seenRuns.has(run.id) || run.head_sha !== testSha || run.head_branch !== branch || run.event !== 'push'
        || !(Number.isSafeInteger(run.id) && run.id > 0) || !(Number.isSafeInteger(run.run_attempt) && run.run_attempt > 0)) continue;
      seenRuns.add(run.id);
      for (let n = 1; n <= run.run_attempt; n++) {
        for (const e of (await attemptEventsOf(actions, { run, attempt: n }, listings, budget)).filter(event => event.kind === 'failed'))
          cases.set(`${e.suite} ${e.file} ${e.path.join(' ')}`, { suite: e.suite, file: e.file, path: e.path });
      }
    }
  }
  }
  } catch (error) { if (error === budget) return []; throw error; }
  return [...cases.values()];
}
