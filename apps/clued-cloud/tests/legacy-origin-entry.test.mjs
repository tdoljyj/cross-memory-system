// 489152fa B8-I0 只计数观察：Worker 入口对老域名 Host / 老 Origin 流量只写一行
// 结构化日志，不改行为。这里打包真实的 worker/index.ts 入口，只把它依赖的 I/O
// 模块换成桩（./continuity 返回固定响应，否则请求会走到 vinext 桩的 handler.fetch），
// 真实的 ./legacy-usage-count 放行。仿 owner-notify-worker.test.mjs:25-56。
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const entry = fileURLToPath(new URL("../worker/index.ts", import.meta.url));
const stubs = {
  "vinext/server/image-optimization":
    "export const DEFAULT_DEVICE_SIZES = [], DEFAULT_IMAGE_SIZES = []; export function handleImageOptimization() {}",
  "vinext/server/app-router-entry":
    "export default { fetch() { throw new Error('the vinext handler must not run in this test'); } };",
  "./continuity":
    "export function handleContinuityRequest() { return Promise.resolve(new Response('continuity-stub')); } export async function runStorageJobQueue() {}",
  "./delegated-oauth": "export function delegatedOAuthEnabled() { return false; } export function handleDelegatedOAuth() {}",
  "./storage-read-pdf-client":
    "export function createPdfExtractorCheckGate() {} export const PDF_EXTRACTOR_CHECK_PATH = '/check';",
  "./scheduled-registry": "export function runScheduledTasks() {}",
  "./owner-notify":
    "export const OWNER_NOTIFY_WAKE_PATH = '/api/owner-notify/wake'; export function runOwnerNotifyScheduled() {} export function wakeOwnerNotify() {}",
  "./web-origin-routing.mjs":
    "export function routeStorageOrigin() {} export function routeWebOrigin() { return Promise.resolve(null); }",
  "./oauth-origin.mjs":
    "export function selectOAuthOrigin(request, env) { return env; } export class OAuthOriginConfigurationError extends Error {}",
};
const directory = await mkdtemp(path.join(os.tmpdir(), "clued-legacy-origin-entry-"));
const output = path.join(directory, "worker.mjs");
await build({
  stdin: { contents: `export { default as worker } from ${JSON.stringify(entry)};`, resolveDir: path.dirname(entry) },
  outfile: output, bundle: true, platform: "node", format: "esm", logLevel: "silent",
  plugins: [{
    name: "legacy-origin-entry-test",
    setup(builder) {
      builder.onResolve({ filter: /.*/ }, (args) =>
        args.importer === entry && stubs[args.path] !== undefined
          ? { path: args.path, namespace: "legacy-origin-entry-test" } : undefined);
      builder.onLoad({ filter: /.*/, namespace: "legacy-origin-entry-test" }, (args) => {
        assert.ok(stubs[args.path], `unmocked entry dependency: ${args.path}`);
        return { contents: stubs[args.path] };
      });
    },
  }],
});
const { worker } = await import(pathToFileURL(output).href);
test.after(() => rm(directory, { recursive: true, force: true }));

const ctx = { waitUntil: () => {}, passThroughOnException: () => {} };

async function fetchWithLogs(request) {
  const original = console.warn;
  const logs = [];
  console.warn = value => { logs.push(JSON.parse(value)); };
  try {
    const response = await worker.fetch(request, {}, ctx);
    return { logs, status: response.status, body: await response.text() };
  } finally { console.warn = original; }
}

test("worker.fetch counts one legacy_origin_request for a legacy host and keeps the response", async () => {
  const result = await fetchWithLogs(new Request("https://kooyumi.pixelgrav.com/healthz"));
  assert.equal(result.body, "continuity-stub", "the response must be untouched by the count");
  assert.equal(result.status, 200);
  const counted = result.logs.filter(log => log.event === "legacy_origin_request");
  assert.equal(counted.length, 1);
  assert.equal(counted[0].host, "kooyumi.pixelgrav.com");
  assert.equal("origin" in counted[0], false);
  assert.deepEqual(Object.keys(counted[0]).sort(), ["at", "event", "host", "route"]);
});

test("worker.fetch counts a legacy Origin header without a host field", async () => {
  const result = await fetchWithLogs(new Request("https://whimwren.com/healthz",
    { headers: { origin: "https://kooyumi.pixelgrav.com" } }));
  assert.equal(result.body, "continuity-stub");
  const counted = result.logs.filter(log => log.event === "legacy_origin_request");
  assert.equal(counted.length, 1);
  assert.equal(counted[0].origin, "https://kooyumi.pixelgrav.com");
  assert.equal("host" in counted[0], false);
  assert.deepEqual(Object.keys(counted[0]).sort(), ["at", "event", "origin", "route"]);
});

test("worker.fetch counts nothing for a current host without a legacy Origin", async () => {
  const result = await fetchWithLogs(new Request("https://whimwren.com/healthz"));
  assert.equal(result.body, "continuity-stub");
  assert.deepEqual(result.logs, []);
});
