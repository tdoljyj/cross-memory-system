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
// attempts: how many times the train already finished this pull request, over all its heads.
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
