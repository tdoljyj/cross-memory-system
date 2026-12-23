// 489152fa B6 batch 1 (MCP tool dual names) renamed the public MCP tool names
// at the release boundary; B8-G retired the old public clued_* names. Internal
// canonical names (the handler registry keys) stay clued_*; only the public
// boundary (tools/list names, tools/call names, agent-facing text) uses
// whimwren_*. tools/call accepts only whimwren_X, which canonicalizes to the
// internal clued_X by syntax alone, never by lookup, so an unknown whimwren_
// name stays unknown. A public clued_X name is refused like any unknown name.

export const LEGACY_TOOL_PREFIX = "clued_";
export const PUBLIC_TOOL_PREFIX = "whimwren_";

/** What a retired public clued_X name canonicalizes to. No tool is registered
 * under it and it carries no clued_ prefix, so every dispatcher and scope check
 * treats it as an unknown tool. */
export const RETIRED_TOOL_NAME = "retired_public_tool_name";

/** whimwren_X -> internal clued_X by grammar. A public clued_X name is retired
 * (B8-G) and maps to RETIRED_TOOL_NAME, never to the internal clued_X tool;
 * anything else passes through unchanged and stays unknown. No table. */
export function canonicalToolName(name: unknown): unknown {
  if (typeof name !== "string") return name;
  if (name.startsWith(PUBLIC_TOOL_PREFIX)) return LEGACY_TOOL_PREFIX + name.slice(PUBLIC_TOOL_PREFIX.length);
  if (name.startsWith(LEGACY_TOOL_PREFIX)) return RETIRED_TOOL_NAME;
  return name;
}

/** clued_X -> whimwren_X at the publish boundary. */
export function publicToolName(name: string): string {
  return name.startsWith(LEGACY_TOOL_PREFIX) ? PUBLIC_TOOL_PREFIX + name.slice(LEGACY_TOOL_PREFIX.length) : name;
}

// Known tool names for publicToolText, registered by the continuity handler at
// module load (every tool definition, including storage and profile, regardless
// of feature flags). Empty until registered; callers then pass text through.
const knownToolNames = new Set<string>();
let publicToolPattern: RegExp | null = null;

export function registerPublicToolNames(names: Iterable<string>) {
  for (const name of names) {
    if (typeof name === "string" && name.startsWith(LEGACY_TOOL_PREFIX)) knownToolNames.add(name);
  }
  publicToolPattern = null;
}

/** True only for a clued_ tool name the continuity handler registered. Used by
 * the B8-G0 count-only logs: client text that is not a registered tool name (a
 * typo, free text, a clued_-prefixed credential) is never logged verbatim. */
export function isKnownLegacyToolName(name: unknown): name is string {
  return typeof name === "string" && knownToolNames.has(name);
}

function wholeWordPattern(): RegExp | null {
  if (!knownToolNames.size) return null;
  publicToolPattern ??= new RegExp(
    `(?<![A-Za-z0-9_])${[...knownToolNames]
      .sort((a, b) => b.length - a.length)
      .map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join("|")}(?![A-Za-z0-9_])`,
    "g",
  );
  return publicToolPattern;
}

/** Replace only whole-word occurrences of known tool names (longest first,
 * right boundary (?![A-Za-z0-9_])) with their whimwren_ public names. Credential
 * prefixes (clued_bnd_, clued_lk_, clued_p5s_), _meta keys, RPC names and URLs
 * are not tool names, so they are untouched. */
export function publicToolText(text: string): string {
  const pattern = wholeWordPattern();
  return pattern ? text.replace(pattern, (name) => publicToolName(name)) : text;
}