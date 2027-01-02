// Client advisories, batch 1 (Tasks 85bd3d6d + 210ac820; proposal v2 Note
// bf25aeb7): the server computes hard signals about a stale client — MCP tools
// the host cannot see, a Skill behind the published version — and returns them
// on resume as `client_advisories`. Batch 1 only returns the signal: no
// contract duty to relay/ack yet (batch 2), no client-side injection (batch 3).
//
// Boundaries kept here:
//   * Fail-open: a malformed or oversized report degrades to an "unknown"
//     advisory and never blocks resume (§1.6). Unknown report fields are
//     ignored, so a newer client can talk to this server.
//   * Batch 1 suppresses the inbox/storage classes (§2.2): the contract's old
//     text rules already cover whimwren_agent_inbox / whimwren_storage_*
//     absence, so an advisory for the same cause would double-report until
//     the contract switches in batch 2.
//   * allowlist/scope advisories are information, never a push to widen
//     access (§2.3): allowlist severity is always low, and a scope advisory
//     is produced only for a tool the client says it actually needed.
//   * owner_message is built from validated counts/versions only; unvalidated
//     report strings never reach it (§1.4).
//   * source=agent_asserted can raise a downgraded advisory but can never
//     resolve one; only observed reports resolve (§1.4, enforced with the
//     database sync in the migration).

export const CLIENT_ADVISORIES_RPC = "whimwren_client_advisories_sync_v1";
// Not an MCP tool: the p_tool whimwren_oauth_call dispatches on.
export const CLIENT_ADVISORIES_OAUTH_TOOL = "whimwren_client_advisories";
export const MANIFEST_SPEC = 1;

export type AdvisorySeverity = "low" | "normal" | "high";
export type AdvisoryKind =
  | "skill_update"
  | "mcp_tools_missing"
  | "mcp_tools_removed"
  | "mcp_schema_stale"
  | "client_report_unknown";
export type MissingClassification = "allowlist" | "stale_cache" | "scope_missing" | "undetermined";

export interface ExpectedTool {
  name: string;
  scopes: readonly string[];
  readOnly: boolean;
}

export interface SkillReport {
  id: string;
  version: string;
  origin: "plugin" | "standalone" | "unknown";
}

export interface ClientReport {
  installationId: string;
  hostKind: "claude-code" | "codex" | "muse" | "other";
  source: "observed" | "agent_asserted";
  skill: SkillReport[] | null;
  discoveredNames: string[] | null;
  visibleNames: string[] | null;
  neededNames: string[];
  filterKind: "none" | "allowlist" | "unknown" | null;
  filterVersion: string | null;
  manifestHash: string | null;
  manifestSpec: number | null;
}

export interface ParsedReport {
  present: boolean;
  malformed: boolean;
  report: ClientReport | null;
}

export interface AdvisoryCandidate {
  id: string;
  key: string;
  kind: AdvisoryKind;
  classification: string;
  severity: AdvisorySeverity;
  action: string;
  owner_message: string;
  details: Record<string, unknown>;
  target: string;
}

// Contract-required tools (§2.1): expected whatever the Binding's scopes are;
// missing one is high severity unless a local allowlist is the proven cause.
// whimwren_agent_inbox is required by the contract too, but batch 1 leaves it
// to the appendix A.3 text rule (see the suppression below).
export const REQUIRED_TOOLS: ReadonlySet<string> = new Set([
  "whimwren_agent_bootstrap",
  "whimwren_session_resume",
  "whimwren_session_checkpoint",
  "whimwren_record_list",
  "whimwren_record_mutate",
  "whimwren_owner_request",
]);

// Batch 1 only (§2.2): same-cause suppression for the inbox/storage classes.
export function batch1SuppressedTool(name: string): boolean {
  return name.startsWith("whimwren_storage_")
    || name.startsWith("whimwren_agent_message")
    || name.startsWith("whimwren_agent_inbox");
}

const MAX_NAMES = 256;
const MAX_SKILL_ENTRIES = 8;
const SEMVER = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
const INSTALLATION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

function nameList(value: unknown): { names: string[] | null; malformed: boolean } {
  if (value === undefined || value === null) return { names: null, malformed: false };
  if (!Array.isArray(value) || value.length > MAX_NAMES) return { names: null, malformed: true };
  const names: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || item.length === 0 || item.length > 128) {
      return { names: null, malformed: true };
    }
    names.push(item);
  }
  return { names, malformed: false };
}

// §1.5: strip host prefixes (mcp__<server>__, namespace.), lowercase, keep
// whimwren_* only. Anything else is unrecognized and never drives a missing
// verdict, so a host prefix cannot false-alarm the whole table.
export function normalizeToolName(raw: string): string | null {
  let name = raw.trim().toLowerCase();
  const prefixed = /^mcp__.+__(whimwren_[a-z0-9_]+)$/.exec(name);
  if (prefixed) name = prefixed[1];
  else if (name.includes("__")) name = name.slice(name.lastIndexOf("__") + 2);
  else if (name.includes(".")) name = name.slice(name.lastIndexOf(".") + 1);
  else if (name.includes(":")) name = name.slice(name.lastIndexOf(":") + 1);
  return /^whimwren_[a-z0-9_]+$/.test(name) ? name : null;
}

function normalizedSet(names: string[] | null): { set: Set<string> | null; unrecognized: string[] } {
  if (names === null) return { set: null, unrecognized: [] };
  const set = new Set<string>();
  const unrecognized: string[] = [];
  for (const raw of names) {
    const name = normalizeToolName(raw);
    if (name) set.add(name);
    else if (/^[a-z0-9_.-]{1,64}$/.test(raw.trim().toLowerCase()) && unrecognized.length < 20) {
      unrecognized.push(raw.trim().toLowerCase());
    }
  }
  return { set, unrecognized };
}

export function parseClientReport(raw: unknown): ParsedReport {
  if (raw === undefined || raw === null) return { present: false, malformed: false, report: null };
  const input = asRecord(raw);
  if (!input) return { present: true, malformed: true, report: null };
  let malformed = false;

  const installationId = typeof input.installation_id === "string"
    && INSTALLATION_ID.test(input.installation_id) ? input.installation_id : "unknown";
  if (input.installation_id !== undefined && installationId === "unknown") malformed = true;
  const hostKind = ["claude-code", "codex", "muse"].includes(String(input.host_kind))
    ? input.host_kind as ClientReport["hostKind"] : "other";
  // Anything that is not a deterministic observer is downgraded, never trusted.
  const source = input.source === "observed" ? "observed" : "agent_asserted";

  let skill: SkillReport[] | null = null;
  if (input.skill !== undefined && input.skill !== null) {
    if (!Array.isArray(input.skill) || input.skill.length > MAX_SKILL_ENTRIES) {
      malformed = true;
    } else {
      skill = [];
      for (const item of input.skill) {
        const entry = asRecord(item);
        if (!entry || typeof entry.id !== "string" || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(entry.id)
          || typeof entry.version !== "string" || !SEMVER.test(entry.version)) {
          malformed = true;
          continue;
        }
        skill.push({
          id: entry.id,
          version: entry.version,
          origin: entry.origin === "plugin" || entry.origin === "standalone" ? entry.origin : "unknown",
        });
      }
    }
  }

  const tools = asRecord(input.tools);
  if (input.tools !== undefined && input.tools !== null && !tools) malformed = true;
  const discovered = nameList(tools?.discovered_names);
  const visible = nameList(tools?.visible_names);
  const needed = nameList(tools?.needed_names);
  malformed = malformed || discovered.malformed || visible.malformed || needed.malformed;
  const filter = asRecord(tools?.filter);
  const manifestHash = typeof tools?.manifest_hash === "string"
    && /^[0-9a-f]{64}$/.test(tools.manifest_hash) ? tools.manifest_hash : null;
  if (tools?.manifest_hash !== undefined && tools.manifest_hash !== null && !manifestHash) malformed = true;

  return {
    present: true,
    malformed,
    report: {
      installationId,
      hostKind,
      source,
      skill,
      discoveredNames: discovered.names,
      visibleNames: visible.names,
      neededNames: needed.names ?? [],
      filterKind: filter && ["none", "allowlist", "unknown"].includes(String(filter.kind))
        ? filter.kind as ClientReport["filterKind"] : null,
      filterVersion: typeof filter?.version === "string" && filter.version.length <= 64
        ? filter.version : null,
      manifestHash,
      manifestSpec: Number.isSafeInteger(tools?.manifest_spec) ? Number(tools?.manifest_spec) : null,
    },
  };
}

export function parseAdvisoryAck(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is string =>
    typeof item === "string" && item.length > 0 && item.length <= 160).slice(0, 32);
}

// The resume RPC's own allowlist must never see the advisory inputs: they are
// consumed by the Worker fold-in, and an older database would refuse them.
export function stripAdvisoryInputs(args: unknown): unknown {
  const input = asRecord(args);
  if (!input || (!("client_report" in input) && !("advisory_ack" in input))) return args;
  const { client_report: _report, advisory_ack: _ack, ...rest } = input;
  void _report; void _ack;
  return rest;
}

export function compareSemver(a: string, b: string): number {
  const parse = (value: string) => value.split(/[-+]/)[0].split(".").map(part => Number(part) || 0);
  const [x, y] = [parse(a), parse(b)];
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
}

// Stable short hash for advisory ids/keys (identity, not security): the id
// changes exactly when kind, classification or target changes (§1.3/§1.7).
function shortHash(value: string): string {
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < value.length; i++) {
    const ch = value.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (h2 >>> 0).toString(16).padStart(8, "0") + (h1 >>> 0).toString(16).padStart(8, "0");
}

function candidate(
  kind: AdvisoryKind, classification: string, severity: AdvisorySeverity, action: string,
  target: string, ownerMessage: string, details: Record<string, unknown>,
): AdvisoryCandidate {
  const key = `${kind}:${classification}:${shortHash(target)}`;
  // The database caps target at 512 chars (migration 20270101193000) and
  // rejects the whole sync past it; the Worker then fails open to an empty
  // advisory list. A missing-tools target is the joined name list, which
  // crosses 512 at ~21 tools — exactly the stalest clients went silent.
  // The key already hashes the full target, so cap only the stored copy
  // (with the hash suffix keeping distinct sets distinguishable) and ids
  // stay unchanged.
  const storedTarget = target.length <= 512 ? target
    : `${target.slice(0, 512 - 17)}:${shortHash(target)}`;
  return { id: key, key, kind, classification, severity, action, target: storedTarget, owner_message: ownerMessage, details };
}

const assertedNote = (source: ClientReport["source"]) =>
  source === "agent_asserted" ? "（据 agent 上报，未经确定性观测）" : "";

export interface ComputeInput {
  parsed: ParsedReport;
  expected: ExpectedTool[];
  bindingScopes: readonly string[];
  latestVersions: Readonly<Record<string, string>>;
  // When the current skill.whimwren version was first served by this
  // deployment; the 48h channel grace (§3) runs from there. Null = unknown,
  // no grace applied.
  skillReleasedAt: string | null;
  manifestHash: string | null;
  now: Date;
}

export function computeCandidates(input: ComputeInput): AdvisoryCandidate[] {
  const { parsed, expected, bindingScopes, latestVersions, now } = input;
  if (!parsed.present) return [];
  if (parsed.malformed && !parsed.report) {
    return [candidate("client_report_unknown", "malformed", "low", "verify_client_report",
      "malformed",
      "Whimwren 收到了一份无法解析的客户端上报，暂时无法判断工具表和 Skill 是否最新。 / Whimwren received a client report it could not parse, so tool and Skill freshness is unknown.",
      { reason: "malformed_report" })];
  }
  const report = parsed.report as ClientReport;
  const out: AdvisoryCandidate[] = [];
  const note = assertedNote(report.source);
  const expectedByName = new Map(expected
    .filter(tool => !batch1SuppressedTool(tool.name))
    .map(tool => [tool.name, tool]));
  const granted = (tool: ExpectedTool) => tool.scopes.every(scope => bindingScopes.includes(scope));
  const isExpected = (tool: ExpectedTool) => REQUIRED_TOOLS.has(tool.name) || granted(tool);

  // --- Skill / plugin versions (§3) ---
  if (report.skill !== null) {
    for (const entry of report.skill) {
      const latest = latestVersions[entry.id];
      if (!latest || !SEMVER.test(latest)) continue;
      if (compareSemver(entry.version, latest) >= 0) continue; // current or ahead: no advisory
      if (entry.id === "whimwren" && input.skillReleasedAt) {
        const released = Date.parse(input.skillReleasedAt);
        if (Number.isFinite(released) && now.getTime() - released < 48 * 3600 * 1000) continue;
      }
      const label = entry.id === "whimwren" ? "Whimwren Skill" : entry.id;
      out.push(candidate("skill_update", entry.origin, "normal",
        entry.origin === "plugin" ? "update_plugin" : entry.origin === "standalone" ? "update_skill" : "update_manual",
        `${entry.id}@${latest}`,
        `${label} 有新版 ${latest}，这台装的是 ${entry.version}。更新需 Owner 确认，更新后新会话生效。${note} / ${label} ${latest} is available; this installation has ${entry.version}. Updating needs the Owner's confirmation and takes effect in a new session.`,
        {
          component: entry.id, installed: entry.version, latest, origin: entry.origin,
          update_mode: entry.origin === "plugin" ? "plugin_channel"
            : entry.origin === "standalone" ? "skill_directory" : "manual",
          requires_owner_confirmation: true, source: report.source,
        }));
    }
  }

  // --- MCP tools (§2.1) ---
  const discovered = normalizedSet(report.discoveredNames);
  const visible = normalizedSet(report.visibleNames);
  const needed = new Set(report.neededNames
    .map(normalizeToolName).filter((name): name is string => name !== null));
  const haveTools = discovered.set !== null || visible.set !== null;
  if (haveTools) {
    const missing = new Map<MissingClassification, ExpectedTool[]>();
    const add = (classification: MissingClassification, tool: ExpectedTool) => {
      const list = missing.get(classification) ?? [];
      list.push(tool);
      missing.set(classification, list);
    };
    for (const tool of expectedByName.values()) {
      const inDiscovered = discovered.set?.has(tool.name);
      const inVisible = visible.set?.has(tool.name);
      if (inVisible) continue;
      if (discovered.set && visible.set) {
        if (inDiscovered && !inVisible) { add("allowlist", tool); continue; }
        if (!inDiscovered) {
          if (isExpected(tool)) add("stale_cache", tool);
          else if (needed.has(tool.name)) add("scope_missing", tool);
          continue;
        }
      }
      // One layer only: the cause cannot be told apart (§2.1).
      if (isExpected(tool)) add("undetermined", tool);
      else if (needed.has(tool.name)) add("scope_missing", tool);
    }
    for (const [classification, tools] of missing) {
      const names = tools.map(tool => tool.name).sort();
      const requiredMissing = names.filter(name => REQUIRED_TOOLS.has(name));
      const severity: AdvisorySeverity = classification === "allowlist" ? "low"
        : classification === "scope_missing" ? "normal"
        : requiredMissing.length > 0 ? "high" : "normal";
      const action = classification === "allowlist" ? "review_allowlist"
        : classification === "stale_cache" ? "reconnect"
        : classification === "scope_missing" ? "request_scope" : "verify_reconnect";
      const count = names.length;
      const message = classification === "allowlist"
        ? `有 ${count} 个 Whimwren 工具被这台的本地 allowlist 挡住，agent 看不到。审过 schema 后可放行；有意不放行可在 Whimwren 的客户端提醒页标记抑制。${note} / ${count} Whimwren tools are held back by this installation's local allowlist. Review their schemas before allowing them, or mark them intentional on the client advisories page.`
        : classification === "stale_cache"
          ? `这台的宿主缓存了旧的 Whimwren 工具表，缺 ${count} 个工具。断开并重新连接 Whimwren 后应恢复。${note} / This host cached an old Whimwren tool list and is missing ${count} tools. Disconnect and reconnect Whimwren to refresh it.`
          : classification === "scope_missing"
            ? `有 ${count} 个刚需用到的 Whimwren 工具需要这条连接还没有的权限。可通过 Owner 确认流程申请，不必直接重连扩权。${note} / ${count} needed Whimwren tools require scopes this connection does not have. Request them through the Owner confirmation flow.`
            : `这台缺 ${count} 个 Whimwren 工具，暂时分不清是宿主缓存旧表还是本地 allowlist。先重连验证，仍缺再查 allowlist。${note} / This installation is missing ${count} Whimwren tools; whether the host cached an old list or a local allowlist filters them is unclear. Reconnect first, then check the allowlist.`;
      out.push(candidate("mcp_tools_missing", classification, severity, action,
        names.join(","), message, {
          missing_tools: names,
          required_missing: requiredMissing,
          tool_risk: Object.fromEntries(tools.map(tool => [tool.name,
            tool.scopes.includes("audit:read") || !tool.readOnly ? "high" : "normal"])),
          filter_kind: report.filterKind, filter_version: report.filterVersion,
          source: report.source,
        }));
    }

    // Reported but no longer served: calling it would fail (§2.1 removed).
    // whimwren_account_profile is served in tools/list only to authenticated
    // account connections and is not in the expected table; an accurate
    // report carrying it is not a removed tool.
    const reported = new Set([...(discovered.set ?? []), ...(visible.set ?? [])]);
    const removed = [...reported]
      .filter(name => !expectedByName.has(name) && !batch1SuppressedTool(name)
        && name !== "whimwren_account_profile"
        && !expected.some(tool => tool.name === name))
      .sort();
    if (removed.length > 0) {
      out.push(candidate("mcp_tools_removed", "removed", "normal", "reconnect",
        removed.join(","),
        `这台的工具表里有 ${removed.length} 个 Whimwren 已下线或改名的工具。重新连接可刷新工具表。${note} / This host's tool list still carries ${removed.length} Whimwren tools that were removed or renamed. Reconnect to refresh the list.`,
        { removed_tools: removed, source: report.source }));
    }

    // Names complete but schemas moved (§1.5): only judged when the report
    // carries a manifest hash of the current spec and nothing is missing.
    if (report.manifestHash && report.manifestSpec === MANIFEST_SPEC && input.manifestHash
      && report.manifestHash !== input.manifestHash && missing.size === 0 && removed.length === 0) {
      out.push(candidate("mcp_schema_stale", "schema_only", "normal", "reconnect",
        input.manifestHash,
        `Whimwren 工具的参数定义已更新，这台缓存的是旧版定义。重新连接可刷新。${note} / Whimwren tool schemas have changed since this host cached them. Reconnect to refresh.`,
        { manifest_hash: input.manifestHash, reported_manifest_hash: report.manifestHash, source: report.source }));
    }
  }

  // --- Partial reporting (§1.7): unknown covers only the unreported part. ---
  const missingParts: string[] = [];
  if (report.skill === null) missingParts.push("skill");
  if (!haveTools) missingParts.push("tools");
  if (parsed.malformed) missingParts.push("malformed_fields");
  if (missingParts.length > 0) {
    out.push(candidate("client_report_unknown", "partial", "low", "verify_client_report",
      missingParts.sort().join(","),
      `这台的客户端上报不完整（缺 ${missingParts.join("、")}），Whimwren 无法判断对应部分是否最新。${note} / This installation's client report is incomplete (missing ${missingParts.join(", ")}), so that part's freshness is unknown.`,
      { missing_parts: missingParts, source: report.source }));
  }
  return out;
}

// Which advisory kinds a report is evidence about, for resolution: an
// observed report resolves kinds it covers and no longer raises; an
// agent_asserted report resolves nothing (§1.4).
export function coveredKinds(parsed: ParsedReport): AdvisoryKind[] {
  if (!parsed.present || !parsed.report || parsed.report.source !== "observed") return [];
  const kinds: AdvisoryKind[] = [];
  if (parsed.report.skill !== null) kinds.push("skill_update");
  if (parsed.report.discoveredNames !== null || parsed.report.visibleNames !== null) {
    kinds.push("mcp_tools_missing", "mcp_tools_removed", "mcp_schema_stale");
  }
  if (parsed.report.skill !== null
    && (parsed.report.discoveredNames !== null || parsed.report.visibleNames !== null)) {
    kinds.push("client_report_unknown");
  }
  return kinds;
}

export function buildSyncInput(args: {
  parsed: ParsedReport;
  ack: string[];
  candidates: AdvisoryCandidate[];
  latestSkillVersion: string | null;
}): Record<string, unknown> {
  const report = args.parsed.report;
  return {
    action: "sync",
    installation_id: report?.installationId ?? "unknown",
    host_kind: report?.hostKind ?? "other",
    source: report?.source ?? "agent_asserted",
    report_present: args.parsed.present,
    report_malformed: args.parsed.malformed,
    skill_summary: report?.skill ?? [],
    manifest_hash: report?.manifestHash ?? null,
    covered_kinds: coveredKinds(args.parsed),
    candidates: args.candidates,
    ack: args.ack,
    latest_skill_version: args.latestSkillVersion,
  };
}

// Canonical JSON (sorted keys, no whitespace) for schema hashing (§1.5).
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
}

async function sha256Hex(value: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  return [...digest].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

// Manifest spec v1 (§1.5): hash of the sorted "name@schema_hash" list, where
// schema_hash is the sha256 of the tool's canonical-JSON input schema.
export async function manifestHash(
  tools: ReadonlyArray<{ name: string; inputSchema?: unknown }>,
): Promise<string> {
  const lines = await Promise.all(tools.map(async tool =>
    `${tool.name}@${await sha256Hex(canonicalJson(tool.inputSchema ?? {}))}`));
  lines.sort();
  return sha256Hex(lines.join("\n"));
}

export function withClientAdvisoriesResult(
  value: unknown,
  syncResult: unknown,
  mcpTools: { manifest_hash: string; tool_count: number; manifest_spec: number },
): unknown {
  const body = asRecord(value);
  if (!body || body.error) return value;
  const sync = asRecord(syncResult);
  const advisories = sync && Array.isArray(sync.advisories) ? sync.advisories : [];
  return { ...body, client_advisories: advisories, mcp_tools: mcpTools };
}
