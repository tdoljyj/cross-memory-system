"use client";

import { Suspense, useEffect, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { type Session } from "@supabase/supabase-js";
import { supabase } from "../supabase-browser";
import "../contexts/contexts.css";
import "../confirm/owner.css";
import "./board.css";

// Task board of one project (migration 20261223130000, Task 3f060b53), and the
// dedicated board kept as sections of text (Task 8e58eb40). No control changes a
// task. In the generic columns the completed column is read only when expanded,
// and each column pages on its own. A dedicated board lets the Owner read, edit
// and restore its sections and allow or revoke a computer's key. Everything is in
// this file because a page component is tested with only React, Next and the
// browser client available to it.
// Once the one priority order is on (priority_live), every board is shown as it
// orders, from top to bottom, and only the Owner changes its columns, here.
type Json = Record<string, unknown>;
type Task = { id: string; title: string; priority: number; owner: string | null; ownerWaiting: boolean;
  pauseNote: string | null; unpauseWords: string | null };
type Column = { key: string; total: number; tasks: Task[] };
type Pause = { id: string; title: string; pauseNote: string | null; unpauseWords: string | null };
type Board = { kind: "ok"; name: string; columns: Column[]; pauses: Pause[]; dedicated: boolean; live: boolean } | { kind: "moved"; target: string } | { kind: "missing" };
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
        ownerWaiting: task.owner_waiting === true,
        pauseNote: typeof task.pause_note === "string" ? task.pause_note : null,
        unpauseWords: typeof task.unpause_words === "string" ? task.unpause_words : null };
    }) };
  });
}

function parsePauses(value: unknown): Pause[] {
  return (Array.isArray(value) ? value : []).map((task): Pause => {
    if (!object(task) || typeof task.id !== "string") throw new RequestFailure(FAILED);
    return { id: task.id, title: String(task.title ?? ""),
      pauseNote: typeof task.pause_note === "string" ? task.pause_note : null,
      unpauseWords: typeof task.unpause_words === "string" ? task.unpause_words : null };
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
  return { kind: "ok", name: String(value.project.name ?? ""), columns: parseColumns(value.columns), pauses: parsePauses(value.pauses),
    dedicated: value.view === "sections", live: value.priority_live === true };
}

// ---- Markdown: a small safe subset. Only the constructs below become elements;
// everything else, HTML tags included, is handed to React as plain text.
const INLINE = /`([^`\n]+)`|\*\*([^\n]+?)\*\*|\[([^\]\n]*)\]\(([^\s()]+(?:\([^\s()]*\))?[^\s()]*)\)/g;

function inline(source: string): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  for (const match of source.matchAll(INLINE)) {
    const [whole, code, bold, label, url] = match;
    // A link other than https stays as the text that was written.
    if (url !== undefined && !/^https:\/\//i.test(url)) continue;
    if (match.index > last) out.push(source.slice(last, match.index));
    if (code !== undefined) out.push(<code key={match.index}>{code}</code>);
    else if (bold !== undefined) out.push(<strong key={match.index}>{inline(bold)}</strong>);
    else out.push(<a key={match.index} href={url} target="_blank" rel="noopener noreferrer">{label || url}</a>);
    last = match.index + whole.length;
  }
  if (last < source.length) out.push(source.slice(last));
  return out;
}

// Cells of one table row; a pipe inside `code` or written as \| is text.
function cells(line: string): string[] {
  const out: string[] = [];
  let cell = "", code = false;
  const text = line.trim();
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\\" && text[i + 1] === "|") { cell += "|"; i++; continue; }
    if (text[i] === "`") code = !code;
    if (text[i] === "|" && !code) { out.push(cell); cell = ""; } else cell += text[i];
  }
  out.push(cell);
  if (text.startsWith("|")) out.shift();
  if (text.endsWith("|") && out.length && !out[out.length - 1].trim()) out.pop();
  return out.map(value => value.trim());
}

const HEADING = /^(#{1,6})\s+(.*)$/;
const ITEM = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
const FENCE = /^\s*```/;
const isDivider = (line: string | undefined) => !!line && line.includes("-") && line.includes("|") && /^[\s|:-]+$/.test(line);
const startsTable = (lines: string[], i: number) => lines[i].includes("|") && isDivider(lines[i + 1]);

function markdown(source: string): ReactNode[] {
  const lines = source.split("\n");
  const out: ReactNode[] = [];
  let i = 0;
  while (i < lines.length) {
    const key = i, line = lines[i];
    if (!line.trim()) { i++; continue; }
    if (FENCE.test(line)) {
      const code: string[] = [];
      for (i++; i < lines.length && !FENCE.test(lines[i]); i++) code.push(lines[i]);
      i++;
      out.push(<pre key={key}><code>{code.join("\n")}</code></pre>);
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      // The section name is the h2, so headings inside start one level lower.
      const Tag = (["h3", "h3", "h3", "h4", "h5", "h6"] as const)[heading[1].length - 1];
      out.push(<Tag key={key}>{inline(heading[2])}</Tag>);
      i++; continue;
    }
    if (startsTable(lines, i)) {
      const head = cells(line), rows: string[][] = [];
      for (i += 2; i < lines.length && lines[i].trim() && lines[i].includes("|"); i++) rows.push(cells(lines[i]));
      // A row with more cells than the header keeps them all.
      const width = rows.reduce((most, row) => Math.max(most, row.length), head.length);
      const columns = Array.from({ length: width }, (_, n) => head[n] ?? "");
      out.push(<div key={key} className="board-table"><table>
        <thead><tr>{columns.map((name, n) => <th key={n}>{inline(name)}</th>)}</tr></thead>
        <tbody>{rows.map((row, r) => <tr key={r}>{columns.map((name, n) =>
          <td key={n} data-label={name.replace(/\*\*|`/g, "")}><div>{inline(row[n] ?? "")}</div></td>)}</tr>)}</tbody>
      </table></div>);
      continue;
    }
    if (ITEM.test(line)) {
      const items: { depth: number; mark: string; text: string }[] = [];
      for (; i < lines.length; i++) {
        const item = ITEM.exec(lines[i]);
        if (item) items.push({ depth: Math.min(4, Math.floor(item[1].length / 2)), mark: item[2], text: item[3] });
        else if (lines[i].trim() && /^\s/.test(lines[i])) items[items.length - 1].text += " " + lines[i].trim();
        else break;
      }
      out.push(<ul key={key} className="board-list">{items.map((item, n) =>
        <li key={n} className={`board-depth-${item.depth}`}>
          {/\d/.test(item.mark) && <span className="board-number">{item.mark} </span>}{inline(item.text)}
        </li>)}</ul>);
      continue;
    }
    const text = [line];
    for (i++; i < lines.length && lines[i].trim() && !HEADING.test(lines[i]) && !ITEM.test(lines[i])
      && !FENCE.test(lines[i]) && !startsTable(lines, i); i++) text.push(lines[i]);
    out.push(<p key={key}>{inline(text.join("\n"))}</p>);
  }
  return out;
}

// ---- The dedicated board.
type Part = { key: string; position: number; emoji: string; title: string; locked: boolean; wholeFile: boolean;
  version: number; body?: string; updatedAt: string; updatedBy: string };
type AllowedKey = { thumbprint: string; label: string; addedAt: string; lastUsedAt: string; revokedAt: string };
type Version = { version: number; kind: string; actor: string; note: string; createdAt: string };
type Dedicated = { contentVersion: number; viewKind: string; boardState: string; parts: Part[]; keys: AllowedKey[] };
type Edit = { draft: string; note: string; version: number; latest?: Part; message: string };
type History = { list: Version[]; version?: number; body?: string; confirm?: boolean; message: string };
type KeyLink = { jwk: { kty: string; crv: string; x: string; y: string }; label: string; thumbprint: string };

// Moving a project between the text board and the task board (Task 4a303e9d).
type Direction = "to_new" | "to_old";
type Placed = { state: string; level: string };
type SwitchItem = { id: string; title: string; before: Placed; after: Placed; changed: boolean };
type Problem = { section: string; row: string; kind: string; text: string };
type Receipt = { direction: Direction; key: string; done: boolean; problems: Problem[]; items: SwitchItem[];
  counts: Record<string, number>; claims: { id: string; holder: string }[] };

const STATE_NAMES: Record<string, string> = { todo: "待做", in_progress: "进行中", merging: "等合入", waiting_owner: "等你处理",
  waiting_dependency: "等前置", paused: "暂停", completed: "已完成" };
const PROBLEM_NAMES: Record<string, string> = { columns: "列数不对", level_unknown: "级别认不出", no_task: "没有任务号",
  task_ambiguous: "短号对上多个任务", task_not_found: "找不到任务", write_refused: "写入被拒绝", no_task_sections: "看板里没有任务分段" };
const SWITCH_REFUSED: Record<string, string> = {
  board_not_sections: "这个项目的看板还不是分段看板，不能切换。",
  board_already_switched: "这个项目已经在用新看板了。要换回去请用“预演退回旧看板”。",
  idempotency_conflict: "这次确认已经用过了，请重新预演。",
  board_not_switched: "这个项目现在用的还是旧看板，不需要退回。",
  project_not_found: "找不到这个项目。",
};

// The board as it orders (priority merge): its columns, and every task with the column it stands in.
type Col = { key: string; isDefault: boolean; kind: string; dispatched: boolean; title: string; emoji: string; locked: boolean };
type Item = { id: string; title: string; state: string; column: string; dispatch: number | null; level: string;
  manual: number; held: boolean; doFirst: boolean; focus: boolean; owner: string; ownerWaiting: boolean };
type Layout = { preview: boolean; custom: boolean; contentVersion: number; ordering: string; dispatchUnplaced: boolean; hidden: string[];
  canUndo: boolean; columns: Col[]; tasks: Item[]; completedTotal: number };
const STATUS_COLUMNS: [string, string][] = [["waiting_owner", "等你"], ["waiting_dependency", "等别人、等前置"],
  ["paused", "暂停"], ["completed", "已完成"]];
const SHOWN = 20;
const NEW_COLUMN = { title: "", emoji: "", kind: "tasks", dispatched: false };
const LAYOUT_REFUSED: Record<string, string> = {
  version_conflict: "看板刚被改过，已换成最新的。请再点一次。",
  section_locked: "这一栏已锁定，请先解除锁定。",
  section_not_found: "这一栏已经不在了。",
  nothing_to_undo: "没有可以撤回的了。",
  priority_not_live: "新排法现在是关着的，不能改。",
  project_not_found: "找不到这个项目。",
};

function parseLayout(value: Json): Layout {
  if (!Array.isArray(value.columns) || !Array.isArray(value.tasks)) throw new RequestFailure(FAILED);
  return { preview: value.preview === true, custom: value.custom === true, contentVersion: Number(value.content_version), ordering: textOf(value.ordering),
    dispatchUnplaced: value.dispatch_unplaced !== false, canUndo: value.can_undo === true,
    completedTotal: Number(value.completed_total ?? 0),
    hidden: Array.isArray(value.hidden_status) ? value.hidden_status.map(textOf) : [],
    columns: listOf(value.columns).map(item => ({ key: textOf(item.key), isDefault: item.is_default === true,
      kind: textOf(item.kind), dispatched: item.dispatched === true, title: textOf(item.title), emoji: textOf(item.emoji),
      locked: item.locked === true })),
    tasks: listOf(value.tasks).map(item => ({ id: textOf(item.id), title: textOf(item.title), state: textOf(item.state),
      column: textOf(item.column), dispatch: typeof item.dispatch === "number" ? item.dispatch : null,
      level: textOf(item.level), manual: Number(item.priority ?? 0),
      held: object(item.reason) && typeof item.reason.hold === "string",
      doFirst: object(item.reason) && typeof item.reason.do_first === "string",
      focus: object(item.reason) && item.reason.focus === true,
      owner: textOf(item.owner), ownerWaiting: item.owner_waiting === true })) };
}

// Project hooks, record only (Task 503ec706): which repositories belong to this project.
type HookRow = { repository: string; recording: boolean; updatedAt: string };
const HOOK_REFUSED: Record<string, string> = {
  repository_invalid: "认不出这个地址。请填类似 https://github.com/名字/仓库 的地址。",
  repository_registered_elsewhere: "这个仓库正在另一个项目里记录。请先到那个项目停止记录，再回来添加。",
  repository_limit: "登记的仓库已经到 200 个上限，不能再加新的。",
  project_not_found: "找不到这个项目。",
};

const listOf = (value: unknown): Json[] => Array.isArray(value) ? value.filter(object) : [];
const placed = (value: unknown): Placed => object(value)
  ? { state: textOf(value.state), level: textOf(value.level) } : { state: "", level: "" };
const placedText = (value: Placed) => `${STATE_NAMES[value.state] ?? value.state}、${value.level || "未定级"}`;

function parseReceipt(value: Json, direction: Direction, key: string): Receipt {
  if (!Array.isArray(value.problems) || !Array.isArray(value.items) || !object(value.counts)) throw new RequestFailure(FAILED);
  return { direction, key, done: value.status === "ok" && value.dry_run === false,
    problems: listOf(value.problems).map(item => ({ section: textOf(item.section_key),
      row: item.row === undefined || item.row === null ? "" : String(item.row), kind: textOf(item.kind), text: textOf(item.text) })),
    items: listOf(value.items).map(item => ({ id: textOf(item.task_id), title: textOf(item.title),
      before: placed(item.before), after: placed(item.after),
      changed: item.state_changed === true || item.level_changed === true })),
    counts: Object.fromEntries(Object.entries(value.counts).map(([name, count]) => [name, Number(count)])),
    claims: listOf(value.claims_without_session).map(item => ({ id: textOf(item.task_id), holder: textOf(item.holder_label) })) };
}

const OPEN_FIRST = ["goals", "pipes", "queue"];
const PART_NAMES: Record<string, string> = { preamble: "开头说明", tool_backlog: "待办清单" };
const partName = (part: Part) => part.title ? `${part.emoji} ${part.title}`.trim() : PART_NAMES[part.key] ?? "其他内容";
const textOf = (value: unknown) => typeof value === "string" ? value : "";
const WRITE_FAILED = "没有保存成功，请重试。你写的内容还在。";
const REFUSED: Record<string, string> = {
  board_read_only: "看板现在是只读，不能保存。你写的内容还在。",
  section_body_invalid: "内容不符合要求（例如出现了以“## ”开头的行），请改一下再保存。",
  body_too_large: "内容太长，存不下。请精简后再保存。",
  section_not_found: "这一段已经不在看板里了。请先把你写的内容复制出来。",
  project_not_found: "找不到这个项目。",
};

function when(value: string) {
  const time = new Date(value);
  return Number.isNaN(time.getTime()) ? "" : new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai",
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }).format(time);
}

function parsePart(value: unknown): Part {
  if (!object(value) || typeof value.section_key !== "string") throw new RequestFailure(FAILED);
  return { key: value.section_key, position: Number(value.position ?? 0), emoji: textOf(value.emoji),
    title: textOf(value.title), locked: value.locked === true, wholeFile: value.whole_file === true,
    version: Number(value.version), body: typeof value.body === "string" ? value.body : undefined,
    updatedAt: textOf(value.updated_at), updatedBy: textOf(value.updated_by) };
}

async function call(name: string, input: Json): Promise<Json> {
  let result: { data: unknown; error: { message?: string } | null };
  try {
    result = await supabase.rpc(name, { p_input: input });
  } catch { throw new RequestFailure(FAILED); }
  if (result.error) throw new RequestFailure(result.error.message === "direct_human_session_required"
    ? "需要你本人直接登录 Whimwren，授权给应用的登录不能操作。" : FAILED);
  if (!object(result.data)) throw new RequestFailure(FAILED);
  return result.data;
}

// The link a computer prints: #key=<base64url of its public key>&label=<name>.
// The short code is computed here from the key itself, never taken from the link.
async function readKeyLink(hash: string): Promise<KeyLink | "bad" | null> {
  const fragment = new URLSearchParams(hash.replace(/^#/, ""));
  const encoded = fragment.get("key");
  if (encoded === null) return null;
  try {
    const bytes = atob(encoded.replace(/-/g, "+").replace(/_/g, "/"));
    const value: unknown = JSON.parse(new TextDecoder().decode(Uint8Array.from(bytes, c => c.charCodeAt(0))));
    if (!object(value) || "d" in value || value.kty !== "EC" || value.crv !== "P-256"
      || typeof value.x !== "string" || typeof value.y !== "string") return "bad";
    const jwk = { kty: "EC", crv: "P-256", x: value.x, y: value.y };
    // RFC 7638: required members only, in this order.
    const digest = await crypto.subtle.digest("SHA-256",
      new TextEncoder().encode(JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y })));
    const thumbprint = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
    return { jwk, thumbprint, label: (fragment.get("label") ?? "").trim().slice(0, 200) || "未命名的设备" };
  } catch { return "bad"; }
}
const shortCode = (thumbprint: string) => thumbprint.slice(0, 16).replace(/(.{4})(?=.)/g, "$1 ");

function ProjectBoard() {
  const project = useSearchParams().get("project");
  const [session, setSession] = useState<Session | null>(null);
  const [ready, setReady] = useState(false);
  const [board, setBoard] = useState<Board | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const [dedicated, setDedicated] = useState<Dedicated | null>(null);
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [edits, setEdits] = useState<Record<string, Edit>>({});
  const [histories, setHistories] = useState<Record<string, History>>({});
  const [link, setLink] = useState<KeyLink | "bad" | null>(null);
  const [columnsShown, setColumnsShown] = useState(false);
  const [revoking, setRevoking] = useState("");
  const [unlocking, setUnlocking] = useState("");
  const [pending, setPending] = useState(false);
  const [partError, setPartError] = useState("");
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [switchMessage, setSwitchMessage] = useState("");
  const [hookRows, setHookRows] = useState<HookRow[] | null>(null);
  const [hookDraft, setHookDraft] = useState("");
  const [hookMessage, setHookMessage] = useState("");
  const [layout, setLayout] = useState<Layout | null>(null);
  const [layoutError, setLayoutError] = useState("");
  const [layoutMessage, setLayoutMessage] = useState("");
  const [editing, setEditing] = useState(false);
  const [renames, setRenames] = useState<Record<string, { title: string; emoji: string }>>({});
  const [added, setAdded] = useState(NEW_COLUMN);
  const [asking, setAsking] = useState("");
  const [full, setFull] = useState<Record<string, boolean>>({});
  const [done, setDone] = useState(false);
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
      setBoard(null); setExpanded(false); setError(""); setWorking(false); forget();
    });
    return () => { disposed = true; ++lifetime.current; data.subscription.unsubscribe(); };
  }, []);

  useEffect(() => {
    ++epoch.current;
    setBoard(null); setExpanded(false); setError(""); setWorking(false); forget();
    if (session && project) void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session?.user.id, project]);

  // Drops everything belonging to the previous account or project.
  function forget() {
    setDedicated(null); setOpen({}); setEdits({}); setHistories({}); setLink(null); setColumnsShown(false);
    setRevoking(""); setUnlocking(""); setPending(false); setPartError("");
    setReceipt(null); setSwitchMessage("");
    setHookRows(null); setHookDraft(""); setHookMessage("");
    setLayout(null); setLayoutError(""); setLayoutMessage(""); setEditing(false); setRenames({}); setAdded(NEW_COLUMN);
    setAsking(""); setFull({}); setDone(false);
  }

  async function load() {
    const generation = epoch.current;
    setWorking(true); setError(""); setExpanded(false);
    try {
      const value = await read({ project_id: project });
      if (epoch.current !== generation) return;
      setBoard(value);
      if (value.kind !== "ok") return;
      const found = typeof window === "undefined" ? null : await readKeyLink(window.location.hash);
      if (epoch.current !== generation) return;
      setLink(found);
      // A generic board reads nothing more unless a computer is asking for access or the list is opened.
      if (value.live) void readLayout(done);
      // The live view lists the queue's tasks itself, so its text starts closed.
      if (value.dedicated) void readParts(value.live ? OPEN_FIRST.filter(key => key !== "queue") : OPEN_FIRST, true);
      else if (found && found !== "bad") void readParts([], false);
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

  // Reads the dedicated board; only the named sections come with their text.
  async function readParts(names: string[], first = false) {
    const generation = epoch.current;
    const wanted = [...new Set([...names, ...Object.keys(open).filter(key => open[key] && !first)])];
    setPending(true); setPartError("");
    try {
      const value = await call("whimwren_project_board_sections_v1", { project_id: project, bodies: wanted });
      if (epoch.current !== generation) return;
      if (value.status !== "ok" || !Array.isArray(value.sections) || !Array.isArray(value.keys))
        throw new RequestFailure(FAILED);
      const parts = value.sections.map(parsePart).sort((a, b) => a.position - b.position);
      const keys = value.keys.map((key): AllowedKey => {
        if (!object(key) || typeof key.thumbprint !== "string") throw new RequestFailure(FAILED);
        return { thumbprint: key.thumbprint, label: textOf(key.label), addedAt: textOf(key.added_at),
          lastUsedAt: textOf(key.last_used_at), revokedAt: textOf(key.revoked_at) };
      });
      setDedicated(previous => ({ contentVersion: Number(value.content_version), viewKind: textOf(value.view_kind),
        boardState: textOf(value.board_state), keys, parts: parts.map(part => {
          if (part.body !== undefined) return part;
          const old = previous?.parts.find(item => item.key === part.key);
          return old?.version === part.version ? { ...part, body: old.body } : part;
        }) }));
      if (first) setOpen(Object.fromEntries(names.map(key => [key, true])));
    } catch (failure) {
      if (epoch.current === generation) setPartError(failure instanceof RequestFailure ? failure.message : FAILED);
    } finally { if (epoch.current === generation) setPending(false); }
  }

  function togglePart(part: Part) {
    const showing = !open[part.key];
    setOpen({ ...open, [part.key]: showing });
    if (showing && part.body === undefined) void readParts([part.key]);
  }

  const putPart = (part: Part, contentVersion?: number) => setDedicated(previous => previous && { ...previous,
    contentVersion: contentVersion ?? previous.contentVersion,
    parts: previous.parts.map(item => item.key === part.key ? part : item) });
  const putEdit = (key: string, change: Partial<Edit>) =>
    setEdits(previous => previous[key] ? { ...previous, [key]: { ...previous[key], ...change } } : previous);
  const dropEdit = (key: string) => setEdits(previous => Object.fromEntries(Object.entries(previous).filter(([k]) => k !== key)));
  const putHistory = (key: string, change: Partial<History> | null) => setHistories(previous => change === null
    ? Object.fromEntries(Object.entries(previous).filter(([k]) => k !== key))
    : { ...previous, [key]: { ...(previous[key] ?? { list: [], message: "" }), ...change } });

  // One change to one section, checked against that section's version.
  async function setPart(part: Part, change: Json, expected: number, report: (message: string, latest?: Part) => void,
    finish: () => void) {
    if (pending) return;
    const generation = epoch.current;
    setPending(true); report("");
    try {
      const value = await call("whimwren_project_board_section_set_v1",
        { project_id: project, section_key: part.key, expected_version: expected, ...change });
      if (epoch.current !== generation) return;
      if (value.status === "ok") {
        putPart(parsePart(value.section), Number(value.content_version));
        finish();
        if (layout) void readLayout(done);
      } else if (value.error_code === "version_conflict" && object(value.section)) {
        const latest = parsePart(value.section);
        putPart(latest, value.content_version === undefined ? undefined : Number(value.content_version));
        report("别人刚改过这一段，没有保存。你写的内容还在。", latest);
      } else report(REFUSED[textOf(value.error_code)] ?? WRITE_FAILED);
    } catch (failure) {
      if (epoch.current === generation)
        report(failure instanceof RequestFailure && failure.message !== FAILED ? failure.message : WRITE_FAILED);
    } finally { if (epoch.current === generation) setPending(false); }
  }

  function save(part: Part, edit: Edit) {
    const change: Json = { body: edit.draft };
    if (edit.note.trim()) change.note = edit.note.trim();
    void setPart(part, change, edit.version,
      (message, latest) => putEdit(part.key, latest ? { message, latest } : { message }),
      () => { dropEdit(part.key); putHistory(part.key, null); });
  }

  function lock(part: Part, locked: boolean) {
    setUnlocking("");
    void setPart(part, { locked }, part.version,
      message => setPartError(message), () => putHistory(part.key, null));
  }

  function restore(part: Part, version: number) {
    void setPart(part, { restore_version: version }, part.version,
      message => putHistory(part.key, { message, confirm: false }), () => putHistory(part.key, null));
  }

  // The history list, or with a version the text that version had.
  async function readHistory(part: Part, version?: number) {
    if (pending) return;
    const generation = epoch.current;
    setPending(true); putHistory(part.key, { message: "" });
    try {
      const input: Json = { project_id: project, bodies: [], history: part.key };
      if (version !== undefined) input.history_version = version;
      const value = await call("whimwren_project_board_sections_v1", input);
      if (epoch.current !== generation) return;
      if (value.status !== "ok" || !Array.isArray(value.history)) throw new RequestFailure(FAILED);
      const list = value.history.map((entry): Version => {
        if (!object(entry)) throw new RequestFailure(FAILED);
        return { version: Number(entry.version), kind: textOf(entry.kind), actor: textOf(entry.actor),
          note: textOf(entry.note), createdAt: textOf(entry.created_at) };
      }).sort((a, b) => b.version - a.version);
      const old = value.history_body;
      if (version !== undefined && typeof old !== "string") throw new RequestFailure(FAILED);
      putHistory(part.key, { list, version, body: typeof old === "string" ? old : undefined, confirm: false });
    } catch (failure) {
      if (epoch.current === generation)
        putHistory(part.key, { message: failure instanceof RequestFailure ? failure.message : FAILED });
    } finally { if (epoch.current === generation) setPending(false); }
  }

  // preview: how the board would order, read while the switch is still off. Nothing can be changed from it.
  async function readLayout(completed: boolean, preview = false) {
    const generation = epoch.current;
    setLayoutError("");
    try {
      const value = await call("whimwren_project_board_layout_v1",
        { project_id: project, ...(completed ? { completed: true } : {}), ...(preview ? { preview: true } : {}) });
      if (epoch.current !== generation) return;
      if (value.status !== "ok") throw new RequestFailure(FAILED);
      if (value.live === true || value.preview === true) setLayout(parseLayout(value));
      else {
        setLayout(null);
        setBoard(previous => previous?.kind === "ok" ? { ...previous, live: false } : previous);
      }
    } catch (failure) {
      if (epoch.current === generation) setLayoutError(failure instanceof RequestFailure ? failure.message : FAILED);
    }
  }

  // One change to the board's columns or rules, then what it looks like now.
  async function change(action: string, extra: Json = {}) {
    if (pending || !layout) return;
    const generation = epoch.current;
    setPending(true); setLayoutMessage(""); setAsking("");
    try {
      const value = await call("whimwren_project_board_layout_set_v1",
        { project_id: project, expected_version: layout.contentVersion, action, ...extra });
      if (epoch.current !== generation) return;
      if (value.status !== "ok") setLayoutMessage(LAYOUT_REFUSED[textOf(value.error_code)] ?? "没有改成功，请重试。");
      else {
        if (action === "add") setAdded(NEW_COLUMN);
        if (typeof extra.section_key === "string") {
          const key = extra.section_key;
          setRenames(previous => Object.fromEntries(Object.entries(previous).filter(([k]) => k !== key)));
        }
      }
    } catch (failure) {
      if (epoch.current === generation)
        setLayoutMessage(failure instanceof RequestFailure && failure.message !== FAILED ? failure.message : "没有改成功，请重试。");
    } finally { if (epoch.current === generation) setPending(false); }
    if (epoch.current !== generation) return;
    void readLayout(done);
    void readParts([]);
  }

  async function setKey(input: Json) {
    if (pending) return;
    const generation = epoch.current;
    setPending(true); setPartError(""); setRevoking("");
    let changed = false;
    try {
      const value = await call("whimwren_project_board_key_set_v1", { project_id: project, ...input });
      if (epoch.current !== generation) return;
      if (value.status !== "ok") throw new RequestFailure(FAILED);
      changed = true;
    } catch (failure) {
      if (epoch.current === generation)
        setPartError(failure instanceof RequestFailure && failure.message !== FAILED ? failure.message : "操作没有成功，请重试。");
    } finally { if (epoch.current === generation) setPending(false); }
    if (changed && epoch.current === generation) await readParts([]);
  }

  // A preview writes nothing. Its confirmation carries the same key, so asking again cannot apply it twice.
  async function switchBoard(direction: Direction, confirmed?: Receipt) {
    if (pending) return;
    const generation = epoch.current;
    setPending(true); setSwitchMessage("");
    if (!confirmed) setReceipt(null);
    let changed = false;
    const key = confirmed?.key ?? crypto.randomUUID();
    try {
      const value = await call("whimwren_task_board_switch_v1", { project_id: project, direction, dry_run: !confirmed,
        idempotency_key: key });
      if (epoch.current !== generation) return;
      if (value.status === "ok" || value.error_code === "switch_rows_unread") {
        const next = parseReceipt(value, direction, key);
        setReceipt(next);
        changed = next.done;
        if (value.status !== "ok") setSwitchMessage("没有执行，什么都没有改动。");
      } else {
        setReceipt(null);
        setSwitchMessage(value.status === "moved" ? "这个项目已合并到另一个项目，请刷新页面。"
          : SWITCH_REFUSED[textOf(value.error_code)] ?? "没有成功，请重新预演。");
      }
    } catch (failure) {
      if (epoch.current === generation)
        setSwitchMessage(failure instanceof RequestFailure && failure.message !== FAILED ? failure.message
          : confirmed ? "没有收到结果。可以再点一次确认，不会重复执行。" : "预演没有成功，请重试。");
    } finally { if (epoch.current === generation) setPending(false); }
    if (changed && epoch.current === generation) await readParts([]);
  }

  function receiptView(value: Receipt, parts: Part[]) {
    const back = value.direction === "to_old";
    const changed = value.items.filter(item => item.changed), same = value.items.filter(item => !item.changed);
    const line = (item: SwitchItem) => <li key={item.id}>
      <Link href={`/tasks?id=${item.id}`}>{item.title}</Link>：{placedText(item.before)} → {placedText(item.after)}</li>;
    const where = (problem: Problem) => {
      const found = parts.find(item => item.key === problem.section);
      return [found ? partName(found) : "", problem.row && `第 ${problem.row} 行`].filter(Boolean).join(" ");
    };
    return <div className="board-latest">
      <h3>{value.done ? (back ? "已退回旧看板" : "已切换到新看板") : "预演结果（还没有改动任何东西）"}</h3>
      <p>未完成任务 {value.items.length} 条，其中状态或级别{value.done ? "变了" : "会变"}的 {changed.length} 条。
        {back ? `结束正在做的任务登记 ${value.counts.occupancies_ended ?? 0} 条，旧看板补写 ${value.counts.rows_appended ?? 0} 行。`
          : `补登记正在做的任务 ${value.counts.occupancies_added ?? 0} 条。`}</p>
      {value.problems.length > 0 && <>
        <p role="alert">有 {value.problems.length} 处没读懂或对不上，处理完才能继续：</p>
        <ul>{value.problems.map((problem, index) => <li key={index}>
          {[where(problem), PROBLEM_NAMES[problem.kind] ?? problem.kind].filter(Boolean).join("：")}
          {problem.text && `（${problem.text}）`}</li>)}</ul>
      </>}
      {value.claims.length > 0 && <>
        <p>下面这些任务有人在做，但认不出是哪个会话，不会登记：</p>
        <ul>{value.claims.map(claim => <li key={claim.id}>
          {value.items.find(item => item.id === claim.id)?.title ?? claim.id.slice(0, 8)}（{claim.holder}）</li>)}</ul>
      </>}
      {changed.length > 0 && <ul>{changed.map(line)}</ul>}
      {same.length > 0 && <details><summary>状态和级别不变的任务（{same.length} 条）</summary><ul>{same.map(line)}</ul></details>}
      {!value.done && value.problems.length === 0 && <button type="button" disabled={pending}
        onClick={() => void switchBoard(value.direction, value)}>{back ? "确认退回" : "确认切换"}</button>}
      <button type="button" onClick={() => { setReceipt(null); setSwitchMessage(""); }}>{value.done ? "收起" : "不做了"}</button>
    </div>;
  }

  function switchCard(parts: Part[]) {
    return <section className="board-card" aria-label="新看板">
      <h2>新看板</h2>
      <p>新看板按每条任务自己的级别和状态排活；旧看板是手写的文字表格。可以从旧的切到新的，也可以退回。
        先点预演，只看结果、什么都不改；确认后才真正执行。</p>
      <button type="button" disabled={pending} onClick={() => void switchBoard("to_new")}>预演切换到新看板</button>
      <button type="button" disabled={pending} onClick={() => void switchBoard("to_old")}>预演退回旧看板</button>
      {switchMessage && <p role="alert">{switchMessage}</p>}
      {receipt && receiptView(receipt, parts)}
    </section>;
  }

  // Reads the list, or with a change turns recording on or off for one repository.
  async function projectHooks(change?: { repository: string; mode: "record" | "off" }) {
    if (pending) return;
    const generation = epoch.current;
    setPending(true); setHookMessage("");
    try {
      const value = await call("whimwren_project_hooks_v1",
        { project_id: project, action: change ? "set" : "read", ...change });
      if (epoch.current !== generation) return;
      if (value.status === "ok" && Array.isArray(value.repositories)) {
        setHookRows(listOf(value.repositories).map(item => ({ repository: textOf(item.repository),
          recording: item.mode !== "off", updatedAt: textOf(item.updated_at) })));
        if (change?.mode === "record") setHookDraft("");
      } else setHookMessage(value.status === "moved" ? "这个项目已合并到另一个项目，请刷新页面。"
        : HOOK_REFUSED[textOf(value.error_code)] ?? "没有成功，请重试。");
    } catch (failure) {
      if (epoch.current === generation)
        setHookMessage(failure instanceof RequestFailure && failure.message !== FAILED ? failure.message : "没有成功，请重试。");
    } finally { if (epoch.current === generation) setPending(false); }
  }

  function hookCard() {
    return <div className="board-card" role="region" aria-label="项目钩子">
      <h2>项目钩子（只记录，不拦）</h2>
      {hookRows === null
        ? <button type="button" disabled={pending} onClick={() => void projectHooks()}>查看项目钩子</button>
        : <>
          <p>登记这个项目的代码仓库并开启记录后，装了 Whimwren 插件的电脑在这个仓库里干活时，会记下“哪些操作按规矩本来会被拦”，
            但什么都不拦，也不提醒。记录只存在那台电脑上。开关在电脑下次读取 Whimwren 会话后生效。</p>
          {hookRows.length === 0 && <p className="context-muted">还没有登记仓库。</p>}
          <ul>{hookRows.map(row => <li key={row.repository}>
            <code>{row.repository}</code>
            <span className="context-muted board-hook-state">{row.recording ? "记录中" : "已停止"}
              {when(row.updatedAt) && `（${when(row.updatedAt)}）`}</span>
            <button type="button" disabled={pending}
              onClick={() => void projectHooks({ repository: row.repository, mode: row.recording ? "off" : "record" })}>
              {row.recording ? "停止记录" : "重新开启"}</button>
          </li>)}</ul>
          <label className="board-hook-add">仓库地址<input value={hookDraft} aria-label="仓库地址"
            placeholder="https://github.com/名字/仓库" onChange={event => setHookDraft(event.target.value)} /></label>
          <button type="button" disabled={pending || !hookDraft.trim()}
            onClick={() => void projectHooks({ repository: hookDraft.trim(), mode: "record" })}>开启记录</button>
        </>}
      {hookMessage && <p role="alert">{hookMessage}</p>}
    </div>;
  }

  function actorName(actor: string) {
    if (actor === "owner") return "你（网页）";
    if (actor.startsWith("key:")) return actor.slice(4) || "未知";
    return actor || "未知";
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
          {task.pauseNote !== null && <p><span className="board-waiting">暂停中</span><span>{task.pauseNote}</span></p>}
          {task.unpauseWords !== null && <p className="context-muted">解除暂停时你的原话：“{task.unpauseWords}”</p>}
        </li>)}</ul>
        {column.tasks.length > 0 && column.tasks.length < column.total &&
          <button type="button" disabled={working} onClick={() => void more(column.key, column.tasks.length)}>加载更多</button>}
      </>}
    </section>;
  }

  function revokeButton(thumbprint: string) {
    return revoking === thumbprint
      ? <><button type="button" disabled={pending} onClick={() => void setKey({ action: "revoke", thumbprint })}>确认撤销</button>
        <button type="button" onClick={() => setRevoking("")}>不撤销</button></>
      : <button type="button" disabled={pending} onClick={() => setRevoking(thumbprint)}>撤销</button>;
  }

  // Once the order is on, a computer key reads the board and no longer writes it.
  const keysOnlyRead = board?.kind === "ok" && board.live;

  function keyCard() {
    if (!link) return null;
    if (link === "bad") return <section className="board-card" aria-label="允许设备读写看板">
      <p role="alert">这条链接不完整，不能用。请在那台设备上重新生成链接再打开。</p></section>;
    const known = dedicated?.keys.find(key => key.thumbprint === link.thumbprint);
    const allowed = !!known && !known.revokedAt;
    return <section className="board-card" aria-label="允许设备读写看板">
      <h2>{allowed ? `这台设备已经可以${keysOnlyRead ? "读" : "读写"}本项目看板`
        : `有一台设备请求${keysOnlyRead ? "读" : "读写"}本项目看板`}</h2>
      <dl>
        <dt>设备名</dt><dd>{link.label}</dd>
        <dt>短码</dt><dd><code className="board-code">{shortCode(link.thumbprint)}</code></dd>
      </dl>
      {!allowed && <p>请先核对：上面的短码和那台设备上显示的一致，才点允许。不是你自己刚打开的链接，请直接关掉本页。</p>}
      <p>{keysOnlyRead ? "允许后，这台设备上的程序可以读取本项目的看板，不能修改。它碰不到别的项目和记录。"
        : "允许后，这台设备上的程序可以读取和修改本项目的看板（包括锁定的段，改锁定段要写明出处），也可以整份导入、开关看板。它碰不到别的项目和记录。"}
        允许一直有效，你可以随时撤销，撤销后立刻失效。</p>
      {allowed ? revokeButton(link.thumbprint)
        : <button type="button" disabled={pending || !dedicated}
          onClick={() => void setKey({ action: "allow", public_jwk: link.jwk, label: link.label })}>
          {`允许这台设备${keysOnlyRead ? "读" : "读写"}本项目看板`}</button>}
      {known?.revokedAt && <p className="context-muted">这台设备已于 {when(known.revokedAt)} 撤销。</p>}
    </section>;
  }

  function keyList(keys: AllowedKey[]) {
    return <section className="board-card" aria-label="能读写看板的设备">
      <h2>{keysOnlyRead ? "能读看板的设备" : "能读写看板的设备"}</h2>
      {keys.length === 0 && <p className="context-muted">还没有。</p>}
      <ul>{keys.map(key => <li key={key.thumbprint}>
        <strong>{key.label}</strong> <code className="board-code">{shortCode(key.thumbprint)}</code>
        <p className="context-muted">{key.revokedAt ? `已撤销（${when(key.revokedAt)}）`
          : key.lastUsedAt ? `最后使用 ${when(key.lastUsedAt)}` : "还没用过"}</p>
        {!key.revokedAt && revokeButton(key.thumbprint)}
      </li>)}</ul>
    </section>;
  }

  function editor(part: Part, edit: Edit) {
    return <div className="board-editor">
      <label>内容<textarea rows={14} value={edit.draft} aria-label={`${partName(part)} 内容`}
        onChange={event => putEdit(part.key, { draft: event.target.value })} /></label>
      <label>改动说明（可不填）<input value={edit.note} aria-label="改动说明"
        onChange={event => putEdit(part.key, { note: event.target.value })} /></label>
      {edit.message && <p role="alert">{edit.message}</p>}
      {edit.latest && <div className="board-latest">
        <h3>现在的最新内容</h3>
        <div>{markdown(edit.latest.body ?? "")}</div>
        <details><summary>查看原文</summary><pre>{edit.latest.body}</pre></details>
        <button type="button" onClick={() => putEdit(part.key, { version: edit.latest!.version, latest: undefined,
          message: "已对上最新版本。请把需要保留的最新内容并进上面的框里，再点保存。" })}>保留我写的，按最新版本继续</button>
        <button type="button" onClick={() => putEdit(part.key, { version: edit.latest!.version,
          draft: edit.latest!.body ?? "", latest: undefined, message: "" })}>放弃我写的，换成最新内容</button>
      </div>}
      <button type="button" disabled={pending || !!edit.latest} onClick={() => save(part, edit)}>保存</button>
      <button type="button" onClick={() => dropEdit(part.key)}>取消</button>
    </div>;
  }

  function historyView(part: Part, history: History, writable: boolean) {
    return <div className="board-history">
      <h3>历史版本</h3>
      {history.message && <p role="alert">{history.message}</p>}
      <ul>{history.list.map(entry => <li key={entry.version}>
        <button type="button" disabled={pending} onClick={() => void readHistory(part, entry.version)}>查看第 {entry.version} 版</button>
        <span className="context-muted">{when(entry.createdAt)} {actorName(entry.actor)} {entry.kind === "import" ? "导入" : "修改"}
          {entry.note && `：${entry.note}`}</span>
      </li>)}</ul>
      {history.version !== undefined && history.body !== undefined && <div className="board-latest">
        <h3>第 {history.version} 版的内容</h3>
        <div>{markdown(history.body)}</div>
        {writable && !part.locked && history.version !== part.version && (history.confirm
          ? <><button type="button" disabled={pending} onClick={() => restore(part, history.version!)}>确认还原</button>
            <button type="button" onClick={() => putHistory(part.key, { confirm: false })}>不还原</button></>
          : <button type="button" onClick={() => putHistory(part.key, { confirm: true })}>还原成这一版</button>)}
      </div>}
      <button type="button" onClick={() => putHistory(part.key, null)}>关闭历史</button>
    </div>;
  }

  function partBody(item: Part, writable: boolean) {
    const edit = edits[item.key], history = histories[item.key];
    return item.body === undefined
      ? <p>{pending ? "正在读取…" : <button type="button" onClick={() => void readParts([item.key])}>读取内容</button>}</p>
      : <>
        <div className="board-text">{item.body.trim() ? markdown(item.body) : <p className="context-muted">暂无内容</p>}</div>
        {writable && !item.locked && !edit && <button type="button"
          onClick={() => setEdits({ ...edits, [item.key]: { draft: item.body!, note: "", version: item.version, message: "" } })}>编辑</button>}
        <button type="button" disabled={pending} onClick={() => void readHistory(item)}>历史</button>
        {writable && (!item.locked
          ? (item.key === "principles" || item.key === "rules") && <button type="button" disabled={pending}
            onClick={() => lock(item, true)}>重新锁定</button>
          : unlocking === item.key
            ? <><button type="button" disabled={pending} onClick={() => lock(item, false)}>确认解除锁定</button>
              <button type="button" onClick={() => setUnlocking("")}>保持锁定</button></>
            : <button type="button" onClick={() => setUnlocking(item.key)}>解除锁定</button>)}
        {edit && editor(item, edit)}
        {history && historyView(item, history, writable)}
      </>;
  }

  function part(item: Part, writable: boolean) {
    const name = partName(item), shown = !!open[item.key];
    return <section key={item.key} className="board-part" aria-label={name}>
      <h2>{name} {item.locked && <span className="context-muted">已锁定</span>}</h2>
      <button type="button" aria-expanded={shown} disabled={!shown && pending && item.body === undefined}
        onClick={() => togglePart(item)}>{shown ? "收起" : "展开"}</button>
      {shown && partBody(item, writable)}
    </section>;
  }

  function columns(value: Extract<Board, { kind: "ok" }>) {
    return <>
      {value.columns.every(column => column.total === 0) && <p>这个项目还没有任务。</p>}
      <div className="board-columns">{value.columns.map(section)}</div>
      <p className="context-muted">是否现行以任务详情为准。</p>
    </>;
  }

  function sections(value: Extract<Board, { kind: "ok" }>, data: Dedicated) {
    const writable = data.boardState === "open";
    const last = data.parts.reduce<Part | null>((latest, item) =>
      !latest || Date.parse(item.updatedAt) > Date.parse(latest.updatedAt) ? item : latest, null);
    return <>
      <h1>{value.name} 的看板</h1>
      <p className="context-muted">
        {last && when(last.updatedAt) && `最后修改 ${when(last.updatedAt)}，${actorName(last.updatedBy)}`}
        {!writable && <strong className="board-readonly">只读</strong>}
      </p>
      <button type="button" disabled={pending} onClick={() => void readParts([])}>刷新</button>
      {partError && <p role="alert">{partError}</p>}
      {keyCard()}
      {data.parts.map(item => part(item, writable))}
      {keyList(data.keys)}
      {switchCard(data.parts)}
      {hookCard()}
      {value.pauses.length > 0 && <section className="board-card" aria-label="暂停与解除">
        <h2>暂停与解除</h2>
        <ul>{value.pauses.map(task => <li key={task.id}>
          <Link href={`/tasks?id=${task.id}`}>{task.title}</Link>
          {task.pauseNote !== null && <p><span className="board-waiting">暂停中</span><span>{task.pauseNote}</span></p>}
          {task.unpauseWords !== null && <p className="context-muted">解除暂停时你的原话：“{task.unpauseWords}”</p>}
        </li>)}</ul>
      </section>}
      <button type="button" aria-expanded={columnsShown} onClick={() => setColumnsShown(!columnsShown)}>
        {columnsShown ? "收起任务栏目" : "显示任务栏目"}</button>
      {columnsShown && columns(value)}
    </>;
  }

  const columnName = (column: Col) =>
    [column.emoji, column.title || PART_NAMES[column.key] || "其他内容"].filter(Boolean).join(" ");

  function taskRow(task: Item, value: Extract<Board, { kind: "ok" }>) {
    const pause = value.pauses.find(item => item.id === task.id);
    return <li key={task.id}>
      <Link href={`/tasks?id=${task.id}`}>{task.title}</Link>
      {task.state !== "completed" && <p className="context-muted board-meta">
        <span>{STATE_NAMES[task.state] ?? task.state}</span>
        {task.level && <span>{task.level}</span>}
        {task.manual > 0 && <span>手动分 {task.manual}</span>}
        {task.dispatch !== null && <span>派活第 {task.dispatch} 个</span>}
        {task.focus && <span>当前焦点</span>}
        {task.held && <span>暂不派</span>}
        {task.doFirst && <span>先做它的前置</span>}
        {task.owner && <span>{task.owner}（认领中）</span>}
        {task.ownerWaiting && <span className="board-waiting">等你处理</span>}
      </p>}
      {pause && pause.pauseNote !== null && <p><span className="board-waiting">暂停中</span><span>{pause.pauseNote}</span></p>}
      {pause && pause.unpauseWords !== null && <p className="context-muted">解除暂停时你的原话：“{pause.unpauseWords}”</p>}
    </li>;
  }

  function taskList(key: string, tasks: Item[], value: Extract<Board, { kind: "ok" }>) {
    if (tasks.length === 0) return <p className="context-muted">暂无</p>;
    return <>
      <ul className="board-rows">{(full[key] ? tasks : tasks.slice(0, SHOWN)).map(task => taskRow(task, value))}</ul>
      {!full[key] && tasks.length > SHOWN &&
        <button type="button" onClick={() => setFull({ ...full, [key]: true })}>显示全部 {tasks.length} 条</button>}
    </>;
  }

  // Rename, move, dispatch, kind and remove, shown only while changing the board.
  function columnTools(view: Layout, column: Col, index: number, count: number) {
    const name = columnName(column), draft = renames[column.key], key = column.key;
    const otherDefault = view.columns.some(item => item.isDefault && item.key !== key);
    const note = column.kind !== "tasks" ? "这一栏的文字会从看板上去掉。"
      : count === 0 ? "这一栏现在没有任务。"
      : column.isDefault ? (otherDefault ? `里面 ${count} 条会并到另一个默认栏。` : `里面 ${count} 条待排任务会接在派活的栏后面。`)
      : column.dispatched || !view.dispatchUnplaced ? `里面 ${count} 条会回到待排。`
      : `里面 ${count} 条会回到待排，待排派活时会自动派。`;
    return <div className="board-tools">
      <label>名称<input value={draft?.title ?? column.title} aria-label={`${name} 名称`}
        onChange={event => setRenames({ ...renames, [key]: { emoji: draft?.emoji ?? column.emoji, title: event.target.value } })} /></label>
      <label>图标<input value={draft?.emoji ?? column.emoji} aria-label={`${name} 图标`} size={4} maxLength={8}
        onChange={event => setRenames({ ...renames, [key]: { title: draft?.title ?? column.title, emoji: event.target.value } })} /></label>
      <button type="button" disabled={pending || !draft || !draft.title.trim()}
        onClick={() => void change("edit", { section_key: key, title: draft!.title.trim(), emoji: draft!.emoji })}>保存名称</button>
      <button type="button" disabled={pending || index === 0}
        onClick={() => void change("move", { section_key: key, to: index - 1 })}>上移</button>
      <button type="button" disabled={pending || index === view.columns.length - 1}
        onClick={() => void change("move", { section_key: key, to: index + 1 })}>下移</button>
      {column.kind === "tasks" && <button type="button" disabled={pending}
        onClick={() => void change("edit", { section_key: key, dispatched: !column.dispatched })}>
        {column.dispatched ? "改为只列出、不派" : "改为派给代理"}</button>}
      {!column.isDefault && <button type="button" disabled={pending}
        onClick={() => void change("edit", { section_key: key, kind: column.kind === "tasks" ? "text" : "tasks" })}>
        {column.kind === "tasks" ? "改成文字栏" : "改成任务栏"}</button>}
      {column.locked ? <span className="context-muted">锁定的栏解除锁定后才能删</span>
        : asking === key
          ? <><span role="alert">{note}删错了可以点“撤回上一步”。</span>
            <button type="button" disabled={pending} onClick={() => void change("remove", { section_key: key })}>确认删除</button>
            <button type="button" onClick={() => setAsking("")}>不删</button></>
          : <button type="button" disabled={pending} onClick={() => setAsking(key)}>删除这一栏</button>}
    </div>;
  }

  // The rules of the whole board, a new column, undo and back to the default.
  function boardTools(view: Layout) {
    return <section className="board-card" aria-label="修改看板">
      <h2>整块看板</h2>
      <label>先后怎么排<select value={view.ordering} aria-label="先后怎么排" disabled={pending}
        onChange={event => void change("rules", { ordering: event.target.value })}>
        <option value="rows">按栏里写的行顺序</option>
        <option value="default">按默认排法，不看行顺序</option>
      </select></label>
      <label><input type="checkbox" checked={view.dispatchUnplaced} disabled={pending} aria-label="待排的任务自动派"
        onChange={event => void change("rules", { dispatch_unplaced: event.target.checked })} />待排的任务自动派</label>
      <p>{STATUS_COLUMNS.map(([key, title]) => <label key={key}>
        <input type="checkbox" checked={view.hidden.includes(key)} disabled={pending} aria-label={`藏起 ${title}`}
          onChange={event => void change("rules", { hidden_status: event.target.checked
            ? [...view.hidden, key] : view.hidden.filter(item => item !== key) })} />藏起“{title}” </label>)}</p>
      <div className="board-tools">
        <label>新栏名称<input value={added.title} aria-label="新栏名称" maxLength={60}
          onChange={event => setAdded({ ...added, title: event.target.value })} /></label>
        <label>图标<input value={added.emoji} aria-label="新栏图标" size={4} maxLength={8}
          onChange={event => setAdded({ ...added, emoji: event.target.value })} /></label>
        <label>类型<select value={added.kind} aria-label="新栏类型"
          onChange={event => setAdded({ ...added, kind: event.target.value })}>
          <option value="tasks">任务栏</option>
          <option value="text">文字栏</option>
        </select></label>
        {added.kind === "tasks" && <label><input type="checkbox" checked={added.dispatched} aria-label="新栏派给代理"
          onChange={event => setAdded({ ...added, dispatched: event.target.checked })} />派给代理</label>}
        <button type="button" disabled={pending || !added.title.trim()}
          onClick={() => void change("add", { title: added.title.trim(), emoji: added.emoji, kind: added.kind,
            ...(added.kind === "tasks" ? { dispatched: added.dispatched } : {}) })}>加一栏</button>
      </div>
      <div className="board-tools">
        <button type="button" disabled={pending || !view.canUndo} onClick={() => void change("undo")}>撤回上一步</button>
        {view.custom && (asking === "default"
          ? <><span role="alert">自己加的栏和里面的文字都会从看板上去掉。点错了可以马上“撤回上一步”。</span>
            <button type="button" disabled={pending} onClick={() => void change("restore_default")}>确认恢复默认</button>
            <button type="button" onClick={() => setAsking("")}>不恢复</button></>
          : <button type="button" disabled={pending} onClick={() => setAsking("default")}>恢复默认看板</button>)}
      </div>
    </section>;
  }

  function liveColumn(value: Extract<Board, { kind: "ok" }>, view: Layout, column: Col, index: number, hand: boolean) {
    const stored = column.isDefault ? undefined : dedicated?.parts.find(item => item.key === column.key);
    const writable = !view.preview && dedicated?.boardState === "open";
    const tasks = view.tasks.filter(task => task.column === column.key);
    const name = columnName(column);
    if (column.kind !== "tasks") return <div key={column.key}>
      {stored ? part(stored, writable) : <section className="board-part" aria-label={name}><h2>{name}</h2>
        <p className="context-muted">正在读取…</p></section>}
      {editing && columnTools(view, column, index, 0)}
    </div>;
    return <section key={column.key} className="board-part" aria-label={name}>
      <h2>{column.isDefault && hand ? "待排 · " : ""}{name} <span className="context-muted">{tasks.length} 条，
        {column.dispatched ? "派给代理" : "只列出、不派"}{column.locked ? "，已锁定" : ""}</span></h2>
      {editing && columnTools(view, column, index, tasks.length)}
      {taskList(column.key, tasks, value)}
      {stored && <>
        <button type="button" aria-expanded={!!open[stored.key]} onClick={() => togglePart(stored)}>
          {open[stored.key] ? "收起文字" : view.ordering === "rows" ? "文字内容（行的顺序就是先后）" : "文字内容"}</button>
        {open[stored.key] && partBody(stored, writable)}
      </>}
    </section>;
  }

  function liveBoard(value: Extract<Board, { kind: "ok" }>, view: Layout) {
    const hand = view.columns.some(column => column.kind === "tasks" && !column.isDefault);
    const unplaced = view.tasks.filter(task => task.column === "~pending");
    return <>
      <h1>{value.name} 的看板{view.preview ? "（预览）" : ""}</h1>
      {view.preview && <p role="status">开关还没开，现在派活和排序还按旧的。这里只能看，不能改。{" "}
        <button type="button" onClick={() => { setLayout(null); setDone(false); }}>回到现在的看板</button></p>}
      <p className="context-muted">从上到下就是先后。{view.custom ? "这个项目用自定义看板。" : "这个项目用默认看板。"}</p>
      <button type="button" disabled={pending}
        onClick={() => { void readLayout(done, view.preview); void readParts([]); }}>刷新</button>
      {!view.preview && <button type="button" aria-expanded={editing}
        onClick={() => { setEditing(!editing); setAsking(""); }}>{editing ? "收起修改" : "修改看板"}</button>}
      {layoutError && <p role="alert">{layoutError}</p>}
      {layoutMessage && <p role="alert">{layoutMessage}</p>}
      {partError && <p role="alert">{partError}</p>}
      {!view.preview && keyCard()}
      {editing && boardTools(view)}
      {view.columns.map((column, index) => liveColumn(value, view, column, index, hand))}
      {unplaced.length > 0 && <section className="board-part" aria-label="待排">
        <h2>待排 <span className="context-muted">{unplaced.length} 条</span></h2>
        {taskList("~pending", unplaced, value)}
      </section>}
      {STATUS_COLUMNS.filter(([key]) => !view.hidden.includes(key)).map(([key, title]) => {
        const tasks = view.tasks.filter(task => task.column === key);
        const total = key === "completed" ? view.completedTotal : tasks.length;
        return <section key={key} className="board-part" aria-label={title}>
          <h2>{title} <span className="context-muted">{total} 条</span></h2>
          {key !== "completed" ? taskList(key, tasks, value) : total > 0 && <>
            <button type="button" aria-expanded={done} onClick={() => { setDone(!done); if (!done) void readLayout(true, view.preview); }}>
              {done ? "收起" : "展开"}</button>
            {done && taskList(key, tasks, value)}
            {done && total > 50 && <p className="context-muted">只列最近完成的 50 条。</p>}
          </>}
        </section>;
      })}
      {!view.preview && <>
        {dedicated ? keyList(dedicated.keys)
          : <p><button type="button" disabled={pending} onClick={() => void readParts([])}>查看能读看板的设备</button></p>}
        {hookCard()}
      </>}
    </>;
  }

  // Shown above the present board while the switch is off.
  function previewOffer() {
    return <p><button type="button" disabled={pending} onClick={() => void readLayout(false, true)}>预览新看板</button>
      {layoutError && <span role="alert"> {layoutError}</span>}</p>;
  }

  function body() {
    if (!project || board?.kind === "missing") return <p>找不到这个项目。</p>;
    if (board?.kind === "moved") return <p>这个项目已合并到另一个项目。<Link href={`/board?project=${board.target}`}>打开合并后的看板</Link></p>;
    if (!board) return working ? <p role="status">正在读取…</p> : null;
    if (board.live) {
      if (layout) return liveBoard(board, layout);
      return layoutError ? <p role="alert">{layoutError} <button type="button"
        onClick={() => void readLayout(done)}>重试</button></p> : <p role="status">正在读取…</p>;
    }
    if (layout?.preview) return liveBoard(board, layout);
    if (board.dedicated && dedicated?.viewKind !== "generic") {
      if (dedicated) return <>{previewOffer()}{sections(board, dedicated)}</>;
      return partError ? <p role="alert">{partError} <button type="button" disabled={pending}
        onClick={() => void readParts(OPEN_FIRST, true)}>重试</button></p> : <p role="status">正在读取…</p>;
    }
    return <>
      <h1>{board.name} 的任务看板</h1>
      {previewOffer()}
      {partError && <p role="alert">{partError} <button type="button" disabled={pending}
        onClick={() => void readParts([])}>重试</button></p>}
      {keyCard()}
      {dedicated ? keyList(dedicated.keys)
        : <p><button type="button" disabled={pending} onClick={() => void readParts([])}>查看能读写看板的设备</button></p>}
      {hookCard()}
      {columns(board)}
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
