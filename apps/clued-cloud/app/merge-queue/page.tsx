"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { type Session } from "@supabase/supabase-js";
import { supabase } from "../supabase-browser";
import "../contexts/contexts.css";
import "../confirm/owner.css";
import { type Beat, type FleetNode, type NodeStatus, type Train, type TrainView, isPublic, parseTrainView, privateRepository,
  trainAlerts, trainWarnings, waitingToBoard } from "./train-view";

// The train and compute sections (whimwren_merge_train_view_v1) are the page's only source (who is queued,
// who is on the train); their red and yellow lines are the pure functions of ./train-view. Task 53326f79
// PR-C: the page no longer reads the queue ordering setting; those two page RPCs are dropped by
// migration 20261212050000, so only the train view read stays.
type Json = Record<string, unknown>;
const object = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const MESSAGES: Record<string, string> = {};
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

const MINUTE = 60_000;
const SHANGHAI_TIME = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});
const SIDE: Record<string, string> = { hosted: "托管机", node: "节点 runner" };
const NODE_STATUS: Record<NodeStatus, string> = { in_shift: "在班", not_installed: "未装", delisted: "摘牌", off: "不在班" };
const BATCH_STATE: Record<string, string> = { forming: "组批中", sealed: "已封批", waiting_checks: "等检查" };

function elapsed(at: number, now: number): string {
  return Number.isFinite(at) ? Math.max(0, Math.floor((now - at) / MINUTE)) + " 分钟" : "时长未知";
}

function timeLabel(at: number, now: number): string {
  return Number.isFinite(at) ? SHANGHAI_TIME.format(at) + "（" + elapsed(at, now) + "前）" : "时间未知";
}

function visibilityLabel(visibility: string | null): string {
  if (visibility === null || visibility === "") return "可见性读不到（按公开）";
  return isPublic(visibility) ? "仓库公开" : visibility === "private" ? "仓库私有" : "仓库" + visibility;
}

function renderBeat(beat: Beat, now: number) {
  const placement = beat.placement;
  const side = (value: string) => SIDE[value] ?? value;
  return <>
    <p>最近一拍 {timeLabel(beat.at, now)} · 结果 {beat.outcome} · {visibilityLabel(beat.visibility)}{beat.park ? " · 停放：" + beat.park : ""}</p>
    {placement && <p className="context-muted">
      落点：准入 {side(placement.admission)} · 一拍 {side(placement.trainBeat)} · 上车门轻三项 {side(placement.boarding)}
      {" · 重套件 "}{side(placement.required)}{!isPublic(beat.visibility) && placement.required === "hosted" ? "（兜底）" : ""}
    </p>}
  </>;
}

function renderTrain(train: Train, now: number) {
  const waiting = waitingToBoard(train);
  return <div key={train.repository + ":" + train.branch}>
    <p><strong>{train.repository} 的 {train.branch} 分支</strong></p>
    {train.beat ? renderBeat(train.beat, now) : <p className="context-muted">还没有收到列车一拍的报告。</p>}
    <h3>已上车</h3>
    {train.batches.length === 0 ? <p className="context-muted">没有批在车上</p>
      : <ul aria-label="已上车">{train.batches.map((batch) => <li key={batch.id}>
        批 {batch.testSha ? "S=" + batch.testSha.slice(0, 12) : "S 未定"} · {BATCH_STATE[batch.state] ?? batch.state} · 成员 {batch.members.map((pr) => "#" + pr).join("、")}
        {Number.isFinite(batch.since) ? " · 已 " + elapsed(batch.since, now) : ""}
      </li>)}</ul>}
    <h3>待上车</h3>
    {waiting.length === 0 ? <p className="context-muted">没有成员在等上车</p>
      : <ul aria-label="待上车">{waiting.map((member) => <li key={member.pr}>#{member.pr} · {member.title ?? "未报"}</li>)}</ul>}
    <h3>已合入（近 24 小时）</h3>
    {train.landed.length === 0 ? <p className="context-muted">近 24 小时没有成员合入</p>
      : <ul aria-label="已合入">{train.landed.map((member) => <li key={member.pr}>
        #{member.pr} · 已随批落地{member.testSha ? "（S=" + member.testSha.slice(0, 12) + "）" : ""} · {timeLabel(member.at, now)}
      </li>)}</ul>}
  </div>;
}

// Silence is a fact on the row; only an in-shift node gone silent while the repository is private is a yellow line (train-view).
function renderNode(node: FleetNode, now: number) {
  const heartbeat = !Number.isFinite(node.heartbeatAt) ? "尚无心跳"
    : node.silent ? "已 " + elapsed(node.heartbeatAt, now) + "没有心跳"
    : "心跳 " + timeLabel(node.heartbeatAt, now);
  const runner = node.runnerOnline === null ? "runner 读不到" : node.runnerOnline ? "合格 runner 在线" : "没有合格 runner 在线";
  return <li key={node.name}>
    {node.name} · {NODE_STATUS[node.status]}
    {node.packageVersion !== null ? " · 版本 " + node.packageVersion : node.status !== "not_installed" && " · 版本未核实"}
    {Number.isFinite(node.selfcheckAt) && " · 自检 " + timeLabel(node.selfcheckAt, now)}
    {" · "}{heartbeat}{" · "}{runner}
  </li>;
}

function renderTrainView(view: TrainView) {
  const now = view.observedAt;
  const alerts = trainAlerts(view), warnings = trainWarnings(view);
  const hard = privateRepository(view);
  return <>
    <section aria-label="列车">
      <h2>托管列车（不常驻）</h2>
      <p className="context-muted">合入由托管列车执行，不常驻；下面是列车与算力读数。</p>
      {view.trains.length === 0 ? <p className="context-muted">还没有收到列车一拍的报告。</p> : view.trains.map((train) => renderTrain(train, now))}
      {alerts.map((line) => <p role="alert" key={line}>{line}</p>)}
    </section>
    <section aria-label="算力">
      <h2>{view.qualified === null ? "在班合格节点台数读不到" : "在班合格节点 " + view.qualified + " 台"}</h2>
      <p className="context-muted">{hard ? "仓库私有：在班合格节点是合入硬前提。" : "仓库公开：只作信息。"}</p>
      {view.nodes.length ? <ul>{view.nodes.map((node) => renderNode(node, now))}</ul>
        : <p className="context-muted">没有节点读数。</p>}
      {warnings.map((line) => <p role="status" key={line}>{line}</p>)}
    </section>
  </>;
}

export default function MergeQueuePage() {
  const [session, setSession] = useState<Session | null>(null);
  const [ready, setReady] = useState(false);
  const [train, setTrain] = useState<TrainView | "unavailable" | null>(null);
  const [working, setWorking] = useState(false);
  const current = useRef<Session | null>(null);
  const epoch = useRef(0);
  const trainRequest = useRef<number | null>(null);

  useEffect(() => {
    const lifetime = epoch;
    let disposed = false;
    const { data } = supabase.auth.onAuthStateChange((_event, next) => {
      if (disposed) return;
      const changed = current.current?.user.id !== next?.user.id;
      current.current = next; setSession(next); setReady(true);
      if (!changed) return;
      ++epoch.current;
      setTrain(null); setWorking(false);
    });
    return () => { disposed = true; ++lifetime.current; data.subscription.unsubscribe(); };
  }, []);

  useEffect(() => {
    if (!session) return;
    let timer: ReturnType<typeof setInterval> | undefined;
    function syncPolling() {
      clearInterval(timer);
      if (document.hidden) return;
      void loadTrain();
      timer = setInterval(() => {
        if (!document.hidden) void loadTrain();
      }, MINUTE);
    }
    syncPolling();
    document.addEventListener("visibilitychange", syncPolling);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", syncPolling);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session?.user.id]);

  async function loadTrain() {
    const generation = epoch.current;
    if (!current.current || trainRequest.current === generation) return;
    trainRequest.current = generation;
    try {
      const value = parseTrainView(await rpc("whimwren_merge_train_view_v1", {}));
      if (epoch.current === generation) setTrain(value);
    } catch {
      if (epoch.current === generation) setTrain("unavailable");
    } finally {
      if (trainRequest.current === generation) trainRequest.current = null;
    }
  }

  return <main className="context-page owner-confirm">
    <header><Link href="/">BeamingFace</Link> <Link href="/work-claims">谁在做哪个任务</Link> <Link href="/agent-messages">Agent 消息</Link></header>
    <h1>合并排队</h1>
    {!ready ? <p role="status">正在读取登录状态…</p> : !session ? <p><Link href="/">登录 BeamingFace</Link> 后管理合并排队。</p> : <>
      <p className="context-muted">已登录 {session.user.email || session.user.id}</p>
      {train === null ? <p role="status">正在读取列车与算力…</p>
        : train === "unavailable" ? <p role="status">暂时读不到列车与算力</p>
        : renderTrainView(train)}
      <button type="button" disabled={working} onClick={() => { void loadTrain(); }}>刷新</button>
    </>}
  </main>;
}
