/**
 * 确认请求开出时：把“待 Owner 确认”的请求推到 Owner 开过通知的每台设备（设计
 * D:/w/tmp/PLAN-owner-confirm-notify-20261205-trigger.md 的推荐方案 (c)：库里出事件、Worker 当场推、
 * 每十分钟一拍兜底；数据库接口见迁移 20261206100000_owner_request_notify_v1）。
 *
 * 待通知由库算出：待确认、未过期、Owner 有设备、还没送达过。Worker 只做三件事：
 * 取（whimwren_owner_notify_due_v1）、逐设备推、把结果交回（whimwren_owner_notify_report_v1）。
 * 库里没有 VAPID 密钥时本地生成一对随调用交库（先写者定），发送以库返回的那把为准。
 * 任何失败只记日志，下一分钟重试；通知失败不影响请求本身。
 */
import { resolveSupabaseConfig } from "./database-gateway";
import { generateVapidKeys, sendPush, type PushTarget, type VapidKeys } from "./web-push";

export type OwnerNotifyEnv = {
  SUPABASE_URL?: string;
  SUPABASE_PUBLISHABLE_KEY?: string;
  WHIMWREN_DB_GATEWAY_TOKEN?: string;
  WHIMWREN_OWNER_NOTIFY_SUBJECT?: string;
  WHIMWREN_OWNER_NOTIFY_WAKE_URL?: string;
};

// 库的触发器提交时向这个路径发一个空的 POST；地址本身由 Worker 随 due 交回库里（一处配置）。
export const OWNER_NOTIFY_WAKE_PATH = "/api/owner-notify/wake";

type OwnerNotifyRequest = {
  request_id: string;
  notice: unknown;
  devices?: PushTarget[];
};

type OwnerNotifyReport = {
  request_id: string;
  ok: string[];
  gone: string[];
  error: string | null;
};

// RFC 8292 needs a contact for the sender; the Worker's own address unless the deployment sets another.
const DEFAULT_SUBJECT = "mailto:owner-notify@whimwren.invalid";
const RPC_TIMEOUT_MS = 10_000;
const TTL_SECONDS = 300;
const DUE_RPC = "whimwren_owner_notify_due_v1";
const REPORT_RPC = "whimwren_owner_notify_report_v1";
// Client advisories batch 1: high-severity advisories push once per
// occurrence through the same subscriptions/VAPID pair (migration
// 20270101193000). Same due/report envelope as owner requests.
const ADVISORY_DUE_RPC = "whimwren_client_advisory_notify_due_v1";
const ADVISORY_REPORT_RPC = "whimwren_client_advisory_notify_report_v1";
// Red PR fix-reds that stay red 30 minutes (task 8b5b3ef4 1a) push once per
// episode through the same pair; request_id is "repo#pr", not a UUID.
const RED_PR_DUE_RPC = "whimwren_red_pr_notify_due_v1";
const RED_PR_REPORT_RPC = "whimwren_red_pr_notify_report_v1";

function warn(event: string, fields: Record<string, unknown> = {}) {
  console.warn(JSON.stringify({ event, ...fields }));
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function sha256(value: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  return [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** One gateway RPC, as PostgREST serves it: the Bearer token and its SHA-256 travel together (migration 20261206100000). */
async function rpc(env: OwnerNotifyEnv, token: string, name: string, input: unknown): Promise<unknown> {
  // 与 Worker 其余数据库调用同一来源：没设 SUPABASE_URL 时用内置的生产地址（线上就是这样跑的）。
  const { url, key } = resolveSupabaseConfig(env);
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
    accept: "application/json",
  };
  if (key.trim()) headers.apikey = key.trim();
  const response = await fetch(`${url.replace(/\/+$/, "")}/rest/v1/rpc/${name}`, {
    method: "POST",
    headers,
    body: JSON.stringify({ p_token_hash: await sha256(token), p_input: input }),
    redirect: "manual",
    signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${name}_unavailable`, { cause: { status: response.status, text: text.slice(0, 200) } });
  return text ? JSON.parse(text) : null;
}

function readVapid(value: unknown, local: VapidKeys): VapidKeys {
  // The first pair ever handed in stays (owner_notify_vapid_v1 has one row); the database's answer is the truth.
  if (object(value) && typeof value.public_key === "string" && typeof value.private_key === "string") {
    return { public_key: value.public_key, private_key: value.private_key };
  }
  return local;
}

function readRequests(value: unknown): OwnerNotifyRequest[] {
  if (!object(value) || value.status !== "ok" || !Array.isArray(value.requests)) throw new Error("owner_notify_due_envelope_invalid");
  return value.requests.filter((request): request is OwnerNotifyRequest =>
    object(request) && typeof request.request_id === "string" && request.notice !== undefined);
}

// Push one due list to its devices and report the outcome; shared by owner
// requests and high-severity client advisories.
async function pushDue(
  env: OwnerNotifyEnv, token: string, requests: OwnerNotifyRequest[],
  keys: VapidKeys, subject: string, reportRpc: string,
): Promise<{ requests: number; sent: number; gone: number }> {
  const results: OwnerNotifyReport[] = [];
  let sent = 0;
  let gone = 0;
  for (const request of requests) {
    const devices = Array.isArray(request.devices) ? request.devices.filter((device): device is PushTarget =>
      object(device) && typeof device.endpoint === "string" && typeof device.p256dh === "string" && typeof device.auth === "string") : [];
    if (devices.length === 0) continue;
    const payload = { request_id: request.request_id, notice: request.notice };
    const ok: string[] = [];
    const dead: string[] = [];
    const errors: string[] = [];
    for (const device of devices) {
      try {
        const answer = await sendPush(device, payload, keys, { subject, ttl: TTL_SECONDS });
        if (answer.ok) ok.push(device.endpoint);
        else if (answer.gone) dead.push(device.endpoint);
        else {
          errors.push(answer.error ?? `push_${answer.status}`);
          warn("owner_notify_push_failed", { request_id: request.request_id, status: answer.status });
        }
      } catch {
        errors.push("push_failed");
        warn("owner_notify_push_failed", { request_id: request.request_id });
      }
    }
    sent += ok.length;
    gone += dead.length;
    results.push({ request_id: request.request_id, ok, gone: dead, error: errors[0] ?? null });
  }
  if (results.length > 0) {
    try {
      await rpc(env, token, reportRpc, { results });
    } catch {
      warn("owner_notify_report_unavailable");
    }
  }
  return { requests: results.length, sent, gone };
}

export async function runOwnerNotifyScheduled(env: OwnerNotifyEnv): Promise<{ status: string; requests?: number; sent?: number; gone?: number }> {
  const token = env.WHIMWREN_DB_GATEWAY_TOKEN?.trim();
  if (!token) {
    warn("owner_notify_unconfigured");
    return { status: "unconfigured" };
  }
  const subject = env.WHIMWREN_OWNER_NOTIFY_SUBJECT?.trim() || DEFAULT_SUBJECT;
  try {
    // One fresh pair per tick: the database keeps the first one it ever sees and hands it back below.
    const local = await generateVapidKeys();
    // 唤醒地址只有 wrangler 一处来源：库记下最后交入的那个，请求开出时触发器向它发一个空的 POST。
    const wakeUrl = env.WHIMWREN_OWNER_NOTIFY_WAKE_URL?.trim();
    const due = await rpc(env, token, DUE_RPC,
      wakeUrl ? { vapid: local, wake_url: wakeUrl } : { vapid: local });
    let requests: OwnerNotifyRequest[];
    try {
      requests = readRequests(due);
    } catch {
      warn("owner_notify_due_unavailable");
      return { status: "unavailable" };
    }
    const keys = readVapid(object(due) ? due.vapid : null, local);
    const pushed = await pushDue(env, token, requests, keys, subject, REPORT_RPC);
    // High-severity client advisories ride the same tick and devices; a
    // failure here (older database, gateway down) never masks owner requests.
    let advisory = { requests: 0, sent: 0, gone: 0 };
    try {
      const advisoryDue = await rpc(env, token, ADVISORY_DUE_RPC, { vapid: local });
      advisory = await pushDue(env, token, readRequests(advisoryDue),
        readVapid(object(advisoryDue) ? advisoryDue.vapid : null, keys), subject, ADVISORY_REPORT_RPC);
    } catch {
      warn("client_advisory_notify_unavailable");
    }
    // Red PR fix-reds ride the same tick and devices; their failure never masks
    // the other two.
    let redPr = { requests: 0, sent: 0, gone: 0 };
    try {
      const redPrDue = await rpc(env, token, RED_PR_DUE_RPC, { vapid: local });
      redPr = await pushDue(env, token, readRequests(redPrDue),
        readVapid(object(redPrDue) ? redPrDue.vapid : null, keys), subject, RED_PR_REPORT_RPC);
    } catch {
      warn("red_pr_notify_unavailable");
    }
    return { status: "ok", requests: pushed.requests + advisory.requests + redPr.requests,
      sent: pushed.sent + advisory.sent + redPr.sent, gone: pushed.gone + advisory.gone + redPr.gone };
  } catch {
    // The interface is not there yet (an older database) or the gateway is down: log once and try again next minute.
    warn("owner_notify_due_unavailable");
    return { status: "unavailable" };
  }
}

// 每个 isolate 一份：唤醒同时到只跑一次 due，跑的时候又来的唤醒合并成“跑完再补一次”。
// 同 wakeProjectionRefresh 的写法（continuity.ts）：被刷时不会有一串工作同时跑。
let wakeRunning = false;
let wakeRequested = false;

export async function wakeOwnerNotify(
  env: OwnerNotifyEnv,
): Promise<{ status: string; requests?: number; sent?: number; gone?: number }> {
  if (wakeRunning) {
    wakeRequested = true;
    return { status: "coalesced" };
  }
  wakeRunning = true;
  try {
    let result = await runOwnerNotifyScheduled(env);
    while (wakeRequested) {
      wakeRequested = false;
      result = await runOwnerNotifyScheduled(env);
    }
    return result;
  } finally {
    wakeRunning = false;
  }
}
