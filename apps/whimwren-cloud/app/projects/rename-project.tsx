"use client";

import { useRef, useState } from "react";

// Rename one project (Task c713fafc) through the same PATCH /v1/projects/:id the home page uses. The server
// keeps the old name as an alias and refuses a name another project of the account already holds.
type Entry = { id: string; name: string; version: number; aliases: string[] };
// A request whose outcome is unknown is sent again unchanged, so the server can replay it instead of writing twice.
type Pending = { name: string; version: number; body: string };

const LIST_URL = "/v1/projects?limit=200";
const ALL_URL = `${LIST_URL}&include_dismissed=true`;
const MESSAGES: Record<string, string> = {
  rename_alias_limit_exceeded: "旧名已有 20 个，不能再改名。",
  invalid_project_name: "名称无效：至少要有一个文字或数字。",
  terminal_project_read_only: "项目已完成或归档，不能改名。",
  merged_project_read_only: "项目已合并，不能改名。",
  dismissed_project_read_only: "项目已删除，不能改名。",
  project_not_found: "找不到这个项目。",
  project_not_active: "项目当前不能修改。",
  direct_human_session_required: "需要你本人直接登录 Whimwren，授权给应用的登录不能改名。",
};
const failed = (code?: string) => code ? `改名未成功（${code}）。` : "改名未成功，请重试。";

export default function RenameProject({ projectId, projectName, disabled, token, onRenamed }:
  { projectId: string; projectName: string; disabled: boolean; token: () => string | null; onRenamed: () => void }) {
  const [open, setOpen] = useState(false);
  const [projects, setProjects] = useState<Entry[] | null>(null);
  const [value, setValue] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const saving = useRef(false);
  // Set by 取消 so that the button takes focus back when it mounts again.
  const refocus = useRef(false);
  const pending = useRef<Pending | null>(null);
  const entry = projects?.find(project => project.id === projectId);

  async function list(url: string): Promise<Entry[] | null> {
    try {
      const response = await fetch(url, { headers: { authorization: `Bearer ${token() ?? ""}` } });
      const result = await response.json() as { projects?: unknown } | null;
      return response.ok && Array.isArray(result?.projects) ? result.projects as Entry[] : null;
    } catch { return null; }
  }

  async function start() {
    setOpen(true); setProjects(null); setError(""); setValue("");
    const loaded = await list(ALL_URL);
    if (!loaded) { setError("读取失败，请取消后重试。"); return; }
    const found = loaded.find(project => project.id === projectId);
    if (!found) { setError(MESSAGES.project_not_found); return; }
    setProjects(loaded); setValue(found.name);
  }

  async function takenMessage(id: string) {
    const holder = projects?.find(project => project.id === id) ?? (await list(ALL_URL))?.find(project => project.id === id);
    // The default list leaves out deleted projects.
    const visible = await list(LIST_URL);
    const deleted = visible !== null && !visible.some(project => project.id === id);
    return `名称已被项目“${holder?.name ?? id}”${deleted ? "（已删除）" : ""}使用。`;
  }

  async function submit(name: string, version: number) {
    if (pending.current?.name !== name || pending.current.version !== version) {
      pending.current = { name, version, body: JSON.stringify({ operation: "update", project_schema_version: 2,
        base_version: version, idempotency_key: crypto.randomUUID(), mutation: { name } }) };
    }
    let status: number;
    let result: { status?: string; error_code?: string; error?: string };
    try {
      const response = await fetch(`/v1/projects/${encodeURIComponent(projectId)}`, { method: "PATCH",
        headers: { authorization: `Bearer ${token() ?? ""}`, "content-type": "application/json" },
        body: pending.current.body });
      status = response.status;
      result = await response.json();
    } catch { setError(failed()); return; }
    if (status >= 500) { setError(failed(result.error_code ?? result.error)); return; }
    pending.current = null;
    if (result.status === "committed") { setOpen(false); onRenamed(); return; }
    const code = result.error_code ?? result.error ?? "";
    if (code.startsWith("project_name_taken:")) {
      setError(await takenMessage(code.slice("project_name_taken:".length)));
    } else if (code === "project_version_conflict") {
      const loaded = await list(ALL_URL);
      if (loaded) setProjects(loaded);
      setError(loaded ? "项目已被别处修改，已载入最新内容，请确认后再保存。" : "项目已被别处修改，请取消后重新打开。");
    } else setError(MESSAGES[code] ?? failed(code));
  }

  async function save() {
    const name = value.trim();
    if (!entry || saving.current || !name || name === entry.name) return;
    saving.current = true; setBusy(true); setError("");
    try { await submit(name, entry.version); }
    finally { saving.current = false; setBusy(false); }
  }

  const cancel = () => { refocus.current = true; setOpen(false); };
  const takeFocus = (button: HTMLButtonElement | null) => {
    if (button && refocus.current) { refocus.current = false; button.focus(); }
  };
  if (!open) return <p><button type="button" ref={takeFocus} aria-label={`重命名项目“${projectName}”`} disabled={disabled} onClick={() => void start()}>重命名</button></p>;
  const name = value.trim();
  return <div className="project-rename">
    {entry ? <form onSubmit={event => { event.preventDefault(); void save(); }}>
      <label>新名称 <input autoFocus value={value} maxLength={120} disabled={busy} onChange={event => setValue(event.target.value)} /></label>
      <p className="context-muted">现名：{entry.name}</p>
      {entry.aliases.length > 0 && <p className="context-muted">旧名：{entry.aliases.join("、")}</p>}
      <p className="project-rename-buttons">
        <button type="submit" disabled={busy || !name || name === entry.name}>保存</button>
        <button type="button" disabled={busy} onClick={cancel}>取消</button>
      </p>
    </form> : <p>
      {!error && <span role="status">正在读取… </span>}
      <button type="button" onClick={cancel}>取消</button>
    </p>}
    {error && <p role="alert">{error}</p>}
  </div>;
}
