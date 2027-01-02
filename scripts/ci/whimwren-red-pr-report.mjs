// Red PR report (task 8b5b3ef4 1a; plan v1.2 §7/§9). The train tick asks
// GitHub which open PRs are red, classifies each red head, and reports it to
// whimwren_red_pr_report_v1; the database records it, reminds the holder and
// eventually pushes the Owner. The classification's source of truth is
// AUTHORIZATION_ONLY_REASONS here: every failed check that is not the admission
// check, plus the admission check's own authorization-only reasons, decides
// "formality" (only Whimwren-side acts are missing) from "fix" (the code must
// change). A failure anywhere in this module is the tick's business, never the
// PR's: runRedPrReport answers, and the caller logs.
import { APP_CHECK_NAME, AUTHORIZATION_ONLY_REASONS } from './whimwren-work-admission.mjs';

const REPO = /^[a-z0-9_.-]{1,100}\/[a-z0-9_.-]{1,100}$/;
const SHA = /^[0-9a-f]{40}$/;
const TOKEN = /[a-z][a-z0-9]*(?:_[a-z0-9]+)+/g;
// A red PR whose only gaps are Whimwren-side acts is a formality; no_live_claim
// is the binding state the admission answers with the same way.
const FORMALITY_REASONS = new Set([...AUTHORIZATION_ONLY_REASONS, 'no_live_claim']);
const MAX_PULLS = 300;

export function classifyRedCheckRuns(runs) {
  const failed = (Array.isArray(runs) ? runs : []).filter(run => run && run.conclusion === 'failure');
  if (!failed.length) return { red: false, reasons: [], kind: null };
  const admission = failed.find(run => run.name === APP_CHECK_NAME) ?? null;
  const others = failed.filter(run => run.name !== APP_CHECK_NAME);
  const tokens = new Set();
  if (admission) {
    const output = admission.output ?? {};
    const text = [output.title, output.summary, output.text].filter(Boolean).join('\n');
    for (const found of text.match(TOKEN) ?? []) if (FORMALITY_REASONS.has(found)) tokens.add(found);
  }
  const reasons = [...new Set([...others.map(run => String(run.name)), ...tokens])].slice(0, 20);
  // Only the admission check red, and it red for authorization-only reasons:
  // nothing in the code is known to be wrong.
  const kind = others.length === 0 && admission && tokens.size > 0 ? 'formality' : 'fix';
  return { red: true, reasons, kind };
}

export async function runRedPrReport({ env = process.env, fetchImpl = globalThis.fetch, rpc, repository,
  log = () => {} } = {}) {
  const repo = String(repository ?? '').toLowerCase();
  if (!env?.GITHUB_TOKEN || typeof rpc !== 'function' || !REPO.test(repo)) {
    return { status: 'skipped', reason: 'environment' };
  }
  const headers = { authorization: `Bearer ${env.GITHUB_TOKEN}`, accept: 'application/vnd.github+json',
    'user-agent': 'whimwren-red-pr-report' };
  const getJson = async url => {
    const response = await fetchImpl(url, { headers });
    if (!response.ok) throw Object.assign(new Error(`github_${response.status}`), { code: `github_${response.status}` });
    return response.json();
  };
  const pulls = [];
  for (let page = 1; pulls.length < MAX_PULLS; page++) {
    const rows = await getJson(`https://api.github.com/repos/${repo}/pulls?state=open&per_page=100&page=${page}`);
    if (!Array.isArray(rows) || !rows.length) break;
    pulls.push(...rows);
    if (rows.length < 100) break;
  }
  let reported = 0, cleared = 0, failed = 0;
  for (const pull of pulls.slice(0, MAX_PULLS)) {
    const sha = String(pull?.head?.sha ?? '').toLowerCase();
    const number = Number(pull?.number);
    if (!SHA.test(sha) || !Number.isSafeInteger(number) || number < 1) { failed++; continue; }
    try {
      const runs = await getJson(`https://api.github.com/repos/${repo}/commits/${sha}/check-runs?filter=all&per_page=100`);
      const verdict = classifyRedCheckRuns(runs?.check_runs);
      const answer = await rpc('whimwren_red_pr_report_v1', { repository: repo, pr_number: number, head_sha: sha,
        draft: pull?.draft === true, red: verdict.red, reasons: verdict.red ? verdict.reasons : [],
        kind: verdict.red ? verdict.kind : null, scope: 'global' });
      if (answer?.reported === true) { if (answer.cleared === true) cleared++; else reported++; }
      else if (answer?.reported !== true) log({ red_pr_report_pr_skipped: { pr: number, reason: String(answer?.reason ?? answer?.status ?? 'none') } });
    } catch (error) {
      failed++;
      log({ red_pr_report_pr_skipped: { pr: number, reason: String(error?.code ?? error?.message ?? error) } });
    }
  }
  const summary = { repository: repo, pulls: pulls.length, reported, cleared, failed };
  log({ red_pr_report: summary });
  return { status: 'ok', ...summary };
}