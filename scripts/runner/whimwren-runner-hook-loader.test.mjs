// The runner hook loader (Owner Decision 2026-11-16, review REVIEW-fable-runner-hook-20261116 §3.1). Each runner keeps only the
// loader; at every job start it takes the hook from the protected default branch with the hook's own read-only App, checks it
// against its git blob id, and runs it in memory. A hook upgrade is a merge into main: no runner is touched again.
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import { LOADER_VERSION, gitBlobSha, hookSetting, load, proxyBootstrapArguments } from "./whimwren-runner-hook-loader.mjs";

const HERE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
const API = "https://api.github.com/repos/o/r";
const CONTENTS = `${API}/contents/scripts/runner/whimwren-runner-job-started.mjs?ref=main`;
// B7 rename: main from before the rename has the hook only under its old name.
const OLD_CONTENTS = `${API}/contents/scripts/runner/clued-runner-job-started.mjs?ref=main`;
const env = (overrides = {}) => ({ CLUED_RUNNER_HOOK_REPOSITORY: "o/r", CLUED_RUNNER_HOOK_TOKEN_FILE: "/token",
  CLUED_RUNNER_HOOK_ENFORCE: "true", GITHUB_REPOSITORY: "o/r", ...overrides });
// GitHub's contents reply: base64 in lines of 60, and the blob id of the bytes.
const contents = (source, overrides = {}) => {
  const bytes = Buffer.from(source);
  return { status: 200, body: { type: "file", encoding: "base64", path: "scripts/runner/whimwren-runner-job-started.mjs",
    content: bytes.toString("base64").replace(/.{60}/g, "$&\n"), sha: gitBlobSha(bytes), ...overrides } };
};
// A stand-in hook: records each run, prints its version line as the real hook does.
let unique = 0;
const hookSource = (version, body = "return 0;") => `// ${unique++}
export const HOOK_VERSION = ${JSON.stringify(version)};
export async function main(env, fetchImpl, options) {
  (globalThis.__hookRuns ??= []).push({ version: HOOK_VERSION, sourceSha256: options?.sourceSha256 ?? null, repo: env.CLUED_RUNNER_HOOK_REPOSITORY });
  console.log("whimwren-runner-hook: ALLOW test [hook " + HOOK_VERSION + "]");
  ${body}
}`;
function fakeGitHub(replies) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method ?? "GET", body: init.body ?? null, auth: init.headers?.authorization });
    const key = Object.keys(replies).filter((k) => String(url).startsWith(k)).sort((a, b) => b.length - a.length)[0];
    let r = key ? replies[key] : { status: 500, body: null };
    if (Array.isArray(r)) r = r.length > 1 ? r.shift() : r[0];
    if (typeof r === "function") r = r();
    if (r instanceof Error) throw r;
    return new Response(JSON.stringify(r.body ?? null), { status: r.status ?? 200 });
  };
  return { fetchImpl, calls };
}
async function run(replies, overrides = {}, extra = {}) {
  const gh = fakeGitHub(replies);
  const sleeps = [];
  const lines = [];
  const log = console.log;
  const err = console.error;
  console.log = (...a) => lines.push(a.join(" "));
  console.error = (...a) => lines.push(a.join(" "));
  globalThis.__hookRuns = [];
  let code;
  try {
    code = await load({ env: env(overrides), fetchImpl: gh.fetchImpl, readFile: (p) => (p === "/token" ? "ghs_read\n" : fs.readFileSync(p, "utf8")),
      sleep: async (ms) => { sleeps.push(ms); }, ...extra });
  } finally { console.log = log; console.error = err; }
  return { code, lines, sleeps, calls: gh.calls, runs: globalThis.__hookRuns };
}
const contentCalls = (calls) => calls.filter((c) => c.url.startsWith(`${API}/contents/`));

test("target: the same installed loader runs whatever hook main holds at each job start (X, then Y), no file on the runner changes", async () => {
  const x = hookSource("X");
  const y = hookSource("Y");
  const first = await run({ [CONTENTS]: contents(x) });
  const second = await run({ [CONTENTS]: contents(y) });
  assert.deepEqual([first.code, second.code], [0, 0]);
  assert.ok(first.lines.some((l) => l.endsWith("[hook X]")), first.lines.join("\n"));
  assert.ok(second.lines.some((l) => l.endsWith("[hook Y]")), second.lines.join("\n"));
  const sha = createHash("sha256").update(x).digest("hex");
  assert.equal(first.lines[0], `whimwren-runner-hook-loader: main blob ${gitBlobSha(Buffer.from(x))} sha256 ${sha} [loader ${LOADER_VERSION}]`);
  // The hook reports the bytes it was loaded from (its clued-r9-pre-job source_sha256), not a file on disk.
  assert.deepEqual(first.runs, [{ version: "X", sourceSha256: sha, repo: "o/r" }]);
  // The default branch only, by name: never a pull request's ref.
  assert.deepEqual(contentCalls(first.calls).map((c) => [c.url, c.method, c.auth]), [[CONTENTS, "GET", "Bearer ghs_read"]]);
});

test("integrity: bytes that are not the blob GitHub names, or a reply that is not one base64 file, refuse; the hook never runs", async () => {
  const x = hookSource("X");
  for (const [label, reply] of [
    ["blob id of other bytes", contents(x, { sha: gitBlobSha(Buffer.from("other")) })],
    ["no blob id", contents(x, { sha: undefined })],
    ["a directory", contents(x, { type: "dir" })],
    ["not base64", contents(x, { encoding: "none" })],
    ["empty (too large for the contents API)", contents(x, { content: "" })],
    ["another path", contents(x, { path: "scripts/runner/other.mjs" })],
  ]) {
    const r = await run({ [CONTENTS]: reply });
    assert.equal(r.code, 1, label);
    assert.deepEqual(r.runs, [], label);
    assert.match(r.lines.at(-1), /^::error title=Whimwren runner check::whimwren-runner-hook-loader: REFUSE .* \[loader 1\.3\.0\]$/, label);
  }
});

test("reads: network faults and 500-504 are tried again (3 attempts, 2 s and 5 s apart); 401/403/404/429 are final at once", async () => {
  const x = hookSource("X");
  const once = await run({ [CONTENTS]: [{ status: 502 }, contents(x)] });
  assert.deepEqual([once.code, once.sleeps, contentCalls(once.calls).length], [0, [2000], 2]);
  const cut = await run({ [CONTENTS]: [new TypeError("fetch failed"), new TypeError("fetch failed"), contents(x)] });
  assert.deepEqual([cut.code, cut.sleeps, contentCalls(cut.calls).length], [0, [2000, 5000], 3]);
  const always = await run({ [CONTENTS]: { status: 503 } });
  assert.deepEqual([always.code, always.sleeps, contentCalls(always.calls).length], [1, [2000, 5000], 3]);
  assert.match(always.lines.at(-1), /returned 503/);
  for (const status of [401, 403, 404, 429]) {
    // A 404 on the new name is asked once more under the old name (B7 rename), which answers 404 here too.
    const r = await run({ [CONTENTS]: { status }, [OLD_CONTENTS]: { status: 404 } });
    assert.deepEqual([status, r.code, r.sleeps, contentCalls(r.calls).length], [status, 1, [], status === 404 ? 2 : 1]);
  }
  // Not enforced: the same failure only warns.
  const advisory = await run({ [CONTENTS]: { status: 404 }, [OLD_CONTENTS]: { status: 404 } }, { CLUED_RUNNER_HOOK_ENFORCE: "" });
  assert.equal(advisory.code, 0);
  assert.match(advisory.lines.at(-1), /^::warning title=Whimwren runner check \(not enforced\)::whimwren-runner-hook-loader: WOULD REFUSE/);
});

test("the hook: one that throws on import or has no main refuses; its own verdict passes through; a rejected main refuses", async () => {
  const boom = await run({ [CONTENTS]: contents(`// ${unique++}\nthrow new Error("boom");`) });
  assert.equal(boom.code, 1);
  assert.match(boom.lines.at(-1), /^::error .*REFUSE the hook from main failed: boom/);
  const advisory = await run({ [CONTENTS]: contents(`// ${unique++}\nthrow new Error("boom");`) }, { CLUED_RUNNER_HOOK_ENFORCE: "false" });
  assert.equal(advisory.code, 0);
  assert.match(advisory.lines.at(-1), /^::warning /);
  assert.equal((await run({ [CONTENTS]: contents(`// ${unique++}\nexport const HOOK_VERSION = "N";`) })).code, 1);
  assert.equal((await run({ [CONTENTS]: contents(hookSource("R", "return 1;")) })).code, 1, "the hook's REFUSE");
  const rejected = await run({ [CONTENTS]: contents(hookSource("J", "throw new Error('late');")) });
  assert.equal(rejected.code, 1);
  assert.match(rejected.lines.at(-1), /REFUSE the hook from main failed: late/);
});

test("configuration: no repository refuses; the hook's own App mints a contents-read token; the admission Apps are refused", async () => {
  const x = hookSource("X");
  assert.equal((await run({ [CONTENTS]: contents(x) }, { CLUED_RUNNER_HOOK_REPOSITORY: "" })).code, 1);
  assert.equal((await run({ [CONTENTS]: contents(x) }, { CLUED_RUNNER_HOOK_TOKEN_FILE: "" })).code, 1);
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = privateKey.export({ type: "pkcs8", format: "pem" });
  const app = { CLUED_RUNNER_HOOK_APP_ID: "5231716", CLUED_RUNNER_HOOK_APP_KEY_FILE: "/key.pem", CLUED_RUNNER_HOOK_TOKEN_FILE: "" };
  const readFile = (p) => (p === "/key.pem" ? pem : "");
  const replies = { [`${API}/installation`]: { body: { id: 42 } },
    "https://api.github.com/app/installations/42/access_tokens": [{ status: 502 }, { status: 201, body: { token: "ghs_app" } }], [CONTENTS]: contents(x) };
  const r = await run(replies, app, { readFile });
  assert.equal(r.code, 0, r.lines.join("\n"));
  const mint = r.calls.filter((c) => c.url.endsWith("/access_tokens"));
  assert.equal(mint.length, 2, "the token mint is a read: tried again");
  assert.deepEqual(JSON.parse(mint[1].body), { repositories: ["r"], permissions: { contents: "read" } });
  assert.equal(contentCalls(r.calls)[0].auth, "Bearer ghs_app");
  for (const id of ["5164952", "5368905"]) {
    const refused = await run(replies, { ...app, CLUED_RUNNER_HOOK_APP_ID: id }, { readFile });
    assert.equal(refused.code, 1, id);
    assert.equal(refused.calls.length, 0, `${id}: nothing is asked of GitHub`);
  }
});

test("Whimwren rename B4: the App's id and key file are read under the new names first, the old names when the new are unset or blank", async () => {
  assert.equal(hookSetting({ W: " new ", C: "old" }, "W", "C"), "new");
  assert.equal(hookSetting({ W: "  ", C: " old " }, "W", "C"), "old");
  assert.equal(hookSetting({ C: "old" }, "W", "C"), "old");
  assert.equal(hookSetting({}, "W", "C"), "");
  const x = hookSource("X");
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = privateKey.export({ type: "pkcs8", format: "pem" });
  const reads = [];
  const readFile = (p) => { reads.push(p); return p === "/new.pem" || p === "/old.pem" ? pem : ""; };
  const replies = { [`${API}/installation`]: { body: { id: 42 } },
    "https://api.github.com/app/installations/42/access_tokens": { status: 201, body: { token: "ghs_app" } }, [CONTENTS]: contents(x) };
  const issuer = (calls) => JSON.parse(Buffer.from(calls.find((c) => c.url.endsWith("/installation")).auth.split(".")[1], "base64url")).iss;
  // Only the new names.
  const fresh = await run(replies, { WHIMWREN_RUNNER_HOOK_APP_ID: "5231716", WHIMWREN_RUNNER_HOOK_APP_KEY_FILE: "/new.pem", CLUED_RUNNER_HOOK_TOKEN_FILE: "" }, { readFile });
  assert.equal(fresh.code, 0, fresh.lines.join("\n"));
  assert.equal(issuer(fresh.calls), "5231716");
  assert.deepEqual(reads.splice(0), ["/new.pem"]);
  // Both: the new names win.
  const both = await run(replies, { WHIMWREN_RUNNER_HOOK_APP_ID: "5231716", WHIMWREN_RUNNER_HOOK_APP_KEY_FILE: "/new.pem",
    CLUED_RUNNER_HOOK_APP_ID: "999", CLUED_RUNNER_HOOK_APP_KEY_FILE: "/old.pem", CLUED_RUNNER_HOOK_TOKEN_FILE: "" }, { readFile });
  assert.equal(both.code, 0, both.lines.join("\n"));
  assert.equal(issuer(both.calls), "5231716");
  assert.deepEqual(reads.splice(0), ["/new.pem"]);
  // Blank new names: the old ones.
  const blank = await run(replies, { WHIMWREN_RUNNER_HOOK_APP_ID: " ", WHIMWREN_RUNNER_HOOK_APP_KEY_FILE: "",
    CLUED_RUNNER_HOOK_APP_ID: "5231716", CLUED_RUNNER_HOOK_APP_KEY_FILE: "/old.pem", CLUED_RUNNER_HOOK_TOKEN_FILE: "" }, { readFile });
  assert.equal(blank.code, 0, blank.lines.join("\n"));
  assert.equal(issuer(blank.calls), "5231716");
  assert.deepEqual(reads.splice(0), ["/old.pem"]);
  // An admission App under the new name is refused as under the old one.
  const refused = await run(replies, { WHIMWREN_RUNNER_HOOK_APP_ID: "5164952", WHIMWREN_RUNNER_HOOK_APP_KEY_FILE: "/new.pem", CLUED_RUNNER_HOOK_TOKEN_FILE: "" }, { readFile });
  assert.equal(refused.code, 1);
  assert.equal(refused.calls.length, 0);
  // Nothing configured: the refusal names the new variables and says the old ones are still accepted.
  const none = await run(replies, { CLUED_RUNNER_HOOK_TOKEN_FILE: "" });
  assert.equal(none.code, 1);
  assert.match(none.lines.at(-1), /WHIMWREN_RUNNER_HOOK_APP_ID, WHIMWREN_RUNNER_HOOK_APP_KEY_FILE; the old CLUED_RUNNER_HOOK_APP_ID, CLUED_RUNNER_HOOK_APP_KEY_FILE are still accepted/);
});

test("proxy: the loader restarts itself with Node's proxy support; a runtime without it or an opt-out refuses", () => {
  const base = { env: {}, execArgv: [], argv: ["node", "/opt/clued-runner-hook/clued-runner-job-started.mjs"], allowedFlags: new Set(["--use-env-proxy"]) };
  assert.equal(proxyBootstrapArguments(base), null);
  assert.deepEqual(proxyBootstrapArguments({ ...base, env: { HTTPS_PROXY: "http://proxy:3128" } }),
    ["--use-env-proxy", "/opt/clued-runner-hook/clued-runner-job-started.mjs"]);
  assert.equal(proxyBootstrapArguments({ ...base, env: { HTTPS_PROXY: "http://proxy:3128", NODE_USE_ENV_PROXY: "1" } }), null);
  assert.throws(() => proxyBootstrapArguments({ ...base, env: { HTTPS_PROXY: "http://proxy:3128" }, allowedFlags: new Set() }), /cannot use/);
  assert.throws(() => proxyBootstrapArguments({ ...base, env: { HTTPS_PROXY: "http://proxy:3128", NODE_USE_ENV_PROXY: "0" } }), /disabled/);
  assert.throws(() => proxyBootstrapArguments({ ...base, env: { HTTPS_PROXY: "socks5://proxy" } }), /unsupported/);
});

// A real process, as a runner starts it: the loader installed under the hook's own name (wrappers, settings and keys unchanged),
// GitHub answered by a preloaded stand-in for fetch that serves this checkout's hook as main's. The real hook runs from memory.
test("process: the installed loader runs this checkout's hook; its clued-r9-pre-job source_sha256 is that file's", { timeout: 60_000 }, () => {
  // A host installed before the B7 rename keeps the clued- names; a host installed after it has the whimwren- names.
  for (const name of ["clued-runner-job-started", "whimwren-runner-job-started"]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "whimwren-hook-loader-"));
  try {
    const hookFile = path.join(HERE, "whimwren-runner-job-started.mjs");
    const hook = fs.readFileSync(hookFile);
    fs.copyFileSync(path.join(HERE, "whimwren-runner-hook-loader.mjs"), path.join(dir, `${name}.mjs`));
    fs.copyFileSync(path.join(HERE, "whimwren-runner-job-started.sh"), path.join(dir, `${name}.sh`));
    fs.writeFileSync(path.join(dir, "token"), "ghs_read\n");
    const reply = JSON.stringify(contents(hook).body);
    fs.writeFileSync(path.join(dir, "stub.mjs"), `const reply = ${JSON.stringify(reply)};
globalThis.fetch = async (url) => String(url) === ${JSON.stringify(CONTENTS)} ? new Response(reply, { status: 200 }) : new Response("null", { status: 500 });`);
    // B4 (loader 1.3.0): a host installed before the rename sets only CLUED_ names; a host installed with 1.3.0 only WHIMWREN_ names.
    const prefix = name.startsWith("clued-") ? "CLUED_RUNNER_HOOK_" : "WHIMWREN_RUNNER_HOOK_";
    const childEnv = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, NODE_OPTIONS: `--import=${pathToFileURL(path.join(dir, "stub.mjs")).href}`,
      [`${prefix}REPOSITORY`]: "o/r", [`${prefix}TOKEN_FILE`]: path.join(dir, "token"), [`${prefix}ENFORCE`]: "true",
      [`${prefix}NODE`]: process.execPath, GITHUB_REPOSITORY: "o/r", GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/main",
      GITHUB_WORKFLOW_REF: "o/r/.github/workflows/heartbeat.yml@refs/heads/main", GITHUB_RUN_ID: "555", GITHUB_RUN_ATTEMPT: "1", GITHUB_JOB: "beat" };
    const starts = [[process.execPath, [path.join(dir, `${name}.mjs`)]]];
    if (process.platform !== "win32") starts.push(["sh", [path.join(dir, `${name}.sh`)]]);
    const sha = createHash("sha256").update(hook).digest("hex");
    const version = /export const HOOK_VERSION = "([^"]+)";/.exec(hook.toString("utf8"))[1];
    for (const [command, args] of starts) {
      const child = spawnSync(command, args, { env: childEnv, encoding: "utf8", timeout: 30_000 });
      assert.equal(child.error, undefined);
      assert.equal(child.status, 0, `${command}: ${child.stdout}\n${child.stderr}`);
      assert.match(child.stdout, new RegExp(`whimwren-runner-hook-loader: main blob ${gitBlobSha(hook)} sha256 ${sha} \\[loader ${LOADER_VERSION.replace(/\./g, "\\.")}\\]`));
      const observation = JSON.parse(/whimwren-r9-pre-job: (.*)/.exec(child.stdout)[1]);
      assert.deepEqual([observation.source_sha256, observation.hook_version, observation.allow], [sha, version, true]);
      assert.match(child.stdout, new RegExp(`whimwren-runner-hook: ALLOW push on main \\[hook ${version}\\]`));
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }
});

// B7 rename: the hook's new name first; main from before the rename (404 there) is read under the old name, which main keeps
// as an exact copy for the loaders 1.0.0 still installed. Any other failure on the new name refuses, without trying the old one.
test("hook name: whimwren-runner-job-started.mjs first, clued-runner-job-started.mjs only after a 404", async () => {
  const x = hookSource("X");
  const old = { ...contents(x), body: { ...contents(x).body, path: "scripts/runner/clued-runner-job-started.mjs" } };
  const fallback = await run({ [CONTENTS]: { status: 404, body: { message: "Not Found" } }, [OLD_CONTENTS]: old });
  assert.equal(fallback.code, 0, fallback.lines.join("\n"));
  assert.deepEqual(contentCalls(fallback.calls).map((c) => c.url), [CONTENTS, OLD_CONTENTS]);
  assert.deepEqual(fallback.runs.map((r) => r.version), ["X"]);
  const both = await run({ [CONTENTS]: contents(x), [OLD_CONTENTS]: old });
  assert.deepEqual(contentCalls(both.calls).map((c) => c.url), [CONTENTS]);
  const denied = await run({ [CONTENTS]: { status: 403, body: null }, [OLD_CONTENTS]: old });
  assert.equal(denied.code, 1);
  assert.deepEqual(contentCalls(denied.calls).map((c) => c.url), [CONTENTS]);
  const swapped = await run({ [CONTENTS]: old });
  assert.equal(swapped.code, 1, "the reply must name the path that was asked for");
  const neither = await run({ [CONTENTS]: { status: 404, body: null }, [OLD_CONTENTS]: { status: 404, body: null } });
  assert.equal(neither.code, 1);
  assert.equal(neither.runs.length, 0);
});

// The loader is the one file that is still installed on runners: changing its bytes is a deliberate decision (a new version and a
// new pin here), never a side effect.
const LOADER_SHA256 = "d8ad7a2d4c60e33099914e2176a9cd973f2422f584851fbc0193f2f1a9bbb2eb";
test("the loader's bytes are pinned, and its component version is the one it prints", () => {
  const bytes = fs.readFileSync(path.join(HERE, "whimwren-runner-hook-loader.mjs"));
  assert.equal(createHash("sha256").update(bytes).digest("hex"), LOADER_SHA256);
  const manifest = JSON.parse(fs.readFileSync(path.join(HERE, "../../config/clued-components.json"), "utf8"));
  const component = manifest.components.find((c) => c.id === "hook.runner-loader");
  assert.deepEqual([component?.version, component?.files], [LOADER_VERSION, ["whimwren-runner-hook-loader.mjs"]]);
  assert.ok(bytes.length < 12_000, "the loader stays small");
});

// B4 (loader 1.3.0): every loader setting under its WHIMWREN_RUNNER_HOOK_ name first, its CLUED_RUNNER_HOOK_ name as the fallback.
test("loader settings (B4): only CLUED_ names, only WHIMWREN_ names, or both: the new name first, the old one as the fallback", async () => {
  const renamed = (e) => Object.fromEntries(Object.entries(e).map(([k, v]) => [k.replace(/^CLUED_RUNNER_HOOK_/, "WHIMWREN_RUNNER_HOOK_"), v]));
  const x = hookSource("X");
  const branch = (b) => `${API}/contents/scripts/runner/whimwren-runner-job-started.mjs?ref=${b}`;
  const runAs = async (names, replies = { [CONTENTS]: contents(x) }) => {
    const gh = fakeGitHub(replies);
    const lines = [];
    const log = console.log;
    console.log = (...a) => lines.push(a.join(" "));
    globalThis.__hookRuns = [];
    let code;
    try {
      code = await load({ env: { GITHUB_REPOSITORY: "o/r", ...names }, fetchImpl: gh.fetchImpl,
        readFile: (p) => (p === "/token" ? "ghs_read\n" : p === "/new-token" ? "ghs_new\n" : fs.readFileSync(p, "utf8")), sleep: async () => {} });
    } finally { console.log = log; }
    return { code, lines, calls: gh.calls.filter((c) => c.url.includes("/contents/")) };
  };
  const old = { CLUED_RUNNER_HOOK_REPOSITORY: "o/r", CLUED_RUNNER_HOOK_TOKEN_FILE: "/token", CLUED_RUNNER_HOOK_ENFORCE: "true" };
  for (const names of [old, renamed(old)]) {
    const r = await runAs(names);
    assert.equal(r.code, 0, r.lines.join("\n"));
    assert.deepEqual(r.calls.map((c) => [c.url, c.auth]), [[CONTENTS, "Bearer ghs_read"]]);
    const dev = await runAs({ ...names, [Object.keys(names)[0].replace("REPOSITORY", "DEFAULT_BRANCH")]: "dev" }, { [branch("dev")]: contents(x) });
    assert.deepEqual([dev.code, dev.calls.map((c) => c.url)], [0, [branch("dev")]], dev.lines.join("\n"));
    const unset = await runAs({ ...names, [Object.keys(names)[0]]: "" });
    assert.equal(unset.code, 1);
    assert.match(unset.lines.at(-1), /WHIMWREN_RUNNER_HOOK_REPOSITORY \(or the old CLUED_RUNNER_HOOK_REPOSITORY\) is not set/);
    const advisory = await runAs({ ...names, [Object.keys(names)[0]]: "", [Object.keys(names)[2]]: "" });
    assert.equal(advisory.code, 0, "advisory until enforced");
    assert.match(advisory.lines.at(-1), /^::warning /);
  }
  // Both set: the new name wins; a blank new name falls back to the old one.
  const both = await runAs({ ...old, WHIMWREN_RUNNER_HOOK_REPOSITORY: "n/r", WHIMWREN_RUNNER_HOOK_TOKEN_FILE: "/new-token",
    WHIMWREN_RUNNER_HOOK_DEFAULT_BRANCH: "dev", CLUED_RUNNER_HOOK_DEFAULT_BRANCH: "main" },
    { [`https://api.github.com/repos/n/r/contents/scripts/runner/whimwren-runner-job-started.mjs?ref=dev`]: contents(x) });
  assert.equal(both.code, 0, both.lines.join("\n"));
  assert.deepEqual(both.calls.map((c) => [c.url, c.auth]),
    [["https://api.github.com/repos/n/r/contents/scripts/runner/whimwren-runner-job-started.mjs?ref=dev", "Bearer ghs_new"]]);
  const blank = await runAs({ ...old, WHIMWREN_RUNNER_HOOK_REPOSITORY: " ", WHIMWREN_RUNNER_HOOK_TOKEN_FILE: "" });
  assert.deepEqual([blank.code, blank.calls.map((c) => c.auth)], [0, ["Bearer ghs_read"]]);
  assert.equal((await runAs({ ...old, WHIMWREN_RUNNER_HOOK_REPOSITORY: "", WHIMWREN_RUNNER_HOOK_ENFORCE: "false", CLUED_RUNNER_HOOK_REPOSITORY: "" })).code, 0);
  assert.equal((await runAs({ ...old, WHIMWREN_RUNNER_HOOK_ENFORCE: "true", CLUED_RUNNER_HOOK_ENFORCE: "false", CLUED_RUNNER_HOOK_REPOSITORY: "" })).code, 1);
  // The loader names no CLUED_RUNNER_HOOK_ setting without its new name beside it.
  const source = fs.readFileSync(path.join(HERE, "whimwren-runner-hook-loader.mjs"), "utf8");
  assert.doesNotMatch(source.replace(/hookSetting\(env, "WHIMWREN_RUNNER_HOOK_[A-Z_]+", "CLUED_RUNNER_HOOK_[A-Z_]+"\)/g, "").replace(/\/\/.*$/gm, ""),
    /env(?:\.|\[")CLUED_RUNNER_HOOK_/);
  assert.equal(hookSetting({ WHIMWREN_RUNNER_HOOK_X: " a ", CLUED_RUNNER_HOOK_X: "b" }, "WHIMWREN_RUNNER_HOOK_X", "CLUED_RUNNER_HOOK_X"), "a");
});

// #2013 made main's hook body run on every runner at once, under whatever loader each one holds. Runners installed before the
// rename hold loader 1.0.0 (kept here byte for byte, as installed): it sets nothing but CLUED_ names, reads the hook under its old
// name (main keeps clued-runner-job-started.mjs as an exact copy) and runs it in memory. This checkout's body must still allow a
// job there and report its own bytes, through that loader's own wrapper start and directly.
const LOADER_1_0_0_SHA256 = "de10d6bc74f8d965ab86190c87949248295896f9bb6fbab0dc774333f0d1c978";
test("old loader 1.0.0 with only CLUED_ variables runs this checkout's hook body unchanged", { timeout: 60_000 }, () => {
  const oldLoader = fs.readFileSync(path.join(HERE, "whimwren-runner-hook-loader.1.0.0.mjs"));
  assert.equal(createHash("sha256").update(oldLoader).digest("hex"), LOADER_1_0_0_SHA256);
  assert.match(oldLoader.toString("utf8"), /export const LOADER_VERSION = "1\.0\.0";/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "whimwren-hook-loader-1.0.0-"));
  try {
    const hook = fs.readFileSync(path.join(HERE, "clued-runner-job-started.mjs"));
    assert.deepEqual(hook, fs.readFileSync(path.join(HERE, "whimwren-runner-job-started.mjs")), "main keeps the old name as an exact copy");
    fs.writeFileSync(path.join(dir, "clued-runner-job-started.mjs"), oldLoader);
    fs.writeFileSync(path.join(dir, "token"), "ghs_read\n");
    const reply = JSON.stringify({ ...contents(hook).body, path: "scripts/runner/clued-runner-job-started.mjs" });
    fs.writeFileSync(path.join(dir, "stub.mjs"), `const reply = ${JSON.stringify(reply)};
globalThis.fetch = async (url) => String(url) === ${JSON.stringify(OLD_CONTENTS)} ? new Response(reply, { status: 200 }) : new Response("null", { status: 500 });`);
    const base = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, NODE_OPTIONS: `--import=${pathToFileURL(path.join(dir, "stub.mjs")).href}`,
      CLUED_RUNNER_HOOK_REPOSITORY: "o/r", CLUED_RUNNER_HOOK_TOKEN_FILE: path.join(dir, "token"), CLUED_RUNNER_HOOK_ENFORCE: "true",
      GITHUB_REPOSITORY: "o/r", GITHUB_WORKFLOW_REF: "o/r/.github/workflows/heartbeat.yml@refs/heads/main", GITHUB_RUN_ID: "555",
      GITHUB_RUN_ATTEMPT: "1", GITHUB_JOB: "beat" };
    const sha = createHash("sha256").update(hook).digest("hex");
    const version = /export const HOOK_VERSION = "([^"]+)";/.exec(hook.toString("utf8"))[1];
    const allowed = spawnSync(process.execPath, [path.join(dir, "clued-runner-job-started.mjs")],
      { env: { ...base, GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/main" }, encoding: "utf8", timeout: 30_000 });
    assert.equal(allowed.error, undefined);
    assert.equal(allowed.status, 0, `${allowed.stdout}\n${allowed.stderr}`);
    assert.match(allowed.stdout, new RegExp(`clued-runner-hook-loader: main blob ${gitBlobSha(hook)} sha256 ${sha} \\[loader 1\\.0\\.0\\]`));
    const observation = JSON.parse(/whimwren-r9-pre-job: (.*)/.exec(allowed.stdout)[1]);
    assert.deepEqual([observation.source_sha256, observation.hook_version, observation.allow], [sha, version, true]);
    assert.match(allowed.stdout, new RegExp(`whimwren-runner-hook: ALLOW push on main \\[hook ${version}\\]`));
    // Enforcement still comes from the old name: a push elsewhere is refused.
    const refused = spawnSync(process.execPath, [path.join(dir, "clued-runner-job-started.mjs")],
      { env: { ...base, GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/x" }, encoding: "utf8", timeout: 30_000 });
    assert.equal(refused.status, 1, `${refused.stdout}\n${refused.stderr}`);
    assert.match(refused.stdout, /::error title=Whimwren runner check::whimwren-runner-hook: REFUSE push on refs\/heads\/x/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
