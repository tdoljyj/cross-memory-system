import assert from "node:assert/strict";
import {
  createHash, createECDH, createPublicKey, createDecipheriv, hkdfSync, randomBytes,
  verify as verifySignature,
} from "node:crypto";
import http from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

// 通知 Owner 去确认：Worker 每分钟那一拍（设计 D:/w/tmp/PLAN-owner-confirm-notify-20261205.md §2.2、§4 第 2 条）。
// 数据库接口以迁移 20261206100000_owner_request_notify_v1 为准：whimwren_owner_notify_due_v1 交出 VAPID 密钥和
// “待确认、未过期、Owner 有设备、还没送达”的请求（各带五件事与它的设备）；whimwren_owner_notify_report_v1 收回送达结果，
// 推送服务答 404/410 的设备由库删掉。这里起一个真的本地推送服务，用设备私钥按 RFC 8291 解开载荷，
// 用 VAPID 公钥按 RFC 8292 验签。数据库走假 transport（同一套接口的真库行为另由 owner-notify-db.test.mjs 验）。
const realFetch = globalThis.fetch.bind(globalThis);
const entry = fileURLToPath(new URL("../worker/index.ts", import.meta.url));
const directory = await mkdtemp(path.join(os.tmpdir(), "whimwren-owner-notify-worker-"));
const output = path.join(directory, "worker.mjs");
// The real entry point and the real notify sender; everything the entry imports besides
// ./owner-notify is replaced with inert spies, so no database, vinext server or push SDK is started.
await build({
  stdin: { contents: `export { default as worker } from ${JSON.stringify(entry)};`, resolveDir: path.dirname(entry) },
  outfile: output, bundle: true, platform: "node", format: "esm",
  plugins: [{
    name: "owner-notify-worker-test",
    setup(builder) {
      builder.onResolve({ filter: /.*/ }, (args) => {
        if (args.importer !== entry || args.path === "./owner-notify") return;
        return { path: args.path, namespace: "owner-notify-worker-test" };
      });
      builder.onLoad({ filter: /.*/, namespace: "owner-notify-worker-test" }, (args) => {
        const contents = {
          "vinext/server/image-optimization":
            "export const DEFAULT_DEVICE_SIZES = [], DEFAULT_IMAGE_SIZES = []; export function handleImageOptimization() {}",
          "vinext/server/app-router-entry": "export default {};",
          "./continuity": "export function handleContinuityRequest() {} export async function runStorageJobQueue() {}",
          "./delegated-oauth": "export function delegatedOAuthEnabled() {} export function handleDelegatedOAuth() {}",
          "./storage-read-pdf-client":
            "export function createPdfExtractorCheckGate() {} export const PDF_EXTRACTOR_CHECK_PATH = '/check';",
          "./web-origin-routing.mjs": "export function routeStorageOrigin() {} export function routeWebOrigin() {}",
          "./oauth-origin.mjs":
            "export function selectOAuthOrigin(request, env) { return env; } export class OAuthOriginConfigurationError extends Error {}",
          "./scheduled-registry":
            "globalThis.__ownerNotifyScheduledTasks = [];\n" +
            "export function runScheduledTasks(env, ctx) { globalThis.__ownerNotifyScheduledTasks.push({ env, ctx }); return Promise.resolve('scheduled-tasks'); }",
        }[args.path];
        assert.ok(contents, `unmocked entry dependency: ${args.path}`);
        return { contents };
      });
    },
  }],
});
const { worker } = await import(pathToFileURL(output).href);
const scheduledTasks = globalThis.__ownerNotifyScheduledTasks;
test.after(() => rm(directory, { recursive: true, force: true }));

const DB = "https://db.owner-notify.test";
const TOKEN = `owner-notify-gateway-${"t".repeat(20)}`;
const SUBJECT = "mailto:owner@example.invalid";
// 库里的触发器用这个地址当场唤醒 Worker（wrangler 的 WHIMWREN_OWNER_NOTIFY_WAKE_URL），Worker 再随 due 交回去。
const WAKE_URL = "https://whimwren.com/api/owner-notify/wake";
const env = {
  SUPABASE_URL: DB, SUPABASE_PUBLISHABLE_KEY: "anon-test",
  WHIMWREN_DB_GATEWAY_TOKEN: TOKEN, WHIMWREN_OWNER_NOTIFY_SUBJECT: SUBJECT,
  WHIMWREN_OWNER_NOTIFY_WAKE_URL: WAKE_URL,
};
const SCHEDULED = Date.parse("2026-12-05T20:00:00Z");
const sha256 = (text) => createHash("sha256").update(text).digest("hex");
const b64u = (buffer) => Buffer.from(buffer).toString("base64url");
const REQUEST_ID = "7b0a41de-2f6c-4b8e-9f3a-5c1d8e2a4b60";
const NOTICE = {
  what: "通用节点包 2026-12-07 22:48:14（北京时间），从 main b46f8928 打的",
  why: "新节点包要装到全部登记节点上，只能由 Owner 决定接受",
  if_approved: "全部登记节点原地升级，当班节点升级时 CI 暂停几分钟",
  if_ignored: "发布命令一直等待，节点停在上一代；请求 24 小时后过期可重开",
  confirm_path: `/confirm/${REQUEST_ID}`,
  expires_at: "2026-12-06T11:39:28+00:00",
  expires_text: "北京时间 2026-12-06 19:39 前有效",
};

// A browser's PushSubscription keys: the P-256 public key (65 bytes) and the 16-byte auth secret.
const device = () => {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  return { privateKey: ecdh.getPrivateKey(), publicKey: ecdh.getPublicKey(), auth: randomBytes(16) };
};
const subscribed = (d, endpoint) => ({ endpoint, p256dh: b64u(d.publicKey), auth: b64u(d.auth) });
const vapidPair = () => {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  return { public_key: b64u(ecdh.getPublicKey()), private_key: b64u(ecdh.getPrivateKey()) };
};
const publicKeyFrom = (encoded) => {
  const raw = Buffer.from(encoded, "base64url");
  assert.equal(raw.length, 65, "VAPID public key is one uncompressed P-256 point");
  assert.equal(raw[0], 4);
  return createPublicKey({
    key: { kty: "EC", crv: "P-256", x: b64u(raw.subarray(1, 33)), y: b64u(raw.subarray(33)) }, format: "jwk",
  });
};

// RFC 8291 aes128gcm: the device's private key and the header's ephemeral public key, then one record.
function decrypted(push, d) {
  const salt = push.body.subarray(0, 16);
  const recordSize = push.body.readUInt32BE(16);
  assert.equal(recordSize, 4096);
  assert.equal(push.body[20], 65, "the header carries one uncompressed ephemeral key");
  const ephemeral = push.body.subarray(21, 86);
  const ciphertext = push.body.subarray(86);
  const ecdh = createECDH("prime256v1");
  ecdh.setPrivateKey(d.privateKey);
  const shared = ecdh.computeSecret(ephemeral);
  const authInfo = Buffer.concat([Buffer.from("WebPush: info\0"), d.publicKey, ephemeral]);
  const ikm = Buffer.from(hkdfSync("sha256", shared, d.auth, authInfo, 32));
  const cek = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16));
  const nonce = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12));
  const decipher = createDecipheriv("aes-128-gcm", cek, nonce);
  decipher.setAuthTag(ciphertext.subarray(-16));
  const plaintext = Buffer.concat([decipher.update(ciphertext.subarray(0, -16)), decipher.final()]);
  assert.equal(plaintext.at(-1), 2, "the last record ends with the 0x02 delimiter");
  return JSON.parse(plaintext.subarray(0, -1).toString("utf8"));
}

async function pushServer(t, answer) {
  const received = [];
  const server = http.createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      received.push({ path: request.url, headers: request.headers, body: Buffer.concat(chunks) });
      const status = answer(request.url);
      response.writeHead(status, { "content-type": "text/plain" });
      response.end(String(status));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { origin: `http://127.0.0.1:${server.address().port}`, received };
}

// Only the database origin is faked; a push to the local service goes out for real.
function database(t, respond) {
  const calls = [];
  const warnings = [];
  t.mock.method(globalThis, "fetch", async (input, init = {}) => {
    const url = new URL(String(input));
    if (url.origin !== DB) return realFetch(input, init);
    const name = url.pathname.replace("/rest/v1/rpc/", "");
    const call = { name, url: String(input), init, body: JSON.parse(init.body) };
    calls.push(call);
    // Client advisories and red PR fix-reds ride the same tick; none is due in these tests.
    if (name === "whimwren_client_advisory_notify_due_v1" || name === "whimwren_red_pr_notify_due_v1") {
      return Response.json({ status: "ok", vapid: null, requests: [] });
    }
    return respond(name, call);
  });
  t.mock.method(console, "warn", (...args) => warnings.push(args));
  return {
    calls,
    warnings,
    events: () => warnings.map(([line]) => JSON.parse(String(line)).event),
  };
}

// 唯一的一拍：*/10（11-18 的 cron 预算），它既跑登记任务，也是通知的兜底。
async function tick(t, cron = "*/10 * * * *") {
  const pending = [];
  scheduledTasks.length = 0;
  await worker.scheduled({ scheduledTime: SCHEDULED, cron }, env, {
    waitUntil(promise) { pending.push(promise); },
    passThroughOnException() {},
  });
  await Promise.all(pending);
}

// 库的唤醒：一个空的 POST，立刻答 202，推送在 waitUntil 里跑（迁移 20261206100000 的触发器发的就是这个）。
async function wake(target = env) {
  const pending = [];
  scheduledTasks.length = 0;
  const response = await worker.fetch(new Request(WAKE_URL, { method: "POST" }), target, {
    waitUntil(promise) { pending.push(promise); },
    passThroughOnException() {},
  });
  await Promise.all(pending);
  return response;
}

test("POST /api/owner-notify/wake 把五件事推到 Owner 的每台设备，回报送达并交回 410 的设备", async (t) => {
  // 唤醒走 HTTP 路径，Worker 签名时刻取 Date.now()（唤醒没有计划时刻），固定 Date 到 SCHEDULED 后再验签。
  t.mock.timers.enable({ apis: ["Date"], now: SCHEDULED });
  const pushed = await pushServer(t, (url) => (url === "/phone" ? 201 : 410));
  const phone = device();
  const laptop = device();
  const stored = vapidPair();
  const results = [];
  let delivered = false;
  const db = database(t, (name, call) => {
    if (name === "whimwren_owner_notify_due_v1") {
      return Response.json({
        status: "ok", vapid: stored,
        requests: delivered ? [] : [{
          request_id: REQUEST_ID, notice: NOTICE,
          devices: [subscribed(phone, `${pushed.origin}/phone`), subscribed(laptop, `${pushed.origin}/laptop`)],
        }],
      });
    }
    if (name === "whimwren_owner_notify_report_v1") {
      results.push(call.body.p_input.results);
      delivered = true;
      return Response.json({ status: "ok", recorded: 1 });
    }
    throw new Error(`unexpected RPC ${name}`);
  });

  const woken = await wake();
  assert.equal(woken.status, 202, "唤醒入口立刻答 202，推送在 waitUntil 里跑");
  assert.equal(await woken.text(), "", "202 没有体");
  assert.equal(woken.headers.get("cache-control"), "no-store");

  assert.deepEqual(scheduledTasks, [], "唤醒只推通知，不跑 */10 的登记任务");
  assert.deepEqual(db.calls.map((call) => call.name),
    ["whimwren_owner_notify_due_v1", "whimwren_owner_notify_report_v1", "whimwren_client_advisory_notify_due_v1",
      "whimwren_red_pr_notify_due_v1"]);
  const due = db.calls[0];
  assert.equal(due.url, `${DB}/rest/v1/rpc/whimwren_owner_notify_due_v1`);
  assert.equal(new Headers(due.init.headers).get("authorization"), `Bearer ${TOKEN}`);
  assert.deepEqual(Object.keys(due.body).sort(), ["p_input", "p_token_hash"]);
  assert.equal(due.body.p_token_hash, sha256(TOKEN));
  // 库里没有密钥时 Worker 自己造一对随调用交库（首次写入者定），本次的发送以库返回的那把为准。
  assert.match(due.body.p_input.vapid.public_key, /^B[A-Za-z0-9_-]{86}$/);
  assert.match(due.body.p_input.vapid.private_key, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(due.body.p_input.vapid.public_key, stored.public_key);

  assert.deepEqual(pushed.received.map((push) => push.path).sort(), ["/laptop", "/phone"]);
  const push = pushed.received.find((entry) => entry.path === "/phone");
  assert.equal(push.headers["content-encoding"], "aes128gcm");
  assert.equal(push.headers["content-type"], "application/octet-stream");
  assert.ok(Number(push.headers.ttl) > 0, "a TTL is sent");
  const authorization = push.headers.authorization;
  const [, jwt, key] = authorization.match(/^vapid t=([^,]+),k=([A-Za-z0-9_-]+)$/) ?? [];
  assert.ok(jwt, `VAPID authorization shape: ${authorization}`);
  assert.equal(key, stored.public_key, "签名用库里的那把公钥");
  const [header, claims, signature] = jwt.split(".");
  assert.deepEqual(JSON.parse(Buffer.from(header, "base64url").toString()), { alg: "ES256", typ: "JWT" });
  const body = JSON.parse(Buffer.from(claims, "base64url").toString());
  assert.equal(body.aud, pushed.origin);
  assert.equal(body.sub, SUBJECT);
  assert.ok(body.exp > SCHEDULED / 1000 && body.exp <= SCHEDULED / 1000 + 24 * 3600, "exp is hours, not days");
  assert.ok(verifySignature("sha256", Buffer.from(`${header}.${claims}`),
    { key: publicKeyFrom(stored.public_key), dsaEncoding: "ieee-p1363" }, Buffer.from(signature, "base64url")),
  "ES256 signature verifies with the VAPID public key");

  // 载荷是那五件事和正确的请求号，每台设备各用自己那把私钥能解开。
  assert.deepEqual(decrypted(push, phone), { request_id: REQUEST_ID, notice: NOTICE });
  assert.deepEqual(decrypted(pushed.received.find((entry) => entry.path === "/laptop"), laptop),
    { request_id: REQUEST_ID, notice: NOTICE });

  assert.deepEqual(results, [[{
    request_id: REQUEST_ID,
    ok: [`${pushed.origin}/phone`],
    gone: [`${pushed.origin}/laptop`],
    error: null,
  }]]);

  // 已送达的请求不再出现在待通知里，再唤醒一次也不发也不报。
  await wake();
  assert.deepEqual(db.calls.map((call) => call.name),
    ["whimwren_owner_notify_due_v1", "whimwren_owner_notify_report_v1", "whimwren_client_advisory_notify_due_v1",
      "whimwren_red_pr_notify_due_v1", "whimwren_owner_notify_due_v1", "whimwren_client_advisory_notify_due_v1",
      "whimwren_red_pr_notify_due_v1"]);
  assert.equal(pushed.received.length, 2);
});

test("*/10 那一拍既跑登记任务，也调一次通知接口兜底", async (t) => {
  const db = database(t, (name) => {
    if (name === "whimwren_owner_notify_due_v1") return Response.json({ status: "ok", vapid: null, requests: [] });
    throw new Error(`unexpected RPC ${name}`);
  });
  await tick(t);
  assert.deepEqual(db.calls.map((call) => call.name),
    ["whimwren_owner_notify_due_v1", "whimwren_client_advisory_notify_due_v1", "whimwren_red_pr_notify_due_v1"],
    "*/10 那一拍自己取一次待通知，库里的唤醒漏了也有人推");
  assert.equal(scheduledTasks.length, 1);
  assert.equal(scheduledTasks[0].env, env);
});

test("due 输入把库里配置的唤醒地址交回去", async (t) => {
  const db = database(t, (name) => {
    if (name === "whimwren_owner_notify_due_v1") return Response.json({ status: "ok", vapid: null, requests: [] });
    throw new Error(`unexpected RPC ${name}`);
  });
  await tick(t);
  assert.deepEqual(Object.keys(db.calls[0].body.p_input).sort(), ["vapid", "wake_url"]);
  assert.equal(db.calls[0].body.p_input.wake_url, WAKE_URL);
});

test("线上不设 SUPABASE_URL：这一拍照样用内置的生产地址取待通知，不当成未配置", async (t) => {
  const PROD = "https://ccxsikzwxlolxqlosril.supabase.co";
  const calls = [];
  const warnings = [];
  t.mock.method(globalThis, "fetch", async (input, init = {}) => {
    const url = new URL(String(input));
    if (url.origin !== PROD) return realFetch(input, init);
    calls.push({ name: url.pathname.replace("/rest/v1/rpc/", ""), headers: new Headers(init.headers) });
    return Response.json({ status: "ok", vapid: null, requests: [] });
  });
  t.mock.method(console, "warn", (...args) => warnings.push(args));
  const production = { ...env };
  delete production.SUPABASE_URL;
  delete production.SUPABASE_PUBLISHABLE_KEY;
  const pending = [];
  scheduledTasks.length = 0;
  await worker.scheduled({ scheduledTime: SCHEDULED, cron: "*/10 * * * *" }, production, {
    waitUntil(promise) { pending.push(promise); },
    passThroughOnException() {},
  });
  await Promise.all(pending);
  assert.deepEqual(calls.map((call) => call.name),
    ["whimwren_owner_notify_due_v1", "whimwren_client_advisory_notify_due_v1", "whimwren_red_pr_notify_due_v1"]);
  assert.match(calls[0].headers.get("apikey") ?? "", /^sb_publishable_/);
  assert.ok(!warnings.some(([line]) => String(line).includes("owner_notify_unconfigured")));
});

test("同一 isolate 并发三次唤醒，due 只调 1 到 2 次", async (t) => {
  const db = database(t, (name) => {
    if (name === "whimwren_owner_notify_due_v1") return Response.json({ status: "ok", vapid: null, requests: [] });
    throw new Error(`unexpected RPC ${name}`);
  });
  const pending = [];
  const ctx = { waitUntil(promise) { pending.push(promise); }, passThroughOnException() {} };
  // 三次唤醒同时到：后到的合并进正在跑的那一次，跑完再补一次，不会三份工作一起跑。
  const responses = await Promise.all([0, 1, 2].map(() =>
    worker.fetch(new Request(WAKE_URL, { method: "POST" }), env, ctx)));
  await Promise.all(pending);
  for (const response of responses) assert.equal(response.status, 202);
  const calls = db.calls.filter((call) => call.name === "whimwren_owner_notify_due_v1").length;
  assert.ok(calls === 1 || calls === 2, `三次唤醒只该做 1 到 2 次 due，实际 ${calls}`);
});

test("唤醒入口只收 POST，其他方法答 405 且不碰通知接口", async (t) => {
  const db = database(t, () => { throw new Error("a 405 must not reach the notify RPCs"); });
  const response = await worker.fetch(new Request(WAKE_URL, { method: "GET" }), env, {
    waitUntil() { throw new Error("a 405 must not start work"); },
    passThroughOnException() {},
  });
  assert.equal(response.status, 405);
  assert.equal(response.headers.get("allow"), "POST");
  assert.equal(db.calls.length, 0);
});

test("推送服务答 410 时设备交回报废、没有一件算送达，请求仍在待通知里", async (t) => {
  const pushed = await pushServer(t, () => 410);
  const only = device();
  const stored = vapidPair();
  const results = [];
  const db = database(t, (name, call) => {
    if (name === "whimwren_owner_notify_due_v1") {
      return Response.json({
        status: "ok", vapid: stored,
        requests: [{ request_id: REQUEST_ID, notice: NOTICE, devices: [subscribed(only, `${pushed.origin}/gone`)] }],
      });
    }
    if (name === "whimwren_owner_notify_report_v1") {
      results.push(call.body.p_input.results);
      return Response.json({ status: "ok", recorded: 1 });
    }
    throw new Error(`unexpected RPC ${name}`);
  });

  await wake();
  await wake();

  assert.deepEqual(results, [
    [{ request_id: REQUEST_ID, ok: [], gone: [`${pushed.origin}/gone`], error: null }],
    [{ request_id: REQUEST_ID, ok: [], gone: [`${pushed.origin}/gone`], error: null }],
  ]);
  assert.equal(pushed.received.length, 2, "Worker 自己不把请求记成已送达，仍按库的说法一分钟一拍");
});

test("推送服务答 5xx 时只记日志，把错误随送达回报交库", async (t) => {
  const pushed = await pushServer(t, () => 503);
  const only = device();
  const stored = vapidPair();
  const results = [];
  const db = database(t, (name, call) => {
    if (name === "whimwren_owner_notify_due_v1") {
      return Response.json({
        status: "ok", vapid: stored,
        requests: [{ request_id: REQUEST_ID, notice: NOTICE, devices: [subscribed(only, `${pushed.origin}/error`)] }],
      });
    }
    if (name === "whimwren_owner_notify_report_v1") {
      results.push(call.body.p_input.results);
      return Response.json({ status: "ok", recorded: 1 });
    }
    throw new Error(`unexpected RPC ${name}`);
  });

  await wake();

  assert.equal(results.length, 1);
  assert.deepEqual(results[0].map(({ request_id, ok, gone }) => ({ request_id, ok, gone })),
    [{ request_id: REQUEST_ID, ok: [], gone: [] }]);
  assert.match(results[0][0].error, /^push_/);
  assert.ok(db.events().includes("owner_notify_push_failed"), db.warnings.map(String).join("\n"));
});

test("库里没有通知接口时，唤醒只记日志", async (t) => {
  const pushed = await pushServer(t, () => 201);
  const db = database(t, () => Response.json({
    code: "PGRST202",
    message: "Could not find the function public.whimwren_owner_notify_due_v1(p_input, p_token_hash) in the schema cache",
  }, { status: 404 }));

  await wake();

  assert.deepEqual(db.calls.map((call) => call.name), ["whimwren_owner_notify_due_v1"]);
  assert.equal(pushed.received.length, 0);
  assert.deepEqual(db.events(), ["owner_notify_due_unavailable"]);
});

test("库里还没有密钥时，这一拍用 Worker 交上去的那把签名", async (t) => {
  const pushed = await pushServer(t, () => 201);
  const only = device();
  const db = database(t, (name) => {
    if (name === "whimwren_owner_notify_due_v1") {
      return Response.json({
        status: "ok", vapid: null,
        requests: [{ request_id: REQUEST_ID, notice: NOTICE, devices: [subscribed(only, `${pushed.origin}/first`)] }],
      });
    }
    if (name === "whimwren_owner_notify_report_v1") return Response.json({ status: "ok", recorded: 1 });
    throw new Error(`unexpected RPC ${name}`);
  });

  await wake();

  const handedIn = db.calls[0].body.p_input.vapid;
  const push = pushed.received[0];
  const [, jwt, key] = push.headers.authorization.match(/^vapid t=([^,]+),k=([A-Za-z0-9_-]+)$/) ?? [];
  assert.equal(key, handedIn.public_key);
  const [header, claims, signature] = jwt.split(".");
  assert.ok(verifySignature("sha256", Buffer.from(`${header}.${claims}`),
    { key: publicKeyFrom(handedIn.public_key), dsaEncoding: "ieee-p1363" }, Buffer.from(signature, "base64url")));
  assert.deepEqual(decrypted(push, only), { request_id: REQUEST_ID, notice: NOTICE });
});
