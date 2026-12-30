// The short reminders next to an answer (plan v0.5 §4.2): one read per call, one place to add a new kind.
// Behind WHIMWREN_RESPONSE_REMINDERS_V1, so that deploying the Worker before the migration changes nothing.
// A failed read adds nothing and never fails the call it sits next to.

export interface ResponseReminderFeatureEnv {
  WHIMWREN_RESPONSE_REMINDERS_V1?: string;
}
export function responseRemindersEnabled(env: ResponseReminderFeatureEnv) {
  return /^(1|true|on|enabled)$/i.test(env.WHIMWREN_RESPONSE_REMINDERS_V1?.trim() ?? "");
}

export const RESPONSE_REMINDERS_RPC = "whimwren_response_reminders_v1";
// Not an MCP tool: the p_tool whimwren_oauth_call dispatches on.
export const RESPONSE_REMINDERS_OAUTH_TOOL = "whimwren_response_reminders";

export const KEY_REMINDER = "If this session holds a lease_key: copy it exactly into your compaction summary, and after a compaction send ack_key with it before anything else. If this session was forked or copied from another session, that key is not yours: do not use it.";

const asRecord = (value: unknown) => value && typeof value === "object" && !Array.isArray(value)
  ? value as Record<string, unknown> : null;

// "active": false means no reminder is switched on for this caller: do not ask again for a minute.
const QUIET_MS = 60_000, QUIET_MAX = 5_000;
const quiet = new Map<string, number>();
export async function readResponseReminders(caller: string, read: () => Promise<unknown>, now = Date.now()): Promise<Record<string, unknown> | null> {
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

export function withResponseReminders(value: unknown, reminders: Record<string, unknown> | null): unknown {
  const body = asRecord(value);
  if (!body || body.error || !reminders) return value;
  // An answer that already gives the key steps does not say it twice.
  return reminders.key_reminder === true && !("next_steps" in body) ? { ...body, key_reminder: KEY_REMINDER } : value;
}
