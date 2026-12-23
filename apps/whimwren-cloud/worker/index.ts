/** Cloudflare Worker entry point for the vinext-starter template. */
import { handleImageOptimization, DEFAULT_DEVICE_SIZES, DEFAULT_IMAGE_SIZES } from "vinext/server/image-optimization";
import handler from "vinext/server/app-router-entry";
import {
  handleContinuityRequest,
  runStorageJobQueue,
  type ContinuityEnv,
  type StorageJobQueueMessage,
} from "./continuity";

import { delegatedOAuthEnabled, handleDelegatedOAuth, type DelegatedOAuthEnv } from "./delegated-oauth";
import { createPdfExtractorCheckGate, PDF_EXTRACTOR_CHECK_PATH } from "./storage-read-pdf-client";
import { runScheduledTasks } from "./scheduled-registry";
import { OWNER_NOTIFY_WAKE_PATH, runOwnerNotifyScheduled, wakeOwnerNotify } from "./owner-notify";
import { routeStorageOrigin, routeWebOrigin } from "./web-origin-routing.mjs";
import { selectOAuthOrigin, OAuthOriginConfigurationError } from "./oauth-origin.mjs";
import { countLegacyOriginRequest } from "./legacy-usage-count";

/** One per isolate: caches the last check result and allows one check in flight (StorageNormalUse §4.5). */
const pdfExtractorCheck = createPdfExtractorCheckGate();

interface Env extends ContinuityEnv, DelegatedOAuthEnv {
  WHIMWREN_WEB_ORIGINS?: string;
  ASSETS: Fetcher;
  DB: D1Database;
  IMAGES: {
    input(stream: ReadableStream): {
      transform(options: Record<string, unknown>): {
        output(options: { format: string; quality: number }): Promise<{ response(): Response }>;
      };
    };
  };
}

interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException(): void;
}

// Image security config. SVG sources with .svg extension auto-skip the
// optimization endpoint on the client side (served directly, no proxy).
// To route SVGs through the optimizer (with security headers), set
// dangerouslyAllowSVG: true in next.config.js and uncomment below:
// const imageConfig: ImageConfig = { dangerouslyAllowSVG: true };

const legacyWorker = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    // StorageNormalUse §4.5: release-time proof that the PDF_EXTRACTOR binding
    // works (the extractor parses its fixed built-in check PDF outside the user
    // PDF slot; nothing is read from the request, query parameters are ignored;
    // results are cached per isolate, so the public route cannot flood it).
    if (url.pathname === PDF_EXTRACTOR_CHECK_PATH) {
      if (request.method !== "GET") return new Response(null, { status: 405, headers: { allow: "GET" } });
      const check = await pdfExtractorCheck(env.PDF_EXTRACTOR);
      return Response.json(check, { status: check.status === "ok" ? 200 : 503, headers: { "cache-control": "no-store" } });
    }

    const continuityResponse = await handleContinuityRequest(request, env, ctx);
    if (continuityResponse) return continuityResponse;

    if (url.pathname === "/_vinext/image") {
      const allowedWidths = [...DEFAULT_DEVICE_SIZES, ...DEFAULT_IMAGE_SIZES];
      return handleImageOptimization(request, {
        fetchAsset: (path) => env.ASSETS.fetch(new Request(new URL(path, request.url))),
        transformImage: async (body, { width, format, quality }) => {
          const result = await env.IMAGES.input(body).transform(width > 0 ? { width } : {}).output({ format, quality });
          return result.response();
        },
      }, allowedWidths);
    }

    const response = await handler.fetch(request, env, ctx);
    if (url.pathname === "/storage/google/callback") {
      const protectedResponse = new Response(response.body, response);
      protectedResponse.headers.set("cache-control", "no-store");
      protectedResponse.headers.set("referrer-policy", "no-referrer");
      return protectedResponse;
    }
    return response;
  },
};

const worker = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    // 库里的触发器在请求开出（提交）时向这里发一个空的 POST：当场推，不等下一拍。
    // 入口不鉴权：被刷最多多做几次只读的待通知查询，不会多推、错推（同一次请求只送达一次）。
    // 489152fa B8-I0 只计数观察：老域名 Host / 老 Origin 流量；不改行为。
    countLegacyOriginRequest(request);
    const wake = new URL(request.url);
    if (wake.pathname === OWNER_NOTIFY_WAKE_PATH) {
      if (request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
      ctx.waitUntil(wakeOwnerNotify(env));
      return new Response(null, { status: 202, headers: { "cache-control": "no-store" } });
    }
    const storageResponse = routeStorageOrigin(request, env);
    if (storageResponse) return storageResponse;
    try {
      env = selectOAuthOrigin(request, env);
    } catch (error) {
      if (!(error instanceof OAuthOriginConfigurationError)) throw error;
      return Response.json({ error: error.code }, { status: 503,
        headers: { "cache-control": "no-store", "referrer-policy": "no-referrer" } });
    }
    const webResponse = await routeWebOrigin(request, env, (next) => legacyWorker.fetch(next, env, ctx));
    if (webResponse) return webResponse;
    if (delegatedOAuthEnabled(env)) {
      return handleDelegatedOAuth(request, env, ctx as globalThis.ExecutionContext, (next) => legacyWorker.fetch(next, env, ctx));
    }
    return legacyWorker.fetch(request, env, ctx);
  },
  scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext) {
    // 唯一的 cron 是 */10：库里开出请求时由触发器当场唤醒（POST /api/owner-notify/wake），这一拍是重试兜底。
    ctx.waitUntil(runOwnerNotifyScheduled(env));
    return runScheduledTasks(env, ctx);
  },
  async queue(batch: { readonly messages: readonly StorageJobQueueMessage[] }, env: Env) {
    await runStorageJobQueue(batch, env);
  },
};

export default worker;
