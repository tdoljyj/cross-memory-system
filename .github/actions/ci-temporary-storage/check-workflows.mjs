import { readdirSync, readFileSync, lstatSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

// Preserve the seven recurring application consumers as a compatibility subset;
// repository-wide checks below also cover control and production source.
export const APPLICATION_WORKFLOWS = [
  "whimwren-cloud-node22-install.yml",
  "whimwren-integration-runtime-nightly.yml",
  "whimwren-g4-database.yml",
  "information-flow-e2e.yml",
  "public-mcp-protocol.yml",
  "public-mcp-behavior.yml",
];

// Whimwren 改名 B5-T2 过渡：云端应用目录挪动前后都能找到 yaml 依赖。
const cloudPackage = ["whimwren-cloud", "clued-cloud"]
  .map((dir) => new URL(`../../../apps/${dir}/package.json`, import.meta.url))
  .find((url) => { try { return lstatSync(url).isFile(); } catch { return false; } }) ??
  new URL("../../../apps/clued-cloud/package.json", import.meta.url);
const require = createRequire(cloudPackage);
const { parse } = require("yaml");
const TEMP_COMMAND = /(?:\bnpm\s+(?:ci|install|run)\b|\bnpx(?:\s|$)|\bnode\s+--test\b)/;

export function temporaryStorageFindings(document, name) {
  const findings = [];
  for (const [jobName, job] of Object.entries(document.jobs ?? {})) {
    const steps = job.steps ?? [];
    const first = steps.findIndex((step) => typeof step.run === "string" && TEMP_COMMAND.test(step.run));
    if (first === -1) continue;
    for (let index = first; index < steps.length; index++) {
      const consumer = steps[index];
      if (typeof consumer.run !== "string" || !TEMP_COMMAND.test(consumer.run)) continue;
      const configured = steps.slice(0, index).some((step) => {
        const sameCondition = !Object.hasOwn(step, "if") || step.if === consumer.if;
        return sameCondition && (step.uses === "./.github/actions/ci-temporary-storage" ||
          (typeof step.run === "string" && /TMPDIR=/.test(step.run) && /TMP=/.test(step.run) && /TEMP=/.test(step.run) && /RUNNER_TEMP/.test(step.run) && /GITHUB_ENV/.test(step.run)));
      });
      if (!configured) findings.push(`${name}/${jobName}: temporary storage must be configured before consumer step ${index + 1}, with a compatible condition`);
    }
    if (String(job.env?.PROMPTFOO_CONFIG_DIR ?? "").startsWith("/tmp/")) findings.push(`${name}/${jobName}: promptfoo state must not use the shared system temporary directory`);
    for (const step of steps.slice(first)) {
      if (["TMPDIR", "TMP", "TEMP"].some((key) => Object.hasOwn(step.env ?? {}, key))) {
        findings.push(`${name}/${jobName}: a consumer must not override the configured temporary environment`);
      }
    }
    if (name === "public-mcp-behavior.yml" && !steps.slice(0, first).some((step) => !step.if && step.uses === "./.github/actions/ci-temporary-storage" && String(step.with?.["isolate-promptfoo"]) === "true")) {
      findings.push(`${name}/${jobName}: promptfoo isolation must be enabled`);
    }
  }
  return findings;
}

export function checkApplicationWorkflows(directory) {
  const present = new Set(readdirSync(directory));
  return APPLICATION_WORKFLOWS.flatMap((name) => {
    if (!present.has(name)) return [`${name}: expected application workflow is missing`];
    return temporaryStorageFindings(parse(readFileSync(path.join(directory, name), "utf8")), name);
  });
}

export const PLATFORM_TEMP_ENVIRONMENT = Object.freeze({
  TMPDIR: "${{ runner.temp }}", TMP: "${{ runner.temp }}", TEMP: "${{ runner.temp }}",
  PYTHONPYCACHEPREFIX: "${{ runner.temp }}/clued-pycache",
  WRANGLER_LOG_PATH: "${{ runner.temp }}/clued-wrangler-logs",
});
const ACTION = /^(?:\.\/(?:[a-zA-Z0-9_-]+\/)?\.github\/actions\/ci-temporary-storage)$/;
const VENDOR_ACTION = /^actions\/(?:checkout|setup-node|setup-python|cache|upload-artifact)@/;
const GOVERNED_KEYS = Object.keys(PLATFORM_TEMP_ENVIRONMENT);
const SHARED_TEMP_ROOT = /^(?:\/(?:var\/)?tmp(?:\/|$)|[A-Za-z]:[\\/](?:Windows[\\/])?(?:Temp|tmp)(?:[\\/]|$))/i;
const condition = (value) => String(value).replace(/^\$\{\{\s*|\s*\}\}$/g, "").trim();
const inlineBound = (step) => GOVERNED_KEYS.every((key) => step.env?.[key] === PLATFORM_TEMP_ENVIRONMENT[key]);

// Pin the source that a bootstrap loads, including conditional checkouts. A
// directory named trusted does not itself establish a trusted source.
export function checkoutSources(steps) {
  return steps.filter(s => s.uses?.startsWith("actions/checkout@")).map(s => ({
    uses: s.uses, if: condition(s.if ?? "true"),
    path: s.with?.path ?? "", ref: s.with?.ref ?? null, repository: s.with?.repository ?? null,
  }));
}

export function sourceFingerprint(source) {
  return createHash("sha256").update(source.replace(/\r\n/g, "\n")).digest("hex");
}

export function stepFingerprint(steps) {
  return createHash("sha256").update(JSON.stringify(steps)).digest("hex");
}

// Task 04f9b91b: these exact steps export the trusted action from a local Git object
// into the workspace. They run only after the job's full candidate checkout.
const REQUIRED_TESTS_EXPORT = "7dda24823a69cd63043ef0a380c609fde16fb992930ee101096db5412f876faf";
const TRUSTED_ARCHIVES = {
  "whimwren-required-tests.yml": {
    "clued-cloud-tests": REQUIRED_TESTS_EXPORT,
    "ci-suites": REQUIRED_TESTS_EXPORT,
    "migration-verify": REQUIRED_TESTS_EXPORT,
    gitleaks: "0b1aaeb20af7dd104e7d2bebd8f0f519e87583b9e91b7ff603ed6a35bbf709b6",
    trivy: "1d272c7e2327fa6b3406e28421c63b8433cfe3f1b48bfcd8cbeaf154fbcf8726",
    "contract-placement": "6008bbce98a79d4e55cde4265071e227575deafb8bb2e1d50197c0e43ab75ed8",
  },
  "whimwren-required-tests-windows.yml": {
    "ci-suites-windows": "5f14d714189fc60ba4e359881ddeeff3c7d6c1e15858557d20d5ee1a8759f64b",
  },
};

function trustedArchiveIndex(name, id, steps) {
  const hash = TRUSTED_ARCHIVES[name]?.[id];
  if (!hash) return -1;
  const candidate = steps.findIndex((step) => step.uses?.startsWith("actions/checkout@") &&
    condition(step.if ?? "true") === "true" && step.with?.path === "candidate" &&
    step.with["fetch-depth"] === 0 && step.with["persist-credentials"] === false);
  if (candidate === -1) return -1;
  return steps.findIndex((step, index) => index > candidate && stepFingerprint(step) === hash);
}

// These Source candidates classify six exact pre-bootstrap guards, not whole jobs.
// The scan-permission lifecycle DOES write its single no-clobber RUNNER_TEMP
// producer and consumes the original once permission. It is never read-only.
// Whole YAML, parsed definition, guard and builtin-only producer closure pins
// prevent coverage metadata alone from registering an exception. Later runtime
// still requires the ordinary bootstrap. Source acceptance is a separate gate.
const REGISTERED_PRE_BOOTSTRAP = [
  {
    "file": "whimwren-handover-disposable-idle.yml",
    "job": "disposable-idle",
    "lifecycle": "native617-read-guard-v1",
    "workflow_sha256": "98f63e8e3f34d01ac32e957e68377311b45cce55c17f5ac38673f490db43a96d",
    "definition_sha256": "62311a0e782ae4779cedc5780227c8b8ea30cb88ceba3091fd49ee26ce1510fa",
    "guardIndex": 1,
    "bootstrapIndex": 3,
    "guard_step_sha256": "273979e088d94cb400ee370a03d56520df0b6723c4e7f0a2284eb4e3fd77c903",
    "closure": {
      "scripts/ci/clued-handover-native-entry.mjs": "6aa5b445e51c295e9310910024af6533deb37507ea6ac7010094993381f56f23",
      "config/clued-handover-native-entry-policy.json": "1cf0a0ec0b36e98e2b51c86e7091f505d52f07ba176dbf2fc2bf574ffbaa95e4"
    },
    "lifecycle_effect": "read_only_qualification_guard_before_candidate_bootstrap",
    "conditional_checkout_implied_by_guard": false
  },
  {
    "file": "whimwren-handover-external-qualification.yml",
    "job": "qualify",
    "lifecycle": "native617-read-guard-v1",
    "workflow_sha256": "7bbeb05ec249c8b3aac4b93e09d5eb3774ba1dfc04ad0c94aec08579b11694fb",
    "definition_sha256": "0541a2ae231cdc40d274a59e14fc3ec444a05932666c1c83c616828063be0b5c",
    "guardIndex": 1,
    "bootstrapIndex": 3,
    "guard_step_sha256": "273979e088d94cb400ee370a03d56520df0b6723c4e7f0a2284eb4e3fd77c903",
    "closure": {
      "scripts/ci/clued-handover-native-entry.mjs": "6aa5b445e51c295e9310910024af6533deb37507ea6ac7010094993381f56f23",
      "config/clued-handover-native-entry-policy.json": "1cf0a0ec0b36e98e2b51c86e7091f505d52f07ba176dbf2fc2bf574ffbaa95e4"
    },
    "lifecycle_effect": "read_only_qualification_guard_before_candidate_bootstrap",
    "conditional_checkout_implied_by_guard": false
  },
  {
    "file": "whimwren-native617-admission-dispatch.yml",
    "job": "admit",
    "lifecycle": "native617-read-guard-v1",
    "workflow_sha256": "55c86845ec1260feefdf82eaae869f99fafd72b1917e5099fe9bf6c58a8e7b9b",
    "definition_sha256": "9e3c85d980460f5f9e23ba894eed37f9e9b6eeb4214823d1b45e445225f8aa54",
    "guardIndex": 1,
    "bootstrapIndex": 3,
    "guard_step_sha256": "273979e088d94cb400ee370a03d56520df0b6723c4e7f0a2284eb4e3fd77c903",
    "closure": {
      "scripts/ci/clued-handover-native-entry.mjs": "6aa5b445e51c295e9310910024af6533deb37507ea6ac7010094993381f56f23",
      "config/clued-handover-native-entry-policy.json": "1cf0a0ec0b36e98e2b51c86e7091f505d52f07ba176dbf2fc2bf574ffbaa95e4"
    },
    "lifecycle_effect": "read_only_qualification_guard_before_candidate_bootstrap",
    "conditional_checkout_implied_by_guard": false
  },
  {
    "file": "contract-placement.yml",
    "job": "contract-placement",
    "lifecycle": "ordinary-qualified-subject-guard-v1",
    "workflow_sha256": "4898299bee3e804a19acfef51d15b582e5a52526a655a290cf09bb56c39de84b",
    "definition_sha256": "2b0a7742e800d3bdc444997cedb350974eccd9be12c10a8c5cd882b35191ed0d",
    "guardIndex": 2,
    "bootstrapIndex": 3,
    "guard_step_sha256": "e82d657ea857f6d873fcc2e8b706312d6998c9c5c7ca39e702115e41b7e504ad",
    "closure": {},
    "lifecycle_effect": "read_only_qualification_guard_before_candidate_bootstrap",
    "conditional_checkout_implied_by_guard": true
  },
  {
    "file": "gitleaks.yml",
    "job": "gitleaks-trusted-self-hosted",
    "lifecycle": "native-scan-permission-runner-temp-v1",
    "workflow_sha256": "8f26f68167abfc8310180d63ce5e50dab1a373550ca91b60ccd7b5d00813e740",
    "definition_sha256": "3fe6c6fc2147f36b7abb327c0aebeaa3f9539a59ce90476306e8f7787d63259d",
    "guardIndex": 1,
    "bootstrapIndex": 2,
    "guard_step_sha256": "b0077e02ed3891f020e69c880d2dcfdc1f593ee354ec4303350ca23157f4aa95",
    "closure": {
      "scripts/ci/clued-scan-start.mjs": "4e613040bf432bbf15606ecae89faf2d36020786d201c14710362e527f57b118"
    },
    "lifecycle_effect": "fixed_RUNNER_TEMP_clued_scan_start_source_CreateNew_plus_original_Native_once_HTTP_burn",
    "conditional_checkout_implied_by_guard": false
  },
  {
    "file": "trivy.yml",
    "job": "trivy-trusted-self-hosted",
    "lifecycle": "native-scan-permission-runner-temp-v1",
    "workflow_sha256": "56ae1b34169c34bad38eb8014fdc040cc73f6614c19c66ffa91de7399eda011c",
    "definition_sha256": "14669a552d28a47dee3bdc6da8bed8092bc28af843576393d142c7eed63a60fb",
    "guardIndex": 1,
    "bootstrapIndex": 2,
    "guard_step_sha256": "b0077e02ed3891f020e69c880d2dcfdc1f593ee354ec4303350ca23157f4aa95",
    "closure": {
      "scripts/ci/clued-scan-start.mjs": "4e613040bf432bbf15606ecae89faf2d36020786d201c14710362e527f57b118"
    },
    "lifecycle_effect": "fixed_RUNNER_TEMP_clued_scan_start_source_CreateNew_plus_original_Native_once_HTTP_burn",
    "conditional_checkout_implied_by_guard": false
  }
];
const canonicalDefinition = value => Array.isArray(value) ? value.map(canonicalDefinition) :
  value && typeof value === "object" ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonicalDefinition(value[key])])) : value;

function regularBoundedSource(root, relative) {
  if (typeof root !== "string" || !path.isAbsolute(root)) throw new Error("Source root required");
  let target = path.resolve(root);
  if (!lstatSync(target).isDirectory() || lstatSync(target).isSymbolicLink()) throw new Error("Source root must be regular");
  const pieces = relative.split("/");
  if (pieces.some(piece => !piece || piece === "." || piece === "..")) throw new Error("Invalid fixed Source path");
  for (const [index, piece] of pieces.entries()) {
    target = path.join(target, piece);
    const stat = lstatSync(target);
    if (stat.isSymbolicLink() || (index < pieces.length - 1 ? !stat.isDirectory() : !stat.isFile() || stat.size > 1048576)) {
      throw new Error("Producer Source must be bounded and regular");
    }
  }
  return readFileSync(target, "utf8");
}

function registeredPreBootstrap(document, name, id, classification, context) {
  if (!Object.hasOwn(classification, "pre_bootstrap_lifecycle")) return null;
  const row = REGISTERED_PRE_BOOTSTRAP.find(row => row.file === name && row.job === id &&
    row.lifecycle === classification.pre_bootstrap_lifecycle);
  if (!row || classification.mode !== "job-temp") return null;
  try {
    const actualSource = regularBoundedSource(context?.sourceRoot, `.github/workflows/${name}`);
    if (sourceFingerprint(actualSource) !== row.workflow_sha256 ||
        stepFingerprint(canonicalDefinition(document)) !== row.definition_sha256 ||
        stepFingerprint(document.jobs[id].steps[row.guardIndex]) !== row.guard_step_sha256 ||
        document.jobs[id].steps[row.bootstrapIndex]?.uses !== classification.action ||
        !ACTION.test(classification.action ?? "")) return null;
    // Parse the bytes we just read as well: a caller cannot pair a pinned raw
    // source with a different document, nor use metadata hashes as evidence.
    if (stepFingerprint(canonicalDefinition(parse(actualSource))) !== row.definition_sha256) return null;
    for (const [relative, expected] of Object.entries(row.closure)) {
      if (sourceFingerprint(regularBoundedSource(context.sourceRoot, relative)) !== expected) return null;
    }
    return row;
  } catch { return null; }
}

const LOCAL_CALL = /^\.\/\.github\/workflows\/[A-Za-z0-9_.-]+\.ya?ml$/;
function localCallTargetExists(uses, context) {
  if (!context?.sourceRoot) return false;
  try {
    const stat = lstatSync(path.join(context.sourceRoot, uses));
    return stat.isFile() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

export function repositoryTemporaryStorageFindings(document, name, audit, context) {
  const findings = [];
  if (!audit || typeof audit.jobs !== "object") return [`${name}: workflow has no reviewed temporary-data classification`];
  const jobs = document.jobs ?? {};
  for (const old of Object.keys(audit.jobs)) {
    if (!Object.hasOwn(jobs, old)) findings.push(`${name}/${old}: reviewed job no longer exists`);
  }
  for (const [id, job] of Object.entries(jobs)) {
    const classification = audit.jobs[id];
    const label = `${name}/${id}`;
    if (!classification) { findings.push(`${label}: new job needs temporary-data classification`); continue; }
    if (job.uses) {
      // Task 7ed7aa16: a job that only calls a workflow file of this repository has no runner, steps or temporary data
      // of its own; the called file's jobs are classified under its own name. Only the exact reviewed call is admitted.
      if (!(classification.mode === "local-call" && job.uses === classification.calls && LOCAL_CALL.test(job.uses) &&
          job.steps === undefined && job["runs-on"] === undefined && localCallTargetExists(job.uses, context))) {
        findings.push(`${label}: reusable workflow needs an explicit source and lifecycle review`);
      }
      continue;
    }
    const steps = job.steps ?? [];
    if (job.container || Object.keys(job.services ?? {}).length) findings.push(`${label}: container ownership and temporary mounts need explicit review`);
    const workingDirectories = [document.defaults?.run?.["working-directory"], job.defaults?.run?.["working-directory"], ...steps.map(s => s["working-directory"])];
    if (workingDirectories.some(value => SHARED_TEMP_ROOT.test(String(value ?? "")))) findings.push(`${label}: shared temporary working directory`);
    if (classification.mode === "no-temp-writes") {
      if (name !== "whimwren-ci-runner-heartbeat.yml" || !["windows-route", "linux-route"].includes(id) ||
          stepFingerprint(steps) !== classification.step_sha256) {
        findings.push(`${label}: read-only route probe changed; its no-write review is invalid`);
      }
      continue;
    }
    if (!["job-temp", "step-env"].includes(classification.mode)) {
      findings.push(`${label}: unknown temporary-data lifecycle`); continue;
    }
    if (classification.mode === "job-temp" && JSON.stringify(checkoutSources(steps)) !== JSON.stringify(classification.checkout_sources)) {
      findings.push(`${label}: reviewed checkout source or condition changed`);
    }
    if (classification.mode === "step-env" && checkoutSources(steps).length) {
      findings.push(`${label}: no-checkout control must not load repository code`);
    }
    const archive = trustedArchiveIndex(name, id, steps);
    const lifecycle = registeredPreBootstrap(document, name, id, classification, context);
    if (Object.hasOwn(classification, "pre_bootstrap_lifecycle") && !lifecycle) {
      findings.push(`${label}: pre-bootstrap lifecycle Source or implementation closure is not registered`);
    }
    for (const [key, value] of Object.entries({ ...document.env, ...job.env })) {
      const governed = GOVERNED_KEYS.find(k => k === key.toUpperCase());
      if (governed && (key !== governed || value !== PLATFORM_TEMP_ENVIRONMENT[governed])) findings.push(`${label}: overridden job temporary environment: ${key}`);
      if (key.toUpperCase() === "WRANGLER_LOG_SANITIZE" && String(value).toLowerCase() === "false") findings.push(`${label}: Wrangler diagnostic sanitization must not be disabled`);
    }
    for (let index = 0; index < steps.length; index++) {
      const step = steps[index];
      if (Object.values(step.env ?? {}).some(value => SHARED_TEMP_ROOT.test(String(value)))) findings.push(`${label}: shared temporary path in step environment ${index + 1}`);
      const injected = Object.entries(step.env ?? {}).filter(([key]) => GOVERNED_KEYS.includes(key.toUpperCase()));
      const independent = inlineBound(step) && injected.every(([key]) => GOVERNED_KEYS.includes(key));
      if (injected.length && !independent) findings.push(`${label}: partial or overridden temporary environment in step ${index + 1}`);
      if (Object.entries(step.env ?? {}).some(([key, value]) => key.toUpperCase() === "WRANGLER_LOG_SANITIZE" && String(value).toLowerCase() === "false")) {
        findings.push(`${label}: Wrangler diagnostic sanitization must not be disabled`);
      }
      if (step.uses) {
        if (!VENDOR_ACTION.test(step.uses) && !ACTION.test(step.uses)) findings.push(`${label}: unknown action temporary lifecycle: ${step.uses}`);
        if (ACTION.test(step.uses)) {
          const prefix = step.uses.slice(2, -".github/actions/ci-temporary-storage".length).replace(/\/$/, "");
          // Only this exact registered placement guard proves the earlier
          // conditional checkout occurred before the unconditional bootstrap.
          const guardImpliesCheckout = lifecycle?.conditional_checkout_implied_by_guard === true &&
            index === lifecycle.bootstrapIndex && lifecycle.guardIndex < index;
          const available = checkoutSources(steps.slice(0, index)).some(s => s.path === prefix && s.if !== "false" &&
            (s.if === "true" || s.if === condition(step.if ?? "true") || guardImpliesCheckout));
          const exported = prefix === "trusted" && archive !== -1 && archive < index;
          if (!available && !exported) findings.push(`${label}: temporary bootstrap is not in an existing compatible checkout or trusted archive`);
          if (step.uses !== classification.action) findings.push(`${label}: temporary bootstrap changed its reviewed source checkout`);
        }
      }
      if (typeof step.run !== "string") continue;
      if (/\/(?:var\/)?tmp\//.test(step.run)) findings.push(`${label}: hard-coded shared temporary path in step ${index + 1}`);
      const setup = steps.slice(0, index).some(s => ACTION.test(s.uses ?? "") &&
        s.uses === classification.action && condition(s.if ?? "true") !== "false" &&
        (!Object.hasOwn(s, "if") || condition(s.if) === condition(step.if)));
      const registeredGuard = lifecycle && index === lifecycle.guardIndex && index < lifecycle.bootstrapIndex;
      if (classification.mode === "step-env" ? !independent : !setup && !independent && !registeredGuard && index !== archive) {
        findings.push(`${label}: temporary storage is not bound before runtime step ${index + 1}`);
      }
    }
    const actualArtifacts = steps.filter(s => s.uses?.startsWith("actions/upload-artifact@")).map(s => s.with?.path ?? "");
    if (JSON.stringify(actualArtifacts) !== JSON.stringify(classification.retained_artifacts ?? [])) {
      findings.push(`${label}: retained artifact staging changed and needs review`);
    }
    const cachePaths = steps.filter(s => s.uses?.startsWith("actions/cache@")).map(s => s.with?.path ?? "");
    if (JSON.stringify(cachePaths) !== JSON.stringify(classification.persistent_action_caches ?? [])) {
      findings.push(`${label}: persistent cache staging changed and needs review`);
    }
    for (const [key, value] of Object.entries({ ...document.env, ...job.env })) {
      if (SHARED_TEMP_ROOT.test(String(value))) findings.push(`${label}: shared temporary path in ${key}`);
    }
  }
  return findings;
}

export function checkRepositoryWorkflows(directory, catalog = JSON.parse(readFileSync(new URL("coverage.json", import.meta.url), "utf8"))) {
  if (catalog.schema !== "clued.ci-temporary-storage-coverage/1") return ["temporary-data audit schema is invalid"];
  const files = readdirSync(directory).filter(name => /\.ya?ml$/.test(name));
  const findings = [];
  const root = path.resolve(directory, "../..");
  for (const old of Object.keys(catalog.workflows ?? {})) {
    if (!files.includes(old)) findings.push(`${old}: reviewed workflow no longer exists`);
  }
  for (const name of files) {
    findings.push(...repositoryTemporaryStorageFindings(parse(readFileSync(path.join(directory, name), "utf8")), name, catalog.workflows?.[name], { sourceRoot: root }));
  }
  const actionRoot = path.join(root, ".github/actions");
  const discover = (folder) => readdirSync(folder, { withFileTypes: true }).flatMap(entry => {
    const target = path.join(folder, entry.name);
    if (entry.isSymbolicLink()) { findings.push(`local action source must not be a symlink: ${target}`); return []; }
    if (entry.isDirectory()) return discover(target);
    return /^action\.ya?ml$/.test(entry.name) ? [target] : [];
  });
  const actions = discover(actionRoot);
  for (const target of actions) {
    const relative = path.relative(root, target).split(path.sep).join("/");
    if (!catalog.local_actions?.[relative]) findings.push(`${relative}: local action has no temporary lifecycle review`);
  }
  for (const [relative, audit] of Object.entries(catalog.local_actions ?? {})) {
    if (!actions.some(target => path.relative(root, target).split(path.sep).join("/") === relative)) {
      findings.push(`${relative}: reviewed local action no longer exists`); continue;
    }
    for (const source of [relative, ...(audit.producer_sources ?? [])]) {
      const target = path.resolve(root, source);
      if (!source.startsWith(".github/actions/") || path.relative(root, target).startsWith("..") || path.isAbsolute(source)) {
        findings.push(`${relative}: invalid reviewed producer source: ${source}`); continue;
      }
      try {
        const stat = lstatSync(target);
        if (!stat.isFile() || stat.isSymbolicLink() || sourceFingerprint(readFileSync(target, "utf8")) !== audit.source_sha256?.[source]) {
          findings.push(`${relative}: local action or producer source changed and needs review: ${source}`);
        }
      } catch {
        findings.push(`${relative}: reviewed producer source is missing: ${source}`);
      }
    }
  }
  return findings;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const directory = path.resolve(fileURLToPath(new URL("../../workflows", import.meta.url)));
  const findings = checkRepositoryWorkflows(directory);
  if (findings.length) { console.error(findings.join("\n")); process.exitCode = 1; }
  else console.log(`CI temporary-storage coverage: all ${readdirSync(directory).filter(name => /\.ya?ml$/.test(name)).length} repository workflows passed`);
}
