"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { type Session } from "@supabase/supabase-js";
import { supabase } from "../supabase-browser";
import RenameProject from "./rename-project";
import MergeProjects from "./merge-projects";
import "../contexts/contexts.css";
import "../confirm/owner.css";
import "./projects.css";

// Project overview (migration 20261223130000, Task 3f060b53): one card per
// project of the signed-in account, read with one RPC. Test and archived
// projects start collapsed. Changes offered here: the test mark, which affects
// display and nothing else, renaming an unfinished project, and merging projects.
type Json = Record<string, unknown>;
type Project = { id: string; name: string; progressStatus: string; listing: string; updatedAt: string | null;
  inProgress: number; blocked: number; ownerWaiting: number };
const object = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const MESSAGES: Record<string, string> = {
  direct_human_session_required: "需要你本人直接登录 Whimwren，授权给应用的登录不能查看。",
  project_not_found: "找不到这个项目。",
};
class RequestFailure extends Error {}

async function rpc(name: string, input: Json, fallback: string): Promise<Json> {
  let result: { data: unknown; error: { message?: string } | null };
  try {
    result = await supabase.rpc(name, { p_input: input });
  } catch { throw new RequestFailure(fallback); }
  if (result.error) throw new RequestFailure(MESSAGES[result.error.message ?? ""] ?? fallback);
  const value = result.data;
  if (!object(value)) throw new RequestFailure(fallback);
  if (value.status !== "ok") throw new RequestFailure(MESSAGES[String(value.error_code)] ?? fallback);
  return value;
}

function parseOverview(value: Json): { projects: Project[]; unassigned: number } {
  if (!Array.isArray(value.projects)) throw new RequestFailure("读取失败，请重试。");
  const projects = value.projects.map((entry): Project => {
    if (!object(entry) || typeof entry.id !== "string" || !object(entry.counts)) throw new RequestFailure("读取失败，请重试。");
    return { id: entry.id, name: String(entry.name ?? ""), progressStatus: String(entry.progress_status ?? ""),
      listing: entry.listing === "test" ? "test" : "normal",
      updatedAt: typeof entry.updated_at === "string" ? entry.updated_at : null,
      inProgress: Number(entry.counts.in_progress), blocked: Number(entry.counts.blocked),
      ownerWaiting: Number(entry.counts.owner_waiting) };
  });
  return { projects, unassigned: Number(value.unassigned_owner_requests ?? 0) };
}

const when = (value: string | null) => value
  ? new Date(value).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false,
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }) : "—";

export default function ProjectsPage() {
  const [session, setSession] = useState<Session | null>(null);
  const [ready, setReady] = useState(false);
  const [data, setData] = useState<{ projects: Project[]; unassigned: number } | null>(null);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const current = useRef<Session | null>(null);
  const epoch = useRef(0);

  useEffect(() => {
    const lifetime = epoch;
    let disposed = false;
    const { data: listener } = supabase.auth.onAuthStateChange((_event, next) => {
      if (disposed) return;
      const changed = current.current?.user.id !== next?.user.id;
      current.current = next; setSession(next); setReady(true);
      if (!changed) return;
      ++epoch.current;
      setData(null); setError(""); setWorking(false);
    });
    return () => { disposed = true; ++lifetime.current; listener.subscription.unsubscribe(); };
  }, []);

  useEffect(() => {
    if (session) void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session?.user.id]);

  async function load() {
    const generation = epoch.current;
    setWorking(true); setError("");
    try {
      const value = parseOverview(await rpc("whimwren_project_overview_v1", {}, "读取失败，请重试。"));
      if (epoch.current === generation) setData(value);
    } catch (failure) {
      if (epoch.current === generation) setError(failure instanceof RequestFailure ? failure.message : "读取失败，请重试。");
    } finally { if (epoch.current === generation) setWorking(false); }
  }

  async function setListing(project: Project) {
    if (!current.current || working) return;
    const generation = epoch.current;
    setWorking(true); setError("");
    try {
      await rpc("whimwren_project_listing_set_v1",
        { project_id: project.id, listing: project.listing === "test" ? "normal" : "test" }, "保存失败，请重试。");
    } catch (failure) {
      if (epoch.current === generation) {
        setError(failure instanceof RequestFailure ? failure.message : "保存失败，请重试。"); setWorking(false);
      }
      return;
    }
    if (epoch.current === generation) await load();
  }

  function card(project: Project) {
    return <article key={project.id} className="project-card">
      <h2>{project.name}</h2>
      <p className="project-counts">
        <span>进行中 {project.inProgress}</span> <span>卡住 {project.blocked}</span> <span>等你 {project.ownerWaiting}</span>
      </p>
      <p className="context-muted">最近更新 {when(project.updatedAt)}</p>
      <p className="project-actions">
        <Link href={`/board?project=${project.id}`}>打开看板</Link>
        <button type="button" disabled={working} onClick={() => void setListing(project)}>
          {project.listing === "test" ? "取消测试标记" : "标为测试项目"}</button>
      </p>
      {["not_started", "active", "paused"].includes(project.progressStatus) && <RenameProject projectId={project.id} projectName={project.name}
        disabled={working} token={() => current.current?.access_token ?? null} onRenamed={() => void load()} />}
    </article>;
  }

  const projects = data?.projects ?? [];
  const tests = projects.filter(project => project.listing === "test");
  const archived = projects.filter(project => project.listing !== "test" && project.progressStatus === "archived");
  const shown = projects.filter(project => project.listing !== "test" && project.progressStatus !== "archived");

  return <main className="context-page owner-confirm projects-page">
    <header><Link href="/">Whimwren</Link> <Link href="/">返回首页</Link></header>
    <h1>项目</h1>
    {!ready ? <p role="status">正在读取登录状态…</p> : !session ? <p><Link href="/">登录 Whimwren</Link> 后可查看项目。</p> : <>
      {error && <p role="alert">{error} <button type="button" disabled={working} onClick={() => void load()}>重试</button></p>}
      {data === null ? working && <p role="status">正在读取…</p> : <>
        {data.unassigned > 0 && <p><Link href="/grants">另有 {data.unassigned} 条不属于任何项目的待处理</Link></p>}
        {projects.length === 0 && <p>还没有项目。在首页新建一个。</p>}
        <MergeProjects key={session.user.id} count={projects.length} disabled={working}
          token={() => current.current?.access_token ?? null} onChanged={() => void load()} />
        <div className="project-grid">{shown.map(card)}</div>
        {tests.length > 0 && <details><summary>测试项目（{tests.length}）</summary>
          <div className="project-grid">{tests.map(card)}</div></details>}
        {archived.length > 0 && <details><summary>已归档（{archived.length}）</summary>
          <div className="project-grid">{archived.map(card)}</div></details>}
      </>}
      <p className="context-muted">仅统计待你批准的请求。时间为北京时间。</p>
    </>}
  </main>;
}
