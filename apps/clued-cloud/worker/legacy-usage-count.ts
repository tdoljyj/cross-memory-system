// 489152fa B8-G/H/I 删除前观察（只计数）：每个旧工具名、旧路径、旧域名流量写一行
// Workers Logs 结构化日志。不落库、不改响应、不记令牌/用户 id/请求体/IP；
// 日志失败绝不影响行为（native-read-trace.ts:41 模式）。随 B8-G/H/I 删除一起删掉。
import { LEGACY_TOOL_PREFIX, isKnownLegacyToolName } from "./tool-names";

// B8-I 第一步停用了 clued.pixelgrav.com、kooyomi.com 两个域名和 beamingface、dev.beamingface 两个 web 来源，
// 它们不再计数。只剩第二步才删的 kooyumi.pixelgrav.com（wrangler.production.jsonc 路由、备用 OAuth 来源、web 来源）。
const LEGACY_HOSTS = new Set(["kooyumi.pixelgrav.com"]);
const LEGACY_ORIGINS = new Set(["https://kooyumi.pixelgrav.com"]);

function emit(fields: Record<string, string>) {
  try { console.warn(JSON.stringify({ ...fields, at: new Date().toISOString() })); }
  catch { /* Count-only: logging must never change behavior. */ }
}

// 工具名来自客户端原文：只原文记 continuity 已登记的 clued_ 工具名（白名单），
// 其余一律记固定占位。错拼、任意文本、本系统 clued_ 前缀的凭据（含截断的）都不会原文进日志。

export function countLegacyToolNameUse(rawName: unknown, entry: "mcp_tools_call" | "delegated_scope_check"): void {
  if (typeof rawName !== "string" || !rawName.startsWith(LEGACY_TOOL_PREFIX)) return;
  emit({ event: "legacy_tool_name_call", entry, tool: isKnownLegacyToolName(rawName) ? rawName : "clued_<invalid>" });
}

// B8-H 删了两个旧服务路径，legacy_served_path 计数随之删除（旧路径现按未知路径 404）。

// 老域名流量里混着自家调用（CI 节点续期、确认页、OAuth 签发方都可能还在 kooyumi），
// 删 B8-I 第二步前要先把它们迁走。记一个固定的分类，不记原路径：唤醒路径同 owner-notify.ts 的 OWNER_NOTIFY_WAKE_PATH。
const OWNER_NOTIFY_WAKE_PATH = "/api/owner-notify/wake";

function routeClass(pathname: string):
  "owner_notify_wake" | "oauth" | "mcp" | "ci" | "resource_center" | "github_events" | "storage_google_callback" | "owner_confirm" | "other" {
  if (pathname === OWNER_NOTIFY_WAKE_PATH) return "owner_notify_wake";
  if (pathname.startsWith("/oauth/") || pathname === "/oauth" || pathname.startsWith("/.well-known/oauth")) return "oauth";
  if (pathname === "/mcp" || pathname.startsWith("/mcp/")) return "mcp";
  // CI 节点续期、hosted RPC、节点网关（ci-connection-renew.contract.json、ci-hosted-identity.contract.json、ci-node-gateway-v1.ts）。
  if (pathname.startsWith("/v1/ci/")) return "ci";
  // 资源中心续期（kernel/host/resource-center-renewal.mjs）。
  if (pathname.startsWith("/v1/resource-center/")) return "resource_center";
  if (pathname === "/v1/github/events") return "github_events";
  if (pathname === "/storage/google/callback") return "storage_google_callback";
  // 发布流程的确认页（release 工作流 CLUED_CONFIRM_ORIGIN）。
  if (pathname.startsWith("/confirm/")) return "owner_confirm";
  return "other";
}

export function countLegacyOriginRequest(request: Request): void {
  try {
    const url = new URL(request.url);
    const host = LEGACY_HOSTS.has(url.hostname) ? url.hostname : null;
    const origin = request.headers.get("origin");
    const legacyOrigin = origin !== null && LEGACY_ORIGINS.has(origin) ? origin : null;
    if (!host && !legacyOrigin) return;
    emit({ event: "legacy_origin_request", route: routeClass(url.pathname), ...(host ? { host } : {}), ...(legacyOrigin ? { origin: legacyOrigin } : {}) });
  } catch { /* Count-only. */ }
}
