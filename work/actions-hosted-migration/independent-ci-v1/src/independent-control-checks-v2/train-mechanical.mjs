import { gunzipSync, gzipSync } from 'node:zlib';
// Merge train: a queued pull request that collides with main only on the plugin's version number and generated files is
// finished by the train instead of going back to its author (ComponentVersioning v0.5 §2 items 4 and 6; Owner decision
// 0137a8bc). This file only decides; scripts/ci/train-mechanical-candidate.mjs builds and verifies the tree. Pure.
export const MECHANICAL_MODES = Object.freeze(['off', 'log', 'on']);
export const MECHANICAL_CONFIG = 'config/whimwren-train-mechanical.json';
export const MAX_ATTEMPTS_CEILING = 5;
const OFF = Object.freeze({ mode: 'off', maxAttemptsPerPr: 0 });

// A missing or unreadable file is off: the train then behaves as it did before.
export function parseMechanicalTrainConfig(text) {
  let value;
  try { value = JSON.parse(text); } catch { return OFF; }
  if (!value || value.schema !== 1 || !MECHANICAL_MODES.includes(value.mode)
    || !Number.isSafeInteger(value.max_attempts_per_pr) || value.max_attempts_per_pr < 1
    || value.max_attempts_per_pr > MAX_ATTEMPTS_CEILING) return OFF;
  return Object.freeze({ mode: value.mode, maxAttemptsPerPr: value.max_attempts_per_pr });
}

// trigger: 'conflict' (git cannot merge) or 'version_collision' (merges, but the plugin keeps main's number).
// attempts: how many times the train already started on this pull request for this trigger, over all its heads.
// run: whether to build the candidate. act: whether its result may replace the eviction (only mode 'on').
export function planMechanical({ config, trigger, attempts }) {
  if (config.mode === 'off') return { run: false, act: false, reason: 'off' };
  if (!['conflict', 'version_collision'].includes(trigger)) return { run: false, act: false, reason: 'no_trigger' };
  if (!Number.isSafeInteger(attempts) || attempts < 0) return { run: false, act: false, reason: 'attempts_unknown' };
  if (attempts >= config.maxAttemptsPerPr) return { run: false, act: false, reason: 'attempt_limit' };
  return { run: true, act: config.mode === 'on', reason: trigger };
}

// What the log mode writes down, one line per member: comparable with what a person then did.
export function mechanicalNotice({ pr, headSha, previousSha, outcome }) {
  return `::notice::WHIMWREN_TRAIN_MECHANICAL ${JSON.stringify({ pr, head: headSha, previous: previousSha,
    would: outcome.ok ? 'auto' : 'evict', reason: outcome.reason ?? null, files: (outcome.files ?? []).slice(0, 50),
    version: outcome.pluginVersion ?? null })}`;
}

// The wiring's pure half: which members the train just sent back are worth computing, and which of those are not yet dispatched.
export const MECHANICAL_WORKFLOW = 'whimwren-train-mechanical.yml';
const SHA40 = /^[0-9a-f]{40}$/;
const TRIGGER_OF = Object.freeze({ FRONT_NEEDS_MAIN_MERGE: 'conflict', TRAIN_LANDING_CHECK_FAILED: 'version_collision' });
export const mechanicalRunName = ({ pr, head, previous, trigger }) => `train-mechanical #${pr} ${head} ${previous} ${trigger}`;

// Mode 'on' has its own run names: they are the attempt count, per pull request over both triggers and all its heads.
export const mechanicalOnRunName = ({ pr, head, tree, trigger }) => `train-mechanical-on #${pr} ${head} ${tree} ${trigger}`;

// events: the beat's accepted batch_cleanup events. A protected-file return names its files and stays with a person.
// conflictBases: head -> the step commit that head failed to merge into (absent: the member conflicts with the base itself).
export function mechanicalCandidates(events, conflictBases = new Map()) {
  const out = [];
  for (const e of Array.isArray(events) ? events : []) {
    if (e?.kind !== 'cleanup' || !Object.hasOwn(TRIGGER_OF, e.reason ?? '') || e.files?.length) continue;
    const members = Array.isArray(e.batch?.members) ? e.batch.members : [];
    const member = e.blocked ?? (members.length === 1 ? members[0] : null);
    const pr = member?.pr, head = member?.headSha, main = e.base;
    if (!Number.isSafeInteger(pr) || pr < 1 || !SHA40.test(head ?? '') || !SHA40.test(main ?? '')) continue;
    out.push({ pr, head, main, previous: conflictBases.get(head) ?? main, trigger: TRIGGER_OF[e.reason] });
  }
  return out;
}

// titles: the run names of the workflow's recent runs, which are the attempt count; null (unreadable) dispatches nothing.
// The two triggers count apart: a failed landing check that was no collision must not use up the conflict attempts.
export function mechanicalDispatches({ config, candidates, titles }) {
  const seen = Array.isArray(titles) ? [...titles] : null;
  return candidates.map(c => {
    const attempts = seen ? seen.filter(t => String(t).startsWith(`train-mechanical #${c.pr} `) && String(t).endsWith(` ${c.trigger}`)).length : undefined;
    const name = mechanicalRunName(c);
    const plan = seen?.includes(name) ? { run: false, reason: 'already_dispatched' }
      : planMechanical({ config, trigger: c.trigger, attempts });
    if (plan.run) seen?.push(name);
    return { ...c, run: plan.run, reason: plan.reason };
  });
}

// Mode 'on': the candidate travels in the job log (no artifact, so no storage), gzipped and cut into marked lines.
const CANDIDATE_LINE = /whimwren-candidate (\d+)\/(\d+) ([A-Za-z0-9+/=]+)\r?$/;
export function encodeCandidateLog(text) {
  const chunks = gzipSync(Buffer.from(text)).toString('base64').match(/.{1,4000}/g);
  return chunks.map((chunk, i) => `whimwren-candidate ${i + 1}/${chunks.length} ${chunk}\n`).join('');
}
// -> the text of the last complete set in the log (the step that prints it runs after the release commands); null without one.
export function decodeCandidateLog(log) {
  let parts = [], found = null;
  for (const line of String(log).split('\n')) {
    const match = CANDIDATE_LINE.exec(line);
    if (!match) continue;
    const [, at, of, chunk] = match;
    if (at === '1') parts = [];
    if (Number(at) !== parts.length + 1) { parts = []; continue; }
    parts.push(chunk);
    if (parts.length !== Number(of)) continue;
    try { found = gunzipSync(Buffer.from(parts.join(''), 'base64'), { maxOutputLength: 32 * 1024 * 1024 }).toString('utf8'); } catch { found = null; }
    parts = [];
  }
  return found;
}
