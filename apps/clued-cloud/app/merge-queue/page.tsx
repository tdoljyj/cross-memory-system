"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { type Session } from "@supabase/supabase-js";
import { supabase } from "../supabase-browser";
import "../contexts/contexts.css";
import "../confirm/owner.css";
import { type Beat, type FleetNode, type NodeStatus, type Train, type TrainView, isPublic, packageLabelOf, parseTrainView, privateRepository,
  timestamp, trainAlerts, trainWarnings } from "./train-view";

// The account setting carries the version the page showed. The train and compute sections (clued_merge_train_view_v1) are
// read independently from the merge slot list and setting; their red and yellow lines are the pure functions of ./train-view.
type Json = Record<string, unknown>;
type Ordering = "fifo" | "priority";
type Setting = { ordering: Ordering; version: number; isDefault: boolean; updatedAt: string | null };
type Entry = { claimId: string; title: string; state: string; position: number; pr: string | null;
  holder: string | null; autoPriority: number | null };
type Queue = { ref: string; entries: Entry[] };
type View = { setting: Setting; queues: Queue[] };
const object = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const MESSAGES: Record<string, string> = {
  direct_human_session_required: "需要你本人直接登录 BeamingFace，授权给应用的登录不能查看或切换合并顺序。",
  merge_queue_setting_session_required: "当前登录缺少会话信息，请退出后重新登录。",
  merge_queue_setting_version_conflict: "合并顺序在你打开页面后被改过，已显示最新状态，请确认后再切换。",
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

function parseSetting(value: unknown): Setting {
  if (!object(value) || (value.ordering !== "fifo" && value.ordering !== "priority") || typeof value.version !== "number")
    throw new RequestFailure("服务返回了无法识别的结果。");
  return { ordering: value.ordering, version: value.version, isDefault: value.default === true,
    updatedAt: typeof value.updated_at === "string" ? value.updated_at : null };
}

function parseEntry(value: unknown): Entry {
  if (!object(value) || typeof value.claim_id !== "string" || typeof value.position !== "number")
    throw new RequestFailure("服务返回了无法识别的结果。");
  return { claimId: value.claim_id, title: typeof value.task_title === "string" ? value.task_title : "（没有标题的任务）",
    state: typeof value.state === "string" ? value.state : "", position: value.position,
    pr: typeof value.bound_pr === "string" ? value.bound_pr : null,
    holder: typeof value.holder_label === "string" ? value.holder_label : null,
    autoPriority: typeof value.auto_priority === "number" ? value.auto_priority : null };
}

function parseView(value: Json): View {
  if (!Array.isArray(value.queues)) throw new RequestFailure("服务返回了无法识别的结果。");
  return { setting: parseSetting(value.setting), queues: value.queues.map((queue) => {
    if (!object(queue) || typeof queue.ref !== "string" || !Array.isArray(queue.entries))
      throw new RequestFailure("服务返回了无法识别的结果。");
    return { ref: queue.ref, entries: queue.entries.map(parseEntry) };
  }) };
}

// merge:<owner>/<name>:<branch> in plain words.
function queueName(ref: string): string {
  const match = /^merge:([^:]+):(.+)$/.exec(ref);
  return match ? match[1] + " 的 " + match[2] + " 分支" : ref;
}

const ORDERING_TITLE: Record<Ordering, string> = { fifo: "按排队先后", priority: "按任务优先级" };
const MINUTE = 60_000;
const SHANGHAI_TIME = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});
const SIDE: Record<string, string> = { hosted: "托管机", node: "节点 runner" };
const NODE_STATUS: Record<NodeStatus, string> = { in_shift: "在班", not_installed: "未装", delisted: "摘牌", off: "不在班" };
const BATCH_STATE: Record<string, string> = { forming: "组批中", sealed: "已封批", waiting_checks: "等检查" };
const MEMBER_STATE: Record<string, string> = { head: "队首", waiting: "等候" };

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
  return <div key={train.repository + ":" + train.branch}>
    <p><strong>{train.repository} 的 {train.branch} 分支</strong></p>
    {train.beat ? renderBeat(train.beat, now) : <p className="context-muted">还没有收到列车一拍的报告。</p>}
    {train.batches.length > 0 && <ul>{train.batches.map((batch) => <li key={batch.id}>
      批 {batch.id.slice(0, 8)} · {BATCH_STATE[batch.state] ?? batch.state} · 成员 {batch.members.map((pr) => "#" + pr).join("、")}
      {Number.isFinite(batch.since) ? " · 已 " + elapsed(batch.since, now) : ""}
    </li>)}</ul>}
    {train.queue.length === 0 ? <p className="context-muted">现在没有成员排队。</p>
      : <ol>{train.queue.map((member) => <li key={member.pr}>
        #{member.pr} · {MEMBER_STATE[member.state] ?? member.state}
        {Number.isFinite(member.queuedAt) ? " · 入队 " + elapsed(member.queuedAt, now) : ""}
      </li>)}</ol>}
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
    {node.packageVersion !== null ? " · 通用包 " + packageLabelOf(node.packageVersion) : node.status !== "not_installed" && " · 代号未核实"}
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
  const [view, setView] = useState<View | null>(null);
  const [train, setTrain] = useState<TrainView | "unavailable" | null>(null);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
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
      setView(null); setTrain(null); setError(""); setNotice(""); setWorking(false);
    });
    return () => { disposed = true; ++lifetime.current; data.subscription.unsubscribe(); };
  }, []);

  useEffect(() => {
    if (session) void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session?.user.id]);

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
      const value = parseTrainView(await rpc("clued_merge_train_view_v1", {}));
      if (epoch.current === generation) setTrain(value);
    } catch {
      if (epoch.current === generation) setTrain("unavailable");
    } finally {
      if (trainRequest.current === generation) trainRequest.current = null;
    }
  }

  async function load(keepMessages = false) {
    const generation = epoch.current;
    setWorking(true);
    if (!keepMessages) { setError(""); setNotice(""); }
    try {
      const value = parseView(await rpc("clued_merge_queue_v1", {}));
      if (epoch.current === generation) setView(value);
    } catch (failure) {
      if (epoch.current === generation) setError(failure instanceof RequestFailure ? failure.message : "暂时无法读取合并排队。");
    } finally { if (epoch.current === generation) setWorking(false); }
  }

  async function turn(ordering: Ordering) {
    if (!current.current || working || !view) return;
    const generation = epoch.current;
    setWorking(true); setError(""); setNotice("");
    let reload = false;
    try {
      const value = await rpc("clued_merge_queue_ordering_set_v1", { ordering, base_version: view.setting.version });
      if (epoch.current !== generation) return;
      const setting = parseSetting(value);
      setView((previous) => previous ? { ...previous, setting } : previous);
      setNotice("已保存设置：" + ORDERING_TITLE[setting.ordering] + "。");
      reload = true;
    } catch (failure) {
      if (epoch.current !== generation) return;
      setError(failure instanceof RequestFailure ? failure.message : "结果未知，请刷新页面核对。");
      reload = true;
    } finally { if (epoch.current === generation) setWorking(false); }
    if (reload && epoch.current === generation) await load(true);
  }

  const setting = view?.setting ?? null;
  const other: Ordering = setting?.ordering === "priority" ? "fifo" : "priority";
  return <main className="context-page owner-confirm">
    <header><Link href="/">BeamingFace</Link> <Link href="/work-claims">谁在做哪个任务</Link> <Link href="/agent-messages">Agent 消息</Link></header>
    <h1>合并排队</h1>
    {!ready ? <p role="status">正在读取登录状态…</p> : !session ? <p><Link href="/">登录 BeamingFace</Link> 后管理合并排队。</p> : <>
      <p className="context-muted">已登录 {session.user.email || session.user.id}</p>
      {train === null ? <p role="status">正在读取列车与算力…</p>
        : train === "unavailable" ? <p role="status">暂时读不到列车与算力</p>
        : renderTrainView(train)}
      <section aria-label="合并顺序" className="owner-note">
        <h2>合并顺序开关</h2>
        <p className="context-muted">这里只保存你的设置；托管列车实际按入队先后合入，不读这个开关。</p>
        {setting === null ? <p role="status">{working ? "正在读取…" : "暂未读到合并顺序。"}</p> : <>
          <p>现在：<strong>{ORDERING_TITLE[setting.ordering]}</strong>{setting.isDefault ? "（默认）" : ""}</p>
          {setting.updatedAt && <p className="context-muted">上次更改：{timeLabel(timestamp(setting.updatedAt), Date.now())}</p>}
          <div className="owner-actions">
            <button type="button" disabled={working} onClick={() => void turn(other)}>改为{ORDERING_TITLE[other]}</button>
          </div>
        </>}
      </section>
      {view && <section aria-label="合并位队列">
        <h2>合并位队列</h2>
        {view.queues.length === 0 ? <p className="context-muted">现在没有 PR 持有或等待合并位。</p> : view.queues.map((queue) =>
          <div key={queue.ref}>
            <p><strong>{queueName(queue.ref)}</strong></p>
            <ol>
              {queue.entries.map((entry) => <li key={entry.claimId}>
                {entry.state === "head" ? "第一位，正在合并" : "第 " + entry.position + " 位，等候"}
                {" · "}{entry.title}
                {entry.pr ? " · 拉取请求 " + entry.pr : " · 还没有拉取请求"}
                {" · 自动优先级 "}{entry.autoPriority === null ? "无" : String(entry.autoPriority)}
                {entry.holder ? " · " + entry.holder : ""}
              </li>)}
            </ol>
          </div>)}
      </section>}
      <button type="button" disabled={working} onClick={() => { void load(); void loadTrain(); }}>刷新</button>
      {notice && <p role="status">{notice}</p>}
      {error && <p role="alert">{error}</p>}
    </>}
  </main>;
}
