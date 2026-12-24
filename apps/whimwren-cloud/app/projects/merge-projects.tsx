"use client";

import { useEffect, useRef, useState } from "react";

// Merge several projects into one and rename it (Task b6882898). The server merges one source per request
// through the same PATCH /v1/projects/:id the home page uses, so the page sends them strictly one after
// another, each against the target version the previous reply returned, and renames the target last.
type Entry = { id: string; name: string; version: number; aliases: string[]; progress_status: string };
type ItemState = "未开始" | "进行中" | "已完成" | "失败" | "已不在项目列表";
type Item = { id: string; name: string; version: number; state: ItemState };
// A request whose outcome is unknown is sent again unchanged, so the server can replay it instead of writing twice.
type Pending = { id: string; body: string };
type Job = { targetId: string; targetName: string; version: number; sources: Item[]; rename: Item | null;
  pending: Pending | null; stale: boolean; committed: boolean };
type Reply = { status?: string; error_code?: string; error?: string; committed_versions?: Record<string, number>;
  supplemental?: { project?: { version?: number } } };
type View = Pick<Job, "sources" | "rename">;
type Phase = "closed" | "loading" | "select" | "confirm" | "running" | "stopped" | "done";

const LIST_URL = "/v1/projects?limit=200";
const ALL_URL = `${LIST_URL}&include_dismissed=true`;
const OPEN = ["not_started", "active", "paused"];
const ALIAS_LIMIT = 20;
const MESSAGES: Record<string, string> = {
  project_has_active_ci: "项目下还有在用的 CI 节点，不能合并。",
  project_has_ci_repository: "项目登记过 CI 仓库，不能并进别的项目。可以改把它选作保留的项目。",
  merge_alias_limit_exceeded: "合并后旧名会超过 20 个。",
  merge_target_terminal: "保留的项目已完成或归档，不能把未结束的项目并进来。",
  merge_terminal_status_mismatch: "两个项目一个已完成、一个已归档，不能合并。",
  terminal_project_read_only: "项目已完成或归档，不能改名。",
  dismissed_project_read_only: "项目已删除。",
  merged_project_read_only: "项目已经合并过。",
  project_not_active: "项目当前不能修改。",
  project_not_found: "找不到这个项目。",
  rename_alias_limit_exceeded: "旧名已有 20 个，不能再改名。",
  invalid_project_name: "名称无效：至少要有一个文字或数字。",
  direct_human_session_required: "需要你本人直接登录 Whimwren，授权给应用的登录不能合并。",
};

// How the server tells aliases apart (migration 20261224150000): only case and outer spaces do not count.
const spelling = (name: string) => name.trim().toLowerCase();
// The server's normalized name, which a rename keeps as one more alias: spaces and punctuation are dropped.
const normalized = (name: string) => spelling(name).replace(/[\s\p{P}\p{S}]+/gu, "");

// Everything the server would refuse, listed at once so that nothing is merged before a later refusal.
function problems(target: Entry, sources: Entry[], name: string): string[] {
  const found: string[] = [];
  if (!name.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "")) found.push(MESSAGES.invalid_project_name);
  const renaming = name !== target.name;
  const targetOpen = OPEN.includes(target.progress_status);
  if (renaming && !targetOpen) found.push(`“${target.name}”已完成或归档，不能改名。`);
  for (const source of sources) {
    if (targetOpen) continue;
    if (OPEN.includes(source.progress_status)) found.push(`“${source.name}”还没结束，不能并进已完成或归档的“${target.name}”。`);
    else if (source.progress_status !== target.progress_status) {
      found.push(`“${source.name}”和“${target.name}”一个已完成、一个已归档，不能合并。`);
    }
  }
  // The aliases after the last merge, then after the rename: each step has its own limit on the server.
  const aliases = new Set([...target.aliases, ...sources.flatMap(source => [source.name, ...source.aliases])]
    .map(spelling).filter(alias => alias && alias !== spelling(target.name)));
  let count = aliases.size;
  if (renaming) {
    const renamed = new Set(aliases);
    renamed.delete(spelling(name));
    if (spelling(target.name) !== spelling(name)) {
      renamed.add(spelling(target.name));
      if (normalized(target.name) !== spelling(name)) renamed.add(normalized(target.name));
    }
    count = Math.max(count, renamed.size);
  }
  if (count > ALIAS_LIMIT) found.push(`合并后旧名会有 ${count} 个，超过上限 20 个。请少选一些项目。`);
  return found;
}

export default function MergeProjects({ count, disabled, token, onChanged }:
  { count: number; disabled: boolean; token: () => string | null; onChanged: () => void }) {
  const [phase, setPhase] = useState<Phase>("closed");
  const [projects, setProjects] = useState<Entry[]>([]);
  const [targetId, setTargetId] = useState("");
  const [picked, setPicked] = useState<string[]>([]);
  const [name, setName] = useState("");
  const [agreed, setAgreed] = useState(false);
  const [errors, setErrors] = useState<string[]>([]);
  // A copy of the job for rendering; the job itself lives in a ref so that the loop reads what it has just written.
  const [view, setView] = useState<View | null>(null);
  const job = useRef<Job | null>(null);
  const running = useRef(false);
  // Which opening of the panel a list reply belongs to; cancelling moves on, so a late reply is dropped.
  const opening = useRef(0);
  // Leaving the page or changing account unmounts the panel; no further request may be sent after that.
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const redraw = (current: Job) => setView({ sources: current.sources.map(item => ({ ...item })),
    rename: current.rename && { ...current.rename } });

  async function list(url: string): Promise<Entry[] | null> {
    try {
      const response = await fetch(url, { headers: { authorization: `Bearer ${token() ?? ""}` } });
      const result = await response.json() as { projects?: unknown } | null;
      return response.ok && Array.isArray(result?.projects) ? result.projects as Entry[] : null;
    } catch { return null; }
  }

  async function start() {
    job.current = null;
    setPhase("loading"); setErrors([]); setTargetId(""); setPicked([]); setName(""); setAgreed(false);
    const request = ++opening.current;
    const loaded = await list(LIST_URL);
    if (request !== opening.current) return;
    if (!loaded) { setErrors(["读取失败，请取消后重试。"]); return; }
    setProjects(loaded); setPhase("select");
  }

  const target = projects.find(project => project.id === targetId);
  const sources = projects.filter(project => project.id !== targetId && picked.includes(project.id));
  const newName = name.trim();
  const renaming = !!target && newName !== target.name;

  function choose(project: Entry) {
    setTargetId(project.id); setName(project.name); setErrors([]);
    setPicked(previous => previous.filter(id => id !== project.id));
  }

  function review() {
    if (!target || !sources.length) return;
    const found = problems(target, sources, newName);
    setErrors(found);
    if (!found.length) { setAgreed(false); setPhase("confirm"); }
  }

  async function reason(code: string): Promise<string> {
    if (!code.startsWith("project_name_taken:")) return MESSAGES[code] ?? (code ? `未成功（${code}）。` : "未成功。");
    const id = code.slice("project_name_taken:".length);
    const holder = (await list(ALL_URL))?.find(project => project.id === id);
    return `名称已被项目“${holder?.name ?? id}”使用。`;
  }

  // Versions read again after a refusal; a source that left the list is no longer merged from here.
  async function reload(current: Job): Promise<boolean> {
    const loaded = await list(LIST_URL);
    const found = loaded?.find(project => project.id === current.targetId);
    if (!loaded || !found) return false;
    current.version = found.version;
    for (const item of current.sources) {
      if (item.state === "已完成") continue;
      const source = loaded.find(project => project.id === item.id);
      if (source) { item.version = source.version; item.state = "未开始"; } else item.state = "已不在项目列表";
    }
    current.stale = false;
    return true;
  }

  function stop(current: Job, lines: string[]) {
    redraw(current); setErrors(lines); setPhase("stopped");
    if (current.committed) onChanged();
  }

  // One request: true only when the server says "committed".
  async function send(current: Job, item: Item): Promise<boolean> {
    const merging = item !== current.rename;
    if (!current.pending) {
      const id = merging ? item.id : current.targetId;
      current.pending = { id, body: JSON.stringify(merging
        ? { operation: "merge", project_schema_version: 2, base_version: item.version, idempotency_key: crypto.randomUUID(),
          target_project_id: current.targetId, target_base_version: current.version, merge_reason: "在项目页合并" }
        : { operation: "update", project_schema_version: 2, base_version: current.version,
          idempotency_key: crypto.randomUUID(), mutation: { name: item.name } }) };
    }
    item.state = "进行中"; redraw(current);
    let status = 0;
    let result: Reply = {};
    try {
      const response = await fetch(`/v1/projects/${encodeURIComponent(current.pending.id)}`, { method: "PATCH",
        headers: { authorization: `Bearer ${token() ?? ""}`, "content-type": "application/json" },
        body: current.pending.body });
      status = response.status;
      result = await response.json() as Reply;
    } catch { status = 0; }
    if (!alive.current) return false;
    const what = merging ? `合并“${item.name}”` : "改名";
    const unfinished = merging ? [] : ["合并已完成，改名未成功。可以点“继续”，或关闭后用项目卡片上的“重命名”。"];
    const code = result?.error_code ?? result?.error ?? "";
    const refused = result?.status === "rejected" || result?.status === "failed" || (status >= 400 && !!code);
    if (result?.status === "committed" && status > 0 && status < 300) {
      current.pending = null; current.committed = true; item.state = "已完成";
      const version = result.supplemental?.project?.version ?? result.committed_versions?.[current.targetId];
      if (typeof version === "number") current.version = version; else current.stale = true;
      redraw(current);
      return true;
    }
    item.state = "失败";
    if (status === 0 || status >= 500 || status === 408 || !refused) {
      stop(current, [...unfinished, `${what}的结果还不确定。点“继续”会原样重发，不会重复写入。`]);
      return false;
    }
    current.pending = null; current.stale = true;
    if (code === "project_version_conflict") {
      const loaded = await reload(current);
      stop(current, [...unfinished, loaded ? "项目刚被别处修改，已载入最新内容，请点“继续”。" : "项目刚被别处修改，请点“继续”重新读取。"]);
    } else stop(current, [...unfinished, `${what}：${await reason(code)}`]);
    return false;
  }

  async function run() {
    const current = job.current;
    if (!current || running.current) return;
    running.current = true; redraw(current); setPhase("running"); setErrors([]);
    try {
      for (;;) {
        if (!alive.current) return;
        if (current.stale && !current.pending) {
          if (!await reload(current)) { stop(current, ["读取失败，请点“继续”重试。"]); return; }
          continue;
        }
        const next = current.sources.find(item => item.state !== "已完成" && item.state !== "已不在项目列表")
          ?? (current.rename && current.rename.state !== "已完成" ? current.rename : null);
        if (!next) break;
        if (!await send(current, next)) return;
      }
      redraw(current); setPhase("done"); onChanged();
    } finally { running.current = false; }
  }

  function confirm() {
    if (!target || !agreed) return;
    job.current = { targetId: target.id, targetName: target.name, version: target.version, pending: null,
      stale: false, committed: false,
      sources: sources.map(source => ({ id: source.id, name: source.name, version: source.version, state: "未开始" })),
      rename: renaming ? { id: target.id, name: newName, version: target.version, state: "未开始" } : null };
    void run();
  }

  if (phase === "closed") {
    return count < 2 ? null : <p><button type="button" disabled={disabled} onClick={() => void start()}>合并项目</button></p>;
  }
  const close = () => { opening.current += 1; job.current = null; setPhase("closed"); setErrors([]); };
  const alerts = errors.length > 0 && <div role="alert">{errors.map(line => <p key={line}>{line}</p>)}</div>;

  return <section className="project-merge" aria-label="合并项目">
    <h2>合并项目</h2>
    {phase === "loading" && <>
      {!errors.length && <p role="status">正在读取…</p>}
      <p className="project-merge-buttons"><button type="button" onClick={close}>取消</button></p>
    </>}
    {phase === "select" && <>
      <fieldset>
        <legend>保留哪个项目</legend>
        {projects.map(project => <label key={project.id}>
          <input type="radio" name="merge-target" value={project.id} checked={project.id === targetId} onChange={() => choose(project)} />
          {" "}{project.name}</label>)}
      </fieldset>
      {target && <>
        <fieldset>
          <legend>并进来哪些项目</legend>
          <button type="button" onClick={() => { setPicked(projects.filter(p => p.id !== targetId).map(p => p.id)); setErrors([]); }}>全选其余项目</button>
          {projects.filter(project => project.id !== targetId).map(project => <label key={project.id}>
            <input type="checkbox" value={project.id} checked={picked.includes(project.id)} onChange={event => {
              const checked = event.target.checked;
              setErrors([]);
              setPicked(previous => checked ? [...previous, project.id] : previous.filter(id => id !== project.id));
            }} />{" "}{project.name}</label>)}
        </fieldset>
        <label>合并后的名字 <input type="text" value={name} maxLength={120} onChange={event => { setName(event.target.value); setErrors([]); }} /></label>
      </>}
      <p className="project-merge-buttons">
        <button type="button" disabled={!target || !sources.length || !newName} onClick={review}>下一步</button>
        <button type="button" onClick={close}>取消</button>
      </p>
    </>}
    {phase === "confirm" && target && <>
      <p>将把下面 {sources.length} 个项目并进“{target.name}”{renaming ? `，并改名为“${newName}”` : ""}：</p>
      <ul>{sources.map(source => <li key={source.id}>{source.name}</li>)}</ul>
      <p><strong>合并后不能撤销，也不能再拆开。</strong></p>
      <p>原项目的记录都保留，原来的名字仍能找到这个项目。</p>
      <label><input type="checkbox" checked={agreed} onChange={event => setAgreed(event.target.checked)} /> 我知道合并不能撤销</label>
      <p className="project-merge-buttons">
        <button type="button" disabled={!agreed} onClick={confirm}>{renaming ? "合并并改名" : "合并"}</button>
        <button type="button" onClick={close}>取消</button>
      </p>
    </>}
    {(phase === "running" || phase === "stopped" || phase === "done") && view && <>
      <p role="status">{phase === "done" ? `合并完成${view.rename ? `，现在叫“${view.rename.name}”` : ""}。` : ""}
        已合并 {view.sources.filter(item => item.state === "已完成").length}／{view.sources.length}</p>
      <ul>
        {view.sources.map(item => <li key={item.id}>{item.name}：{item.state}</li>)}
        {view.rename && <li key="rename">改名为“{view.rename.name}”：{view.rename.state}</li>}
      </ul>
      {phase !== "running" && <p className="project-merge-buttons">
        {phase === "stopped" && <button type="button" onClick={() => void run()}>继续</button>}
        <button type="button" onClick={close}>关闭</button>
      </p>}
    </>}
    {alerts}
  </section>;
}
