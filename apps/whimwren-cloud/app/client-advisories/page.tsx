"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { type Session } from "@supabase/supabase-js";
import { supabase } from "../supabase-browser";
import "../contexts/contexts.css";
import "../confirm/owner.css";

// Client advisories (Tasks 85bd3d6d + 210ac820, batch 1): which installations
// are behind — a host that cached an old tool list, a local allowlist holding
// tools back, an old Skill — and the Owner's confirm/snooze/suppress marks.
// The server computes the advisories on resume; this page only reads them and
// records the Owner's disposition. A false-positive mark is also how batch 1
// measures its misreport rate.
type Json = Record<string, unknown>;
type Advisory = {
  rowId: string; kind: string; severity: string; action: string;
  message: string; ownerState: string; notify: boolean;
  firstSeen: string | null; lastSeen: string | null;
};
type Installation = {
  key: string; hostKind: string; source: string; agentName: string;
  skillSummary: string; lastSeen: string | null; lastReport: string | null;
  expired: boolean; advisories: Advisory[];
};
const object = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown) => typeof value === "string" ? value : "";
const SEVERITY_LABELS: Record<string, string> = { high: "重要", normal: "一般", low: "提示" };
const OWNER_STATE_LABELS: Record<string, string> = {
  acknowledged: "已确认（7 天内不再提醒）", suppressed: "已标记有意如此（不再提醒）",
  false_positive: "已标记误报（不再提醒）",
};

class RequestFailure extends Error {}

async function rpc(input: Json): Promise<Json> {
  let result: { data: unknown; error: { message?: string } | null };
  try {
    result = await supabase.rpc("whimwren_client_advisories_owner_v1", { p_input: input });
  } catch { throw new RequestFailure("网络请求未完成，请刷新后查看结果。"); }
  if (result.error) throw new RequestFailure("请求被拒绝（" + (result.error.message ?? "未知原因") + "）。");
  if (!object(result.data)) throw new RequestFailure("服务返回了无法识别的结果。");
  if (result.data.status === "rejected") throw new RequestFailure("这条提醒已经不存在了，请刷新。");
  if (result.data.status !== "ok" || !Array.isArray(result.data.installations)) {
    throw new RequestFailure("服务返回了无法识别的结果。");
  }
  return result.data;
}

function parse(value: Json): Installation[] {
  return (value.installations as unknown[]).filter(object).map((item) => ({
    key: text(item.binding_id) + ":" + text(item.installation_id),
    hostKind: text(item.host_kind) || "other",
    source: text(item.source),
    agentName: text(item.agent_name) || text(item.vendor),
    skillSummary: Array.isArray(item.skill_summary)
      ? item.skill_summary.filter(object)
        .map((entry) => text(entry.id) + " " + text(entry.version)).join("、")
      : "",
    lastSeen: text(item.last_seen_at) || null,
    lastReport: text(item.last_report_at) || null,
    expired: item.expired === true,
    advisories: (Array.isArray(item.advisories) ? item.advisories : []).filter(object).map((a) => ({
      rowId: text(a.row_id), kind: text(a.kind), severity: text(a.severity),
      action: text(a.action), message: text(a.owner_message),
      ownerState: text(a.owner_state), notify: a.notify === true,
      firstSeen: text(a.first_seen_at) || null, lastSeen: text(a.last_seen_at) || null,
    })),
  }));
}

export default function ClientAdvisoriesPage() {
  const [session, setSession] = useState<Session | null>(null);
  const [ready, setReady] = useState(false);
  const [installations, setInstallations] = useState<Installation[] | null>(null);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const current = useRef<Session | null>(null);
  const epoch = useRef(0);

  useEffect(() => {
    const lifetime = epoch;
    let disposed = false;
    const { data } = supabase.auth.onAuthStateChange((_event, next) => {
      if (disposed) return;
      const changed = current.current?.user.id !== next?.user.id;
      current.current = next; setSession(next); setReady(true);
      if (!changed) return;
      ++epoch.current;
      setInstallations(null); setError(""); setNotice(""); setWorking(false);
      if (next) void load();
    });
    return () => { disposed = true; ++lifetime.current; data.subscription.unsubscribe(); };
  }, []);

  async function load() {
    const generation = epoch.current;
    // Yield once so the sign-in effect does not set state synchronously.
    await Promise.resolve();
    if (epoch.current !== generation) return;
    setWorking(true); setError("");
    try {
      const value = parse(await rpc({ action: "list" }));
      if (epoch.current === generation) setInstallations(value);
    } catch (failure) {
      if (epoch.current === generation) {
        setInstallations(null);
        setError(failure instanceof RequestFailure ? failure.message : "暂时无法读取客户端提醒。");
      }
    } finally { if (epoch.current === generation) setWorking(false); }
  }

  async function act(action: string, rowId: string, done: string) {
    if (!current.current || working) return;
    const generation = epoch.current;
    setWorking(true); setError(""); setNotice("");
    try {
      const value = parse(await rpc({ action, row_id: rowId }));
      if (epoch.current === generation) { setInstallations(value); setNotice(done); }
    } catch (failure) {
      if (epoch.current === generation) {
        setError(failure instanceof RequestFailure ? failure.message : "操作未完成，请刷新后查看结果。");
      }
    } finally { if (epoch.current === generation) setWorking(false); }
  }

  const open = (installations ?? []).reduce(
    (sum, item) => sum + item.advisories.filter((a) => a.notify).length, 0);

  return (
    <main>
      <p><Link href="/">← Whimwren</Link></p>
      <h1>客户端提醒</h1>
      <p>
        哪台设备上的 Whimwren 落后了：宿主缓存了旧工具表、本地 allowlist 挡住了工具、
        Skill 不是新版，都会出现在这里。提醒由服务端在会话恢复时算出；确认后 7 天内
        不再提醒，有意如此或误报可以标记抑制，随时可撤销。
      </p>
      {!ready ? <p>正在确认登录状态…</p> : !session ? (
        <p>请先登录 Whimwren，再查看客户端提醒。</p>
      ) : (
        <>
          {error ? <p role="alert">{error}</p> : null}
          {notice ? <p>{notice}</p> : null}
          {installations === null ? (
            <p>{working ? "正在读取…" : "暂时无法读取。"}</p>
          ) : installations.length === 0 ? (
            <p>还没有设备上报过客户端状态。装有新版 Skill 或插件的会话恢复时会上报，之后这里会显示每台设备是否最新。</p>
          ) : (
            <>
              <p>{open > 0 ? `有 ${open} 条提醒待处理。` : "没有待处理的提醒。"}</p>
              {installations.map((item) => (
                <section key={item.key}>
                  <h2>
                    {item.agentName || item.hostKind}
                    {item.expired ? "（超过 30 天未见，已过期）" : ""}
                  </h2>
                  <p>
                    宿主：{item.hostKind}
                    {item.skillSummary ? `；已装：${item.skillSummary}` : ""}
                    {item.lastReport ? `；最近上报：${item.lastReport}` : "；尚未上报"}
                  </p>
                  {item.advisories.length === 0 ? <p>没有未解决的提醒。</p> : (
                    <ul>
                      {item.advisories.map((advisory) => (
                        <li key={advisory.rowId}>
                          <p>
                            [{SEVERITY_LABELS[advisory.severity] ?? advisory.severity}] {advisory.message}
                          </p>
                          <p>
                            首次发现：{advisory.firstSeen ?? "未知"}；最近一次：{advisory.lastSeen ?? "未知"}
                            {OWNER_STATE_LABELS[advisory.ownerState]
                              ? `；${OWNER_STATE_LABELS[advisory.ownerState]}` : ""}
                          </p>
                          <p>
                            <button type="button" disabled={working}
                              onClick={() => void act("confirm", advisory.rowId, "已确认，7 天内不再提醒这条。")}>
                              知道了，7 天后再说
                            </button>{" "}
                            <button type="button" disabled={working}
                              onClick={() => void act("suppress", advisory.rowId, "已标记有意如此，不再提醒这条。")}>
                              有意如此，不再提醒
                            </button>{" "}
                            <button type="button" disabled={working}
                              onClick={() => void act("false_positive", advisory.rowId, "已标记误报，不再提醒这条。")}>
                              这是误报
                            </button>{" "}
                            {advisory.ownerState !== "none" ? (
                              <button type="button" disabled={working}
                                onClick={() => void act("clear", advisory.rowId, "已撤销标记，这条会重新提醒。")}>
                                撤销标记
                              </button>
                            ) : null}
                          </p>
                        </li>
                      ))}
                    </ul>
                  )}
                </section>
              ))}
            </>
          )}
          <p>
            <button type="button" disabled={working} onClick={() => void load()}>刷新</button>
          </p>
        </>
      )}
    </main>
  );
}
