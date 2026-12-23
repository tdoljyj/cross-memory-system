// Merge Admission v0.1 (development/contracts/execution-admission/
// MergeAdmission.v0.1.md, accepted in Owner Decision d130195e), §3, §4 and §6:
// the merge admission policy that clued-work-admission.mjs reads instead of
// holding its own branch constants.
//
// Every pull request into the default branch falls into one of three layers
// by the paths it changes (§3): `protected` (CORE_PROTECTED_PATHS, the policy
// file itself and whatever the policy adds), `docs` (narrative text no job
// executes) and `code` (everything else). A pull request takes the strictest
// layer of all its paths. One global state (§4), the Owner's repository
// variable CLUED_MERGE_ADMISSION_STATE, picks the row of the table:
//
//   normal      the policy file's `rules.normal` rows (unset means normal)
//   efficiency  the policy file's `rules.efficiency` rows
//   frozen      every layer is judged as the protected layer, auto-merge is
//               forbidden and only the Owner merges
//
// Invariants (§6), held by the code below and its tests, not by the file:
//   I1  the protected layer is never relaxed: its rules are PROTECTED_BASELINE,
//       a constant, and the file can only name it ("<baseline>");
//   I2  protected paths can only be added to, never removed;
//   I3  an unknown state, a missing or malformed policy file: frozen;
//   I4  the required checks and their sources do not change with the policy;
//   I5  GitHub's strict "up to date" rule is not the policy's to turn off.
//
// Since step 2 of the migration (§13) the repository's policy file is the
// recommended table (§5.2, §5.3). The policy is read from the default
// branch's checkout only (the admission run's), so a pull request that edits
// it does not change its own verdict.
//
// No dependencies: Node 20+ fs and path only.

import fs from "node:fs";
import path from "node:path";

export const POLICY_PATH = "config/merge-admission-policy.json";
export const POLICY_SCHEMA = "clued.merge-admission-policy/1";
export const STATE_VARIABLE = "CLUED_MERGE_ADMISSION_STATE";
export const STATES = Object.freeze(["normal", "frozen", "efficiency"]);
// Strictest first: a pull request takes the first layer any of its paths has.
export const LAYERS = Object.freeze(["protected", "code", "docs"]);
export const BASELINE = "<baseline>";
export const HARD_CAP_DEFAULT_MINUTES = 120;
export const HARD_CAP_RANGE_MINUTES = Object.freeze([60, 180]);

// The protected layer's paths (WorkClaimAdmission v0.1 §4.6, "Owner review").
// A pull request that changes one of them is admitted only with the Owner's
// grant on its exact head commit.
export const CORE_PROTECTED_PATHS = Object.freeze([
  // Every workflow, and what the jobs holding secrets run: the CI and release
  // scripts (including the admission job's own self-tests and this policy),
  // the runner check, the release scripts and the dependencies they load, the
  // Worker deploy configuration, and where admission asks Clued.
  ".github/**",
  "scripts/ci/**",
  "scripts/runner/**",
  "apps/clued-cloud/scripts/**",
  "apps/clued-cloud/package.json",
  "apps/clued-cloud/package-lock.json",
  "apps/clued-cloud/wrangler*.jsonc",
  "apps/clued-cloud/app/supabase-public-config.ts",
  // Whimwren 改名 B5-T1 过渡：应用目录将整体挪到 apps/whimwren-cloud；新位置的同一批文件在挪动之前就受保护，
  // 挪动后的脚本和配置不会有一刻不受保护。旧位置的五条留到收尾（B8）再删。
  "apps/whimwren-cloud/scripts/**",
  "apps/whimwren-cloud/package.json",
  "apps/whimwren-cloud/package-lock.json",
  "apps/whimwren-cloud/wrangler*.jsonc",
  "apps/whimwren-cloud/app/supabase-public-config.ts",
  // Re-review 9, MINOR-2: checkout attributes can re-encode or filter what
  // every later job runs (working-tree-encoding, filters), and submodules
  // bring in code from elsewhere.
  ".gitattributes",
  "**/.gitattributes",
  ".gitmodules",
  // Re-review 11, NIT: npm configuration decides where the dependencies
  // that run with production credentials come from.
  ".npmrc",
  "**/.npmrc",
]);

// Each column's values, strictest first (§5.1).
export const STRICTNESS = Object.freeze({
  work_claim: Object.freeze(["enforce", "advise"]),
  owner_grant: Object.freeze(["required", "none"]),
  up_to_date: Object.freeze(["check_and_strict", "strict_only"]),
  merge_slot: Object.freeze(["required", "advise"]),
  reruns_per_head: Object.freeze([0, 1, 2, 3]),
  auto_merge: Object.freeze(["forbidden", "allowed"]),
  merge_actor: Object.freeze(["owner_only", "any"]),
});
// The columns a policy row names; merge_actor is only frozen's.
export const ROW_COLUMNS = Object.freeze(["work_claim", "owner_grant", "up_to_date", "merge_slot", "reruns_per_head", "auto_merge"]);

// The protected layer's rules in every state (§5.2, I1). One "Re-run all
// jobs" per head (§8, step 2): the gate reads it from the check title.
export const PROTECTED_BASELINE = Object.freeze({
  work_claim: "enforce",
  owner_grant: "required",
  up_to_date: "check_and_strict",
  merge_slot: "required",
  reruns_per_head: 1,
  auto_merge: "allowed",
  merge_actor: "any",
});
const FROZEN_RULES = Object.freeze({ ...PROTECTED_BASELINE, auto_merge: "forbidden", merge_actor: "owner_only" });
const FROZEN_ROW = Object.freeze({ all_layers_as: "protected", merge_actor: "owner_only", auto_merge: "forbidden" });

// Glob semantics of GitHub path filters: `**` crosses directories (`**/` also
// matches none), `*` and `?` stay within one.
export function globToRegExp(glob) {
  let source = "";
  for (let i = 0; i < glob.length; i += 1) {
    const ch = glob[i];
    if (ch === "*") {
      if (glob[i + 1] === "*") {
        source += ".*";
        i += 1;
        if (glob[i + 1] === "/") i += 1; // `**/` also matches zero directories
      } else {
        source += "[^/]*";
      }
    } else if (ch === "?") {
      source += "[^/]";
    } else if ("\\^$.|+()[]{}".includes(ch)) {
      source += `\\${ch}`;
    } else {
      source += ch;
    }
  }
  return new RegExp(`^${source}$`);
}

// True when value is as strict as, or stricter than, than (STRICTNESS order).
export function atLeastAsStrict(column, value, than) {
  const order = STRICTNESS[column];
  if (!order) return false;
  const a = order.indexOf(value);
  const b = order.indexOf(than);
  return a >= 0 && b >= 0 && a <= b;
}

// Only plain characters of a value from the file or a variable reach a summary.
function plain(value) {
  return String(value).replace(/[^A-Za-z0-9._/*:!<>() -]/g, "?").slice(0, 120);
}

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const GLOB = /^!?[^\s\u0000-\u001f\u007f]{1,200}$/;
// Review NIT-3: globToRegExp turns each `*` run into a backtracking group, so a
// pattern with many of them can make one match take minutes and time the
// admission job out. Two runs keep a match at most quadratic in the path.
export const MAX_WILDCARD_RUNS = 2;
export const MAX_PATTERNS_PER_LAYER = 100;
const wildcardRuns = (pattern) => (pattern.match(/\*+/g) ?? []).length;

function unknownKeys(object, allowed, where, errors) {
  for (const key of Object.keys(object)) {
    if (!allowed.includes(key)) errors.push(`${where}: unknown key ${plain(key)}`);
  }
}

function checkPaths(value, where, errors, { negation, catchAll }) {
  if (!isObject(value)) {
    errors.push(`${where}: must be an object with paths`);
    return [];
  }
  unknownKeys(value, ["paths"], where, errors);
  const paths = value.paths;
  if (!Array.isArray(paths)) {
    errors.push(`${where}.paths: must be an array`);
    return [];
  }
  if (paths.length > MAX_PATTERNS_PER_LAYER) errors.push(`${where}.paths: more than ${MAX_PATTERNS_PER_LAYER} patterns`);
  for (const pattern of paths) {
    if (typeof pattern !== "string" || !GLOB.test(pattern) || pattern === "!") {
      errors.push(`${where}.paths: ${plain(pattern)} is not a path pattern`);
    } else if (wildcardRuns(pattern) > MAX_WILDCARD_RUNS || /\*{3,}/.test(pattern)) {
      // A run of three or more stars is several wildcards to globToRegExp.
      errors.push(`${where}.paths: ${plain(pattern)} has more than ${MAX_WILDCARD_RUNS} wildcards`);
    } else if (pattern.startsWith("!") && !negation) {
      // I2: the protected layer can only grow; the fallback layer has no next one.
      errors.push(`${where}.paths: ${plain(pattern)} excludes a path, which this layer cannot`);
    }
  }
  if (catchAll && !paths.includes("**")) errors.push(`${where}.paths: must contain "**" (the fallback layer)`);
  return paths.filter((pattern) => typeof pattern === "string");
}

// The boarding gate (PLAN-cicd-endstate-v3-20261130 §1.3, §2.2 戊′): the light checks a member's head must carry before the train
// composes it, one entry per (check, workflow file, job name, App). Entries of one check are alternatives: any one passed passes it.
// The checks run on the pull request's head, never on S, so main's ruleset does not list them. clued-boarding.yml carries four
// light jobs (K7b adds the fourth, affected-tests, PLAN-pr-to-merge-latency-20261202 §2 A1). The policy file may set `boarding`
// (a new key is a two-step change, policyFileFindings); absent, this list applies.
export const ACTIONS_APP_ID = 15368;
export const BOARDING_DEFAULT = Object.freeze([
  ["gitleaks", ".github/workflows/clued-boarding.yml", "gitleaks"],
  ["trivy", ".github/workflows/clued-boarding.yml", "trivy"],
  ["contract-placement", ".github/workflows/clued-boarding.yml", "contract-placement"],
  // 9fa79920 (framework revision 33): parts = the job-name prefix of the entry's matrix parts (affected-part-N, affected-part-windows-N);
  // the train reads a finished red part as the check's red before the aggregate job ends. A test holds it equal to clued-boarding.yml.
  ["affected-tests", ".github/workflows/clued-boarding.yml", "affected-tests", "affected-part-"],
].map(([check, workflow, job, parts]) => Object.freeze({ check, workflow, job, app: ACTIONS_APP_ID, ...(parts ? { parts } : {}) })));
// Whimwren 改名 B4 批三 PR-α（双认）：上车门条目的工作流文件名新旧都认——运行在 whimwren-boarding.yml 下时按旧条目的同一 job 名认。
// 工作流文件要到 PR-β 才改名，新名此刻还不存在；旧名的条目与映射到 B8 删。
export const BOARDING_WORKFLOW_ALIASES = Object.freeze({
  ".github/workflows/clued-boarding.yml": Object.freeze([".github/workflows/clued-boarding.yml", ".github/workflows/whimwren-boarding.yml"]),
});
export const boardingWorkflowsOf = (entry) => BOARDING_WORKFLOW_ALIASES[entry?.workflow] ?? [entry?.workflow];
const BOARDING_KEYS = Object.freeze(["check", "workflow", "job", "app", "parts"]);
const BOARDING_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const BOARDING_WORKFLOW = /^\.github\/workflows\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}\.ya?ml$/;

function checkBoarding(value, errors) {
  if (!Array.isArray(value) || value.length === 0 || value.length > 50) {
    errors.push("policy.boarding: must be a non-empty array of at most 50 entries");
    return BOARDING_DEFAULT;
  }
  return Object.freeze(value.map((entry, index) => {
    const where = `policy.boarding[${index}]`;
    if (!isObject(entry)) {
      errors.push(`${where}: must be an object`);
      return null;
    }
    unknownKeys(entry, BOARDING_KEYS, where, errors);
    if (!BOARDING_NAME.test(entry.check ?? "")) errors.push(`${where}.check: must be a check name`);
    if (!BOARDING_WORKFLOW.test(entry.workflow ?? "")) errors.push(`${where}.workflow: must be a file under .github/workflows/`);
    if (!BOARDING_NAME.test(entry.job ?? "")) errors.push(`${where}.job: must be a job name`);
    if (!Number.isSafeInteger(entry.app) || entry.app <= 0) errors.push(`${where}.app: must be a GitHub App id`);
    if (Object.hasOwn(entry, "parts") && !BOARDING_NAME.test(typeof entry.parts === "string" ? entry.parts : "")) errors.push(`${where}.parts: must be a job-name prefix`);
    return Object.freeze({ check: entry.check, workflow: entry.workflow, job: entry.job, app: entry.app,
      ...(typeof entry.parts === "string" ? { parts: entry.parts } : {}) });
  }));
}

function checkRow(row, where, errors) {
  if (!isObject(row)) {
    errors.push(`${where}: must be a rule row`);
    return null;
  }
  unknownKeys(row, ROW_COLUMNS, where, errors);
  for (const column of ROW_COLUMNS) {
    if (!Object.hasOwn(row, column)) errors.push(`${where}.${column}: missing`);
    else if (!STRICTNESS[column].includes(row[column])) errors.push(`${where}.${column}: ${plain(JSON.stringify(row[column]))} is not one of ${STRICTNESS[column].join(", ")}`);
  }
  return Object.freeze(Object.fromEntries(ROW_COLUMNS.map((column) => [column, row[column]])));
}

// Parses and checks the policy file. Any error makes the whole policy unusable
// (the caller then judges as frozen, I3); { policy: null, errors } then.
export function loadPolicy(text) {
  const errors = [];
  let doc;
  try {
    // Review NIT-1: an editor's byte order mark is not a reason to freeze.
    doc = JSON.parse(String(text).replace(/^\uFEFF/, ""));
  } catch (error) {
    return { policy: null, errors: [`${POLICY_PATH} is not JSON: ${plain(error instanceof Error ? error.message : error)}`] };
  }
  if (!isObject(doc)) return { policy: null, errors: [`${POLICY_PATH} is not a JSON object`] };
  unknownKeys(doc, ["schema", "version", "about", "state_variable", "merge_slot_hard_cap_minutes", "boarding", "layers", "rules"], "policy", errors);
  const boarding = Object.hasOwn(doc, "boarding") ? checkBoarding(doc.boarding, errors) : BOARDING_DEFAULT;
  if (doc.schema !== POLICY_SCHEMA) errors.push(`policy.schema: must be ${POLICY_SCHEMA}`);
  if (!Number.isInteger(doc.version) || doc.version < 1) errors.push("policy.version: must be a positive integer");
  if (Object.hasOwn(doc, "about") && typeof doc.about !== "string") errors.push("policy.about: must be a string");
  if (doc.state_variable !== STATE_VARIABLE) errors.push(`policy.state_variable: must be ${STATE_VARIABLE}`);
  let hardCap = HARD_CAP_DEFAULT_MINUTES;
  if (Object.hasOwn(doc, "merge_slot_hard_cap_minutes")) {
    const [min, max] = HARD_CAP_RANGE_MINUTES;
    hardCap = doc.merge_slot_hard_cap_minutes;
    if (!Number.isInteger(hardCap) || hardCap < min || hardCap > max) errors.push(`policy.merge_slot_hard_cap_minutes: must be an integer from ${min} to ${max}`);
  }
  const layers = {};
  if (!isObject(doc.layers)) {
    errors.push("policy.layers: must be an object");
  } else {
    unknownKeys(doc.layers, LAYERS, "policy.layers", errors);
    layers.protected = checkPaths(doc.layers.protected, "policy.layers.protected", errors, { negation: false, catchAll: false });
    layers.docs = checkPaths(doc.layers.docs, "policy.layers.docs", errors, { negation: true, catchAll: false });
    layers.code = checkPaths(doc.layers.code, "policy.layers.code", errors, { negation: false, catchAll: true });
  }
  const rules = {};
  if (!isObject(doc.rules)) {
    errors.push("policy.rules: must be an object");
  } else {
    unknownKeys(doc.rules, STATES, "policy.rules", errors);
    for (const state of ["normal", "efficiency"]) {
      const table = doc.rules[state];
      const where = `policy.rules.${state}`;
      if (!isObject(table)) {
        errors.push(`${where}: must be an object`);
        continue;
      }
      unknownKeys(table, LAYERS, where, errors);
      // I1: the protected layer's rules are not the file's to set.
      if (table.protected !== BASELINE) errors.push(`${where}.protected: must be "${BASELINE}"`);
      rules[state] = Object.freeze({ code: checkRow(table.code, `${where}.code`, errors), docs: checkRow(table.docs, `${where}.docs`, errors) });
    }
    const frozen = doc.rules.frozen;
    if (!isObject(frozen) || Object.keys(frozen).length !== Object.keys(FROZEN_ROW).length
      || Object.entries(FROZEN_ROW).some(([key, value]) => frozen[key] !== value)) {
      errors.push(`policy.rules.frozen: must be exactly ${JSON.stringify(FROZEN_ROW)}`);
    }
  }
  if (errors.length) return { policy: null, errors };
  return {
    policy: Object.freeze({
      schema: doc.schema,
      version: doc.version,
      state_variable: doc.state_variable,
      merge_slot_hard_cap_minutes: hardCap,
      boarding,
      layers: Object.freeze({
        protected: Object.freeze([...layers.protected]),
        docs: Object.freeze([...layers.docs]),
        code: Object.freeze([...layers.code]),
      }),
      rules: Object.freeze({ ...rules, frozen: FROZEN_ROW }),
    }),
    errors: [],
  };
}

// The policy file of a checkout (the default branch's, in the admission run).
export function readPolicy(workspace, readFile = fs.readFileSync) {
  if (!workspace) return { policy: null, errors: [`GITHUB_WORKSPACE is not set; cannot read ${POLICY_PATH}`] };
  let text;
  try {
    text = readFile(path.join(workspace, POLICY_PATH), "utf8");
  } catch (error) {
    return { policy: null, errors: [`${POLICY_PATH} cannot be read: ${plain(error && error.code ? error.code : error)}`] };
  }
  return loadPolicy(text);
}

// The Owner's state variable (§4). Unset or empty is normal; anything that is
// not exactly one of the three states (surrounding blanks aside) is frozen.
export function resolveState(env) {
  const value = String((env && env[STATE_VARIABLE]) ?? "").trim();
  if (!value) return { state: "normal", source: "default" };
  if (STATES.includes(value)) return { state: value, source: STATE_VARIABLE };
  return { state: "frozen", source: STATE_VARIABLE, error: `${STATE_VARIABLE}=${plain(value)} is not one of ${STATES.join(", ")}` };
}

// State and policy together. Any error in either judges as frozen (I3).
export function resolveMode({ env, workspace, readFile = fs.readFileSync }) {
  const requested = resolveState(env);
  const loaded = readPolicy(workspace, readFile);
  const errors = [...(requested.error ? [requested.error] : []), ...loaded.errors];
  return {
    state: errors.length ? "frozen" : requested.state,
    requested: requested.state,
    source: requested.source,
    policy: loaded.policy,
    policy_version: loaded.policy ? loaded.policy.version : null,
    errors,
  };
}

// CORE_PROTECTED_PATHS, the policy file, and the policy's additions (I2).
export function effectiveProtectedPaths(policy) {
  const extra = policy && policy.layers ? policy.layers.protected : [];
  return [...new Set([...CORE_PROTECTED_PATHS, POLICY_PATH, ...extra])];
}

function matcher(patterns) {
  const include = patterns.filter((p) => !p.startsWith("!")).map(globToRegExp);
  const exclude = patterns.filter((p) => p.startsWith("!")).map((p) => globToRegExp(p.slice(1)));
  return (file) => include.some((re) => re.test(file)) && !exclude.some((re) => re.test(file));
}

// The layer of each path: protected first, then docs, and code for the rest.
export function layerMatcher(policy) {
  const protectedPath = matcher(effectiveProtectedPaths(policy));
  const docsPath = policy && policy.layers ? matcher(policy.layers.docs) : () => false;
  return (file) => (protectedPath(file) ? "protected" : docsPath(file) ? "docs" : "code");
}

// A pull request's layer: the strictest of its paths' (§3.2). `unknown` (a
// compare too long to list) is protected; no paths at all is code.
export function layerOf(paths, policy, { unknown = false } = {}) {
  if (unknown) return "protected";
  if (!paths || paths.length === 0) return "code";
  const of = layerMatcher(policy);
  let best = LAYERS.length - 1;
  for (const file of paths) {
    best = Math.min(best, LAYERS.indexOf(of(file)));
    if (best === 0) break;
  }
  return LAYERS[best];
}

// The rules one pull request is judged by (§5). The first two branches are the
// guarantees: frozen judges every layer as protected, and the protected layer
// never reads the file (I1). A missing row fails closed as frozen (I3).
export function effectiveRules(policy, state, layer) {
  if (state === "frozen" || !STATES.includes(state)) return FROZEN_RULES;
  if (layer === "protected" || !LAYERS.includes(layer)) return PROTECTED_BASELINE;
  const row = policy && policy.rules && policy.rules[state] ? policy.rules[state][layer] : null;
  if (!row) return FROZEN_RULES;
  return Object.freeze({ ...row, merge_actor: "any" });
}

// How a check title shows the mode (§10): "normal · code · reruns 0".
export function modeLabel(state, layer, rules) {
  return `${state} · ${layer} · reruns ${rules.reruns_per_head}`;
}

// The mode back out of a check title ("ADMITTED [normal · code · reruns 1]"),
// for the gate, which does not read the policy (§10). Anything else is null:
// the gate then allows no re-run and keeps the variable's enforcement.
const LABEL = /\[(normal|efficiency|frozen) · (protected|code|docs) · reruns ([0-3])\]\s*$/;
export function parseModeLabel(title) {
  const match = LABEL.exec(String(title ?? ""));
  return match ? { state: match[1], layer: match[2], reruns_per_head: Number(match[3]) } : null;
}

// Whimwren rename B4: the required checks exist under an old and a new name while both are posted. Old name to new
// name, one table for every reader that compares a name with a branch-rule row (single source).
export const CHECK_NAME_PAIRS = Object.freeze({
  "kooyumi-work-admission": "whimwren-work-admission",
  "kooyumi-admission-verified": "whimwren-admission-verified",
  "kooyumi-merge-slot": "whimwren-merge-slot",
  "kooyumi-train-landed": "whimwren-train-landed",
  "kooyumi-train-status": "whimwren-train-status",
});
// Whimwren rename B7 (readers accept both names): the GitHub Actions job names, which are check names too. Readers accept
// both from now on; the workflows still post the old names until a later switch. Kept apart from CHECK_NAME_PAIRS, whose
// rows the admission App also posts under the new name (clued-work-admission.mjs postNewNameMirror): a job name is never
// App-posted, so adding it there would change no writer today, but this table keeps that true by construction.
export const JOB_NAME_PAIRS = Object.freeze({
  "clued-capture-guard": "whimwren-capture-guard",
  "clued-capture-guard-self-hosted-skipped": "whimwren-capture-guard-self-hosted-skipped",
  "clued-capture-guard-hosted-skipped": "whimwren-capture-guard-hosted-skipped",
  "clued-cloud-node22-install": "whimwren-cloud-node22-install",
  "clued-cloud-node22-install-self-hosted-skipped": "whimwren-cloud-node22-install-self-hosted-skipped",
  "clued-cloud-node22-install-hosted-skipped": "whimwren-cloud-node22-install-hosted-skipped",
  "clued-train-hosted": "whimwren-train-hosted",
  "clued-ci-usage-report": "whimwren-ci-usage-report",
  "clued-merge-reconcile": "whimwren-merge-reconcile",
  "clued-native617-admission-dispatch": "whimwren-native617-admission-dispatch",
  "clued-handover-external2": "whimwren-handover-external2",
  "clued-work-admission-dispatch": "whimwren-work-admission-dispatch",
});
// The matrix job clued-cloud-tests-shard-{N} (N as the matrix gives it, e.g. "1-of-2") and its new name.
const NEW_SHARD = /^whimwren-cloud-tests-shard-(.+)$/;
const NEW_TO_OLD_CHECK = Object.freeze(Object.fromEntries([...Object.entries(CHECK_NAME_PAIRS), ...Object.entries(JOB_NAME_PAIRS)]
  .map(([old, next]) => [next, old])));
// The old name of a check name (an old name stays as it is, any other name too).
export const oldCheckName = (name) => {
  if (Object.hasOwn(NEW_TO_OLD_CHECK, name)) return NEW_TO_OLD_CHECK[name];
  const shard = typeof name === "string" ? NEW_SHARD.exec(name) : null;
  return shard ? `clued-cloud-tests-shard-${shard[1]}` : name;
};
// The new name of an old check name, or null when it has none.
export const newCheckName = (oldName) => {
  if (Object.hasOwn(CHECK_NAME_PAIRS, oldName)) return CHECK_NAME_PAIRS[oldName];
  if (Object.hasOwn(JOB_NAME_PAIRS, oldName)) return JOB_NAME_PAIRS[oldName];
  const shard = typeof oldName === "string" ? /^clued-cloud-tests-shard-(.+)$/.exec(oldName) : null;
  return shard ? `whimwren-cloud-tests-shard-${shard[1]}` : null;
};
// Every name a reader accepts for the check whose old name is oldName: [old, new], or [old] when it has no new name.
export const checkNames = (oldName) => Object.freeze([oldName, ...[newCheckName(oldName)].filter(Boolean)]);
// True when name is the old or the new name of the check whose old name is oldName.
export const isCheckName = (name, oldName) => oldCheckName(name) === oldName;
