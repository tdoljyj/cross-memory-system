// The red PR reminder next to an answer (task 8b5b3ef4 1a; plan v1.2 §7/§9):
// one read per call, beside the answer's own folds. Behind
// WHIMWREN_RED_PR_REMINDERS_V1, so that deploying the Worker before the
// migration changes nothing. A failed read adds nothing and never fails the
// call it sits next to. Titles, reasons and claim ids stay short strings; the
// full record stays in the database.

export interface RedPrReminderFeatureEnv {
  WHIMWREN_RED_PR_REMINDERS_V1?: string;
}
export function redPrRemindersEnabled(env: RedPrReminderFeatureEnv) {
  return /^(1|true|on|enabled)$/i.test(env.WHIMWREN_RED_PR_REMINDERS_V1?.trim() ?? "");
}

export const RED_PR_REMINDERS_RPC = "whimwren_red_pr_reminders_v1";
// Not an MCP tool: the p_tool whimwren_oauth_call dispatches on.
export const RED_PR_REMINDERS_OAUTH_TOOL = "whimwren_red_pr_reminders";

const asRecord = (value: unknown) => value && typeof value === "object" && !Array.isArray(value)
  ? value as Record<string, unknown> : null;

// "active": false means this holder has no red PR: do not ask again for a minute, as response reminders do.
const QUIET_MS = 60_000, QUIET_MAX = 5_000;
const quiet = new Map<string, number>();
export async function readRedPrReminders(caller: string, read: () => Promise<unknown>, now = Date.now()): Promise<Record<string, unknown> | null> {
  if ((quiet.get(caller) ?? 0) > now) return null;
  quiet.delete(caller);
  try {
    const answer = asRecord(await read());
    if (answer?.status !== "ok") return null;
    if (answer.active !== true) {
      if (quiet.size >= QUIET_MAX) quiet.clear();
      quiet.set(caller, now + QUIET_MS);
      return null;
    }
    return answer;
  } catch {
    return null;
  }
}

const short = (value: unknown, max: number) => {
  const text = String(value ?? "");
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};

// One line per red PR: what, which kind, whether the claim still lives, and
// up to three reasons. Never more than five lines (the read caps at five).
export function redPrReminderLine(item: unknown): string | null {
  const row = asRecord(item);
  if (!row || typeof row.pr_ref !== "string") return null;
  const kind = row.kind === "fix" ? "要修" : "差手续";
  const lease = row.lease_live === false ? "（认领租约已过期）" : "";
  const reasons = Array.isArray(row.reasons) ? row.reasons.slice(0, 3).map(reason => short(reason, 80)) : [];
  return `${short(row.pr_ref, 120)}：${kind}${lease}${reasons.length ? `（${reasons.join("、")}）` : ""}`;
}

export function withRedPrReminders<T>(value: T, reminders: Record<string, unknown> | null): T {
  const body = asRecord(value);
  if (!body || body.error || !reminders || reminders.active !== true) return value;
  // An answer that already carries the reminder does not say it twice.
  if ("red_pr_reminders" in body) return value;
  const lines = (Array.isArray(reminders.red_pr_reminders) ? reminders.red_pr_reminders
    : []).map(redPrReminderLine).filter((line): line is string => Boolean(line));
  if (!lines.length) return value;
  return { ...body, red_pr_reminders: ["有红 PR 待处理：", ...lines].join("\n") } as T;
}