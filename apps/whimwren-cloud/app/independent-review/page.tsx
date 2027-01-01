"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { type Session } from "@supabase/supabase-js";
import { supabase } from "../supabase-browser";
import "../contexts/contexts.css";
import "../confirm/owner.css";

// Owner-managed account policy; default-on is supplied by the service, never
// guessed by the page. Native CAS and account epochs protect every update.
type Json = Record<string, unknown>;
type Setting = { enabled: boolean; version: number; isDefault: boolean; updatedAt: string | null };
type GateMode = "off" | "warn" | "enforce";
type Gate = { mode: GateMode; effective: GateMode; version: number; isDefault: boolean };
const GATE_LABELS: Record<GateMode, string> = { off: "关闭（不查审核）", warn: "只提醒（不拒绝）", enforce: "强制（未审核拒绝准入）" };
const object = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const MESSAGES: Record<string, string> = {
  direct_human_session_required: "需要你本人直接登录 Whimwren，授权给应用的登录不能切换这个开关。",
  independent_review_setting_session_required: "当前登录缺少会话信息，请退出后重新登录。",
  independent_review_setting_version_conflict: "开关在你打开页面后被改过，已显示最新状态，请确认后再切换。",
  independent_review_gate_version_conflict: "审核门在你打开页面后被改过，已显示最新状态，请确认后再切换。",
  independent_review_gate_session_required: "当前登录缺少会话信息，请退出后重新登录。",
};
class RequestFailure extends Error {}

async function rpc(name: string, input: Json): Promise<Json> {
  let result: { data: unknown; error: { message?: string; code?: string } | null };
  try {
    result = await supabase.rpc(name, { p_input: input });
  } catch { throw new RequestFailure("网络请求未完成，请刷新后查看结果。"); }
  if (result.error) {
    const code = result.error.message ?? "";
    throw new RequestFailure(MESSAGES[code] ?? (result.error.code ? "请求被拒绝（" + code + "）。" : "网络请求未完成，请刷新后查看结果。"));
  }
  const value = result.data;
  if (!object(value)) throw new RequestFailure("服务返回了无法识别的结果。");
  if (value.status === "rejected" || value.status === "failed") {
    const code = typeof value.error_code === "string" ? value.error_code : String(value.status);
    throw new RequestFailure(MESSAGES[code] ?? "请求被拒绝（" + code + "）。");
  }
  return value;
}

function parse(value: Json, status: "ok" | "committed"): Setting {
  if (value.status !== status || (status === "committed" && typeof value.changed !== "boolean") ||
    typeof value.enabled !== "boolean" || !Number.isSafeInteger(value.version) || Number(value.version) < 0) throw new RequestFailure("服务返回了无法识别的结果。");
  return { enabled: value.enabled, version: Number(value.version), isDefault: value.default === true,
    updatedAt: typeof value.updated_at === "string" ? value.updated_at : null };
}

function parseGate(value: Json, status: "ok" | "committed"): Gate {
  const modes = ["off", "warn", "enforce"];
  if (value.status !== status || (status === "committed" && typeof value.changed !== "boolean") ||
    !modes.includes(String(value.gate)) || !modes.includes(String(value.effective_gate)) ||
    !Number.isSafeInteger(value.version) || Number(value.version) < 0) throw new RequestFailure("服务返回了无法识别的结果。");
  return { mode: value.gate as GateMode, effective: value.effective_gate as GateMode,
    version: Number(value.version), isDefault: value.default === true };
}

export default function IndependentReviewPage() {
  const [session, setSession] = useState<Session | null>(null);
  const [ready, setReady] = useState(false);
  const [setting, setSetting] = useState<Setting | null>(null);
  const [gate, setGate] = useState<Gate | null>(null);
  const [working, setWorking] = useState(false);
  const [gateWorking, setGateWorking] = useState(false);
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
      setSetting(null); setGate(null); setError(""); setNotice(""); setWorking(false); setGateWorking(false);
    });
    return () => { disposed = true; ++lifetime.current; data.subscription.unsubscribe(); };
  }, []);

  async function loadGate(generation: number) {
    setGate(null); setGateWorking(true);
    try {
      const value = parseGate(await rpc("whimwren_independent_review_gate_v1", {}), "ok");
      if (epoch.current === generation) setGate(value);
    } catch (failure) {
      if (epoch.current === generation) { setGate(null); setError(failure instanceof RequestFailure ? failure.message : "暂时无法读取审核门状态。"); }
    } finally { if (epoch.current === generation) setGateWorking(false); }
  }

  async function load(keepMessages = false) {
    const generation = epoch.current;
    void loadGate(generation);
    setSetting(null); setWorking(true);
    if (!keepMessages) { setError(""); setNotice(""); }
    try {
      const value = parse(await rpc("whimwren_independent_review_setting_v1", {}), "ok");
      if (epoch.current === generation) setSetting(value);
    } catch (failure) {
      if (epoch.current === generation) { setSetting(null); setError(failure instanceof RequestFailure ? failure.message : "暂时无法读取开关状态。"); }
    } finally { if (epoch.current === generation) setWorking(false); }
  }

  useEffect(() => {
    if (session) void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session?.user.id]);

  async function turn(enabled: boolean) {
    if (!current.current || working || !setting) return;
    const generation = epoch.current;
    setWorking(true); setError(""); setNotice("");
    let reload = false;
    try {
      const value = await rpc("whimwren_independent_review_setting_set_v1", { enabled, base_version: setting.version });
      if (epoch.current !== generation) return;
      setSetting(parse(value, "committed"));
      setNotice(enabled ? "已开启自动授权，后续审核不再逐次询问。"
        : "已关闭自动授权，后续审核按任务的明确许可进行。"
          + (gate?.mode === "enforce" ? "独立审核准入门同步降为只提醒（warn），不再拒绝未审核的 PR；重新开启自动授权后恢复强制。" : ""));
    } catch (failure) {
      if (epoch.current !== generation) return;
      setError(failure instanceof RequestFailure ? failure.message : "结果未知，请刷新页面核对。");
      reload = true;
    } finally { if (epoch.current === generation) setWorking(false); }
    if (reload && epoch.current === generation) await load(true);
  }

  async function turnGate(mode: GateMode) {
    if (!current.current || gateWorking || !gate || gate.mode === mode) return;
    const generation = epoch.current;
    setGateWorking(true); setError(""); setNotice("");
    let reload = false;
    try {
      const value = await rpc("whimwren_independent_review_gate_set_v1", { mode, base_version: gate.version });
      if (epoch.current !== generation) return;
      const next = parseGate(value, "committed");
      setGate(next);
      setNotice("独立审核准入门已设为" + GATE_LABELS[next.mode] + "，当前生效：" + GATE_LABELS[next.effective] + "。");
    } catch (failure) {
      if (epoch.current !== generation) return;
      setError(failure instanceof RequestFailure ? failure.message : "结果未知，请刷新页面核对。");
      reload = true;
    } finally { if (epoch.current === generation) setGateWorking(false); }
    if (reload && epoch.current === generation) await loadGate(generation);
  }

  return <main className="context-page owner-confirm">
    <header><Link href="/">Whimwren</Link> <Link href="/grants">我的授权</Link> <Link href="/work-claims">谁在做哪个任务</Link></header>
    <h1>独立审核自动授权</h1>
    <p className="context-muted">默认打开。Agent 可以在你已授权的工作范围内直接安排独立审核、收集结论和复审，不用每次来问你是否允许。</p>
    <p className="context-muted">审核者须独立、只读，并遵守任务已有的范围、预算和先给你确认等要求。审核通过本身不批准修改、合并、部署或发布。</p>
    <p className="context-muted">关闭后，后续审核需要该任务的明确许可。已完成的结论会保留；这个设置不会撤销已经启动的审核。只有你本人登录 Whimwren 才能切换，Agent 改不了。</p>
    {!ready ? <p role="status">正在读取登录状态…</p> : !session ? <p><Link href="/">登录 Whimwren</Link> 后管理独立审核。</p> : <>
      <p className="context-muted">已登录 {session.user.email || session.user.id}</p>
      <section aria-label="开关" className="owner-note">
        {setting === null ? <p role="status">{working ? "正在读取…" : "暂未读到开关状态。"}</p> : <>
          <p><strong>{setting.enabled ? "已打开" : "已关闭"}</strong>{setting.isDefault ? "（默认）" : ""}</p>
          {setting.updatedAt && <p className="context-muted">上次更改：{new Date(setting.updatedAt).toLocaleString("zh-CN")}</p>}
          <div className="owner-actions">
            <button type="button" role="switch" aria-label="独立审核自动授权" aria-checked={setting.enabled} disabled={working} onClick={() => void turn(!setting.enabled)}>
              {setting.enabled ? "关闭自动授权" : "开启自动授权"}</button>
          </div>
        </>}
      </section>
      <section aria-label="独立审核准入门" className="owner-note">
        <h2>独立审核准入门</h2>
        <p className="context-muted">管 PR 准入要不要另一条连接对 exact head 的审核回执：关闭不查；只提醒记录但不拒绝；强制时未审核、审核过期或审核 fail 的 PR 被准入拒绝。默认关闭，只有你本人登录 Whimwren 才能切换，Agent 改不了。</p>
        {gate === null ? <p role="status">{gateWorking ? "正在读取…" : "暂未读到审核门状态。"}</p> : <>
          <p><strong>{GATE_LABELS[gate.mode]}</strong>{gate.isDefault ? "（默认）" : ""}</p>
          <p className="context-muted">当前生效：{GATE_LABELS[gate.effective]}</p>
          {setting && !setting.enabled && gate.mode === "enforce" &&
            <p role="note">独立审核自动授权已关闭，审核门同步降为只提醒（warn），不会拒绝未审核的 PR；重新开启自动授权后恢复强制。</p>}
          <div className="owner-actions">
            {(Object.keys(GATE_LABELS) as GateMode[]).map(mode =>
              <button key={mode} type="button" aria-pressed={gate.mode === mode}
                disabled={gateWorking || gate.mode === mode} onClick={() => void turnGate(mode)}>
                {mode === "off" ? "关闭" : mode === "warn" ? "只提醒" : "强制"}</button>)}
          </div>
        </>}
      </section>
      <button type="button" disabled={working || gateWorking} onClick={() => void load()}>刷新</button>
      {notice && <p role="status">{notice}</p>}
      {error && <p role="alert">{error}</p>}
    </>}
  </main>;
}

