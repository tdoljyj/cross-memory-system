"use client";

import { Suspense, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { type Session } from "@supabase/supabase-js";
import { supabase } from "../supabase-browser";
import "../contexts/contexts.css";
import "../confirm/owner.css";
import "./board.css";

// Generic task board of one project (migration 20261223130000, Task 3f060b53).
// Read-only: it offers no control that changes a task. The completed column is
// read only when expanded, and each column pages on its own.
type Json = Record<string, unknown>;
type Task = { id: string; title: string; priority: number; owner: string | null; ownerWaiting: boolean };
type Column = { key: string; total: number; tasks: Task[] };
type Board = { kind: "ok"; name: string; columns: Column[] } | { kind: "moved"; target: string } | { kind: "missing" };
const object = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const NAMES: Record<string, string> = { in_progress: "进行中", blocked: "卡住", next: "接下来", later: "以后",
  unsorted: "未分栏", completed: "已完成" };
const FAILED = "读取失败，请重试。";
class RequestFailure extends Error {}

function parseColumns(value: unknown): Column[] {
  if (!Array.isArray(value)) throw new RequestFailure(FAILED);
  return value.map((column): Column => {
    if (!object(column) || typeof column.key !== "string" || !Array.isArray(column.tasks)) throw new RequestFailure(FAILED);
    return { key: column.key, total: Number(column.total), tasks: column.tasks.map((task): Task => {
      if (!object(task) || typeof task.id !== "string") throw new RequestFailure(FAILED);
      return { id: task.id, title: String(task.title ?? ""), priority: Number(task.priority ?? 0),
        owner: object(task.owner) && typeof task.owner.label === "string" ? task.owner.label : null,
        ownerWaiting: task.owner_waiting === true };
    }) };
  });
}

async function read(input: Json): Promise<Board> {
  let result: { data: unknown; error: { message?: string } | null };
  try {
    result = await supabase.rpc("whimwren_project_board_v1", { p_input: input });
  } catch { throw new RequestFailure(FAILED); }
  if (result.error) throw new RequestFailure(result.error.message === "direct_human_session_required"
    ? "需要你本人直接登录 Whimwren，授权给应用的登录不能查看。" : FAILED);
  const value = result.data;
  if (!object(value)) throw new RequestFailure(FAILED);
  if (value.status === "moved" && typeof value.project_id === "string") return { kind: "moved", target: value.project_id };
  if (value.status === "rejected" && value.error_code === "project_not_found") return { kind: "missing" };
  if (value.status !== "ok" || !object(value.project)) throw new RequestFailure(FAILED);
  return { kind: "ok", name: String(value.project.name ?? ""), columns: parseColumns(value.columns) };
}

function ProjectBoard() {
  const project = useSearchParams().get("project");
  const [session, setSession] = useState<Session | null>(null);
  const [ready, setReady] = useState(false);
  const [board, setBoard] = useState<Board | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const current = useRef<Session | null>(null);
  // Changes with the account and with the project, so late answers are dropped.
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
      setBoard(null); setExpanded(false); setError(""); setWorking(false);
    });
    return () => { disposed = true; ++lifetime.current; data.subscription.unsubscribe(); };
  }, []);

  useEffect(() => {
    ++epoch.current;
    setBoard(null); setExpanded(false); setError(""); setWorking(false);
    if (session && project) void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session?.user.id, project]);

  async function load() {
    const generation = epoch.current;
    setWorking(true); setError(""); setExpanded(false);
    try {
      const value = await read({ project_id: project });
      if (epoch.current === generation) setBoard(value);
    } catch (failure) {
      if (epoch.current === generation) setError(failure instanceof RequestFailure ? failure.message : FAILED);
    } finally { if (epoch.current === generation) setWorking(false); }
  }

  // Reads one column from the given position and adds it to that column only.
  async function more(key: string, offset: number) {
    if (working) return;
    const generation = epoch.current;
    setWorking(true); setError("");
    try {
      const value = await read(offset ? { project_id: project, column: key, offset } : { project_id: project, column: key });
      if (epoch.current !== generation) return;
      if (value.kind !== "ok") { setBoard(value); return; }
      const added = value.columns.find(column => column.key === key);
      if (!added) throw new RequestFailure(FAILED);
      setBoard(previous => previous?.kind !== "ok" ? previous : { ...previous, columns: previous.columns.map(column => {
        if (column.key !== key) return column;
        const kept = column.tasks.slice(0, offset);
        const seen = new Set(kept.map(task => task.id));
        return { key, total: added.total, tasks: [...kept, ...added.tasks.filter(task => !seen.has(task.id))] };
      }) });
    } catch (failure) {
      if (epoch.current === generation) setError(failure instanceof RequestFailure ? failure.message : FAILED);
    } finally { if (epoch.current === generation) setWorking(false); }
  }

  function toggle(column: Column) {
    if (!expanded && column.tasks.length === 0 && column.total > 0) void more(column.key, 0);
    setExpanded(!expanded);
  }

  function section(column: Column) {
    const collapsed = column.key === "completed" && !expanded;
    return <section key={column.key} className="board-column" aria-label={NAMES[column.key] ?? column.key}>
      <h2>{NAMES[column.key] ?? column.key} <span className="context-muted">{column.total}</span></h2>
      {column.key === "completed" && column.total > 0 &&
        <button type="button" disabled={working} onClick={() => toggle(column)}>{expanded ? "收起" : "展开"}</button>}
      {column.total === 0 && <p className="context-muted">暂无</p>}
      {!collapsed && <>
        <ul>{column.tasks.map(task => <li key={task.id}>
          <Link href={`/tasks?id=${task.id}`}>{task.title}</Link>
          <p className="context-muted">
            {task.priority > 0 && <span>优先级 {task.priority}</span>}
            <span>{task.owner === null ? "未认领" : task.owner + "（认领中）"}</span>
            {task.ownerWaiting && <span className="board-waiting">等你处理</span>}
          </p>
        </li>)}</ul>
        {column.tasks.length > 0 && column.tasks.length < column.total &&
          <button type="button" disabled={working} onClick={() => void more(column.key, column.tasks.length)}>加载更多</button>}
      </>}
    </section>;
  }

  function body() {
    if (!project || board?.kind === "missing") return <p>找不到这个项目。</p>;
    if (board?.kind === "moved") return <p>这个项目已合并到另一个项目。<Link href={`/board?project=${board.target}`}>打开合并后的看板</Link></p>;
    if (!board) return working ? <p role="status">正在读取…</p> : null;
    return <>
      <h1>{board.name} 的任务看板</h1>
      {board.columns.every(column => column.total === 0) && <p>这个项目还没有任务。</p>}
      <div className="board-columns">{board.columns.map(section)}</div>
      <p className="context-muted">是否现行以任务详情为准。</p>
    </>;
  }

  return <main className="context-page owner-confirm board-page">
    <header><Link href="/">Whimwren</Link> <Link href="/projects">&lt; 全部项目</Link></header>
    {!ready ? <p role="status">正在读取登录状态…</p> : !session ? <p><Link href="/">登录 Whimwren</Link> 后可查看项目。</p> : <>
      {error && <p role="alert">{error} <button type="button" disabled={working} onClick={() => void load()}>重试</button></p>}
      {body()}
    </>}
  </main>;
}

export default function BoardPage() {
  return (
    <Suspense fallback={<main className="context-page owner-confirm board-page"><header><Link href="/">Whimwren</Link> <Link href="/projects">&lt; 全部项目</Link></header><p role="status">正在读取…</p></main>}>
      <ProjectBoard />
    </Suspense>
  );
}
