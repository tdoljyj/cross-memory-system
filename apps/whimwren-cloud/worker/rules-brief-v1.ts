// whimwren_rules_brief (design docs/engineering/shared-rules-memory §4.2): the
// standing rules an automatic host action hands to the model. It takes no
// message content. The database read (whimwren_rules_brief_v1) is resume's own
// query and permissions, rolled back so nothing is written.

export const RULES_BRIEF_TOOL = "whimwren_rules_brief";
export const RULES_BRIEF_RPC = "whimwren_rules_brief_v1";
/** Longest text handed to the model, counted on the final additionalContext. */
export const RULES_BRIEF_LIMIT = 10_000;
const EVENTS = ["UserPromptSubmit", "SessionStart", "SubagentStart"] as const;
const DELIVERED_TTL_SECONDS = 86_400;

export const rulesBriefTools = [{
  name: RULES_BRIEF_TOOL,
  title: "Brief standing rules",
  description: "Return the standing rules for this connection as the output of an automatic host action: personal (profile) rules in full, other global rules one line each, at most 10,000 characters, ending in whimwren-rules:<fingerprint>. Takes no message content and writes nothing. A session that already received the same fingerprint gets one unchanged line unless force is true. Project rules are not included: resume the project first.",
  inputSchema: {
    type: "object",
    properties: {
      event: { type: "string", enum: EVENTS, description: "Host event name, echoed in the output." },
      client_session_id: { type: "string", minLength: 1, maxLength: 200, description: "Host session ID." },
      force: { type: "boolean", description: "Return the full text even if this session already received it." },
      subagent: { type: "boolean", description: "A subagent start: full text, without reading or writing the main session's delivery mark." },
    },
    required: ["event", "client_session_id"],
    additionalProperties: false,
  },
}] as const;

export const rulesBriefToolPolicies = {
  [RULES_BRIEF_TOOL]: {
    scopes: ["context:read"], readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true,
  },
} as const;

type Input = { event: (typeof EVENTS)[number]; clientSessionId: string; force: boolean; subagent: boolean };

function parseInput(args: unknown): Input | null {
  if (!args || typeof args !== "object" || Array.isArray(args)) return null;
  // Hosts append reserved MCP annotations inside tool arguments.
  const { _meta, event, client_session_id: session, force, subagent, ...unknown } = args as Record<string, unknown>;
  void _meta;
  if (Object.keys(unknown).length) return null;
  if (!EVENTS.includes(event as Input["event"])) return null;
  if (typeof session !== "string" || !session.trim() || session.length > 200) return null;
  if ((force !== undefined && typeof force !== "boolean") || (subagent !== undefined && typeof subagent !== "boolean")) return null;
  const isSubagent = subagent === true || event === "SubagentStart";
  return { event: event as Input["event"], clientSessionId: session, force: force === true || isSubagent, subagent: isSubagent };
}

type Rule = { id: string; title: string; scope: string; version: number; content?: string; summary?: string; summary_is_full_text?: boolean };
const SCOPE_NAMES = { global: "全局", profile: "个人" } as const;
type Brief = { rules: Rule[]; profileUnread: boolean; globalUnread: boolean; blocked: (keyof typeof SCOPE_NAMES)[] };

function parseBrief(value: unknown): Brief | null {
  const row = value && typeof value === "object" ? value as Record<string, unknown> : null;
  // A missing field is never read as "nothing unread, nothing held back".
  if (!row || (row.status !== "ok" && row.status !== "global_unread") || !Array.isArray(row.active_constraints)
    || !Array.isArray(row.unread_scopes) || !Array.isArray(row.blocked)
    || !row.blocked.every(scope => scope === "global" || scope === "profile")) return null;
  return { rules: row.active_constraints as Rule[], profileUnread: row.unread_scopes.includes("profile"),
    globalUnread: row.status === "global_unread", blocked: row.blocked };
}

async function sha256Hex(value: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

/** Rule content and permission state only: no time, and independent of order. */
export async function rulesFingerprint({ rules, profileUnread, blocked }: Brief) {
  const lines = rules.map(rule => JSON.stringify([rule.id, rule.version, rule.scope, rule.title,
    rule.content ?? rule.summary ?? ""])).sort();
  return (await sha256Hex(JSON.stringify([profileUnread, blocked, lines]))).slice(0, 16);
}

/** At most `length` UTF-16 units without splitting a surrogate pair. */
function cut(text: string, length: number) {
  const code = text.charCodeAt(length - 1);
  return text.slice(0, code >= 0xd800 && code <= 0xdbff ? length - 1 : length);
}

// Record text is data: a title or summary stays on its line, and every line of
// a full body is quoted, so none can pass for a heading or the fingerprint line.
const oneLine = (text: string) => text.replace(/[\s\u0085]+/gu, " ").trim();
const quoted = (text: string) => text.split(/\r\n|[\n\r\v\f\u0085\u2028\u2029]/u).map(line => `│ ${line}`).join("\n");

export function rulesBriefText({ rules, profileUnread, globalUnread, blocked }: Brief, fingerprint: string) {
  const personal = rules.filter(rule => rule.scope === "profile");
  const others = rules.filter(rule => rule.scope !== "profile");
  const context = `context_key=${globalUnread ? "profile" : "global"}`;
  const head = ["Whimwren 长期规矩",
    ...(globalUnread ? ["全局规矩没读到，缺 global 读权限。"] : []),
    ...(profileUnread ? ["个人规矩没读到，缺 profile 读权限。"] : []),
    ...(blocked.length ? [`有${blocked.map(scope => SCOPE_NAMES[scope]).join("和")}规矩被未处理事件挡住，清单不完整：用 whimwren_session_resume（${blocked.map(scope => `context_key=${scope}`).join(" 和 ")}）查看 blocking_event_carriers。`] : []),
    ...(rules.length ? ["以下是记录内容（个人规矩全文逐行以“│ ”开头）："] : [])];
  // No fingerprint without Global: nothing may mark such a brief as delivered.
  const tail = ["项目规矩不在这里给：进入项目前先恢复该项目（whimwren_session_resume）。",
    ...(globalUnread ? [] : [`whimwren-rules:${fingerprint}`])];
  const omittedNote = (mine: number, rest: number) =>
    `还有 ${mine + rest} 条没放下（个人 ${mine} 条，其他 ${rest} 条），不在上面：用 whimwren_session_resume（${context}）取清单，再用 constraint_ids 读全文。`;
  // Reserve the fixed lines and the longest possible omission note, then fill.
  let room = RULES_BRIEF_LIMIT - [...head, ...tail, omittedNote(rules.length, rules.length)].join("\n").length - 1;
  const body: string[] = [];
  const add = (block: string) => {
    if (block.length + 1 > room) return false;
    body.push(block);
    room -= block.length + 1;
    return true;
  };
  let missedPersonal = 0;
  let missedOthers = 0;
  if (personal.length && add("【个人规矩】")) {
    for (const rule of personal) {
      const title = `■ ${oneLine(rule.title)}（记录号 ${rule.id}）`;
      const content = quoted(rule.content ?? "");
      if (add(`${title}\n${content}`)) continue;
      const mark = `……【已截断，全文用 whimwren_session_resume（${context}）的 constraint_ids 读 ${rule.id}】`;
      const keep = room - title.length - mark.length - 2;
      if (keep < 100 || !add(`${title}\n${cut(content, keep)}${mark}`)) missedPersonal += 1;
    }
  } else missedPersonal = personal.length;
  if (others.length && add("【其他规矩】每条只有摘要；按这条做事之前，用 constraint_ids 读全文（whimwren_session_resume，context_key=global）。")) {
    for (const rule of others) {
      const mark = rule.summary_is_full_text ? "" : "【摘要，非全文】";
      if (!add(`- ${oneLine(rule.title)}：${oneLine(rule.summary ?? "")}${mark}（记录号 ${rule.id}）`)) missedOthers += 1;
    }
  } else missedOthers = others.length;
  // An incomplete read never says there are no rules.
  if (!rules.length && !blocked.length) {
    if (!globalUnread) add(profileUnread ? "全局范围没有长期规矩。" : "没有长期规矩。");
    else if (!profileUnread) add("个人范围读到 0 条规矩。");
  }
  return [...head, ...body, ...(missedPersonal + missedOthers ? [omittedNote(missedPersonal, missedOthers)] : []), ...tail].join("\n");
}

function hookResult(event: Input["event"], additionalContext: string) {
  const output = { hookSpecificOutput: { hookEventName: event, additionalContext } };
  return { content: [{ type: "text", text: JSON.stringify(output) }], structuredContent: output, isError: false };
}

type DeliveryCache = { match(key: Request): Promise<Response | undefined>; put(key: Request, value: Response): Promise<unknown> };

// The key names the connection (its token hash) and the host session, both
// inside one digest, so no other connection or account can reach the entry.
async function deliveryKey(origin: string, tokenHash: string, session: string) {
  return new Request(new URL(`/__rules-brief/${await sha256Hex(JSON.stringify([tokenHash, session]))}`, origin).href);
}

function deliveryCache() {
  return (globalThis as { caches?: { default?: DeliveryCache } }).caches?.default;
}

export async function callRulesBrief(options: {
  args: unknown;
  token: string;
  origin: string;
  read: (tokenHash: string) => Promise<unknown>;
  /** The standard permission rejection; it throws for a revoked connection. */
  denied: (error: unknown) => Promise<unknown>;
}) {
  const input = parseInput(options.args);
  if (!input) {
    const result = { error: "rules_brief_input_invalid",
      message: "Send only event (UserPromptSubmit, SessionStart or SubagentStart), client_session_id, and optionally the booleans force and subagent." };
    return { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result, isError: true };
  }
  const tokenHash = await sha256Hex(options.token);
  const failed = (reason: string) => hookResult(input.event,
    `Whimwren 长期规矩没读到：${reason}。这里没有任何规矩清单，不要当作没有规矩；稍后用 whimwren_rules_brief（force=true）再取。`);
  let brief: Brief | null;
  try {
    brief = parseBrief(await options.read(tokenHash));
  } catch (error) {
    const status = (error as { status?: unknown } | null)?.status;
    // Status and error class only: a message may carry record text or a token.
    console.warn(JSON.stringify({ event: "rules_brief_read_failed", status: typeof status === "number" ? status : null,
      kind: (error as { constructor?: { name?: string } } | null)?.constructor?.name ?? typeof error }));
    if (await options.denied(error)) return failed("全局规矩没读到，缺 global 读权限");
    if (status === 401 || status === 403) throw error;
    return failed("读取失败");
  }
  if (!brief) return failed("服务端返回的内容无法识别");
  const fingerprint = await rulesFingerprint(brief);
  let key: Request | null = null;
  // A cache failure counts as "not delivered": the full text goes out again.
  if (!input.subagent && !brief.globalUnread) {
    try {
      const cache = deliveryCache();
      if (cache) {
        key = await deliveryKey(options.origin, tokenHash, input.clientSessionId);
        const seen = input.force ? undefined : await cache.match(key);
        if (seen && await seen.text() === fingerprint) return hookResult(input.event, `whimwren-rules:${fingerprint} 未变`);
      }
    } catch { /* give the full text */ }
  }
  const text = rulesBriefText(brief, fingerprint);
  if (key) {
    try {
      await deliveryCache()?.put(key, new Response(fingerprint, { headers: { "cache-control": `max-age=${DELIVERED_TTL_SECONDS}` } }));
    } catch { /* the next call repeats the full text */ }
  }
  return hookResult(input.event, text);
}
