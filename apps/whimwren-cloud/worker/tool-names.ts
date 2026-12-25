// 489152fa B6 batch 1 (MCP tool dual names) renamed the public MCP tool names
// at the release boundary; B8-G retired the old public clued_* names; B8 then
// renamed the internal canonical names (the handler registry keys) to the same
// whimwren_* names, so tools/list, tools/call, policies and handlers all use
// one name. This file is the one place the old clued_ tool prefix stays:
//   * a public clued_X name in tools/call is still retired (B8-G) and is
//     refused like any unknown name (canonicalToolName);
//   * text that still carries an old whole-word tool name (database messages,
//     two sha256-pinned modules) is published with the whimwren_ name
//     (publicToolText);
//   * three boundaries outside this change still speak clued_X: the database
//     p_tool of whimwren_oauth_call and the tool names compared inside the
//     sha256-pinned permission-guidance.ts and result-sanitization.ts
//     (legacyToolName).

export const LEGACY_TOOL_PREFIX = "clued_";
export const PUBLIC_TOOL_PREFIX = "whimwren_";

/** What a retired public clued_X name canonicalizes to. No tool is registered
 * under it and it carries no whimwren_ prefix, so every dispatcher and scope
 * check treats it as an unknown tool. */
export const RETIRED_TOOL_NAME = "retired_public_tool_name";

/** The name tools/call dispatches on. A whimwren_X name is already canonical; a
 * public clued_X name is retired (B8-G) and maps to RETIRED_TOOL_NAME, never to
 * the whimwren_X tool; anything else passes through unchanged and stays
 * unknown. No table. */
export function canonicalToolName(name: unknown): unknown {
  if (typeof name !== "string") return name;
  if (name.startsWith(LEGACY_TOOL_PREFIX)) return RETIRED_TOOL_NAME;
  return name;
}

/** The published name: whimwren_X stays whimwren_X; an old clued_X spelling
 * (from text that predates the rename) becomes whimwren_X. */
export function publicToolName(name: string): string {
  return name.startsWith(LEGACY_TOOL_PREFIX) ? PUBLIC_TOOL_PREFIX + name.slice(LEGACY_TOOL_PREFIX.length) : name;
}

/** whimwren_X -> clued_X, only for the boundaries that still compare the old
 * spelling: the database p_tool of whimwren_oauth_call (its CASE list is a
 * database change of its own) and the sha256-pinned permission-guidance.ts and
 * result-sanitization.ts. Anything else passes through unchanged. */
export function legacyToolName<T>(name: T): T | string {
  if (typeof name !== "string" || !name.startsWith(PUBLIC_TOOL_PREFIX)) return name;
  return LEGACY_TOOL_PREFIX + name.slice(PUBLIC_TOOL_PREFIX.length);
}

// Old whole-word spellings (clued_X) of the known tool names, registered by the
// continuity handler at module load (every tool definition, including storage
// and profile, regardless of feature flags). Empty until registered; callers
// then pass text through.
const knownLegacyToolNames = new Set<string>();
let publicToolPattern: RegExp | null = null;

export function registerPublicToolNames(names: Iterable<string>) {
  for (const name of names) {
    if (typeof name === "string" && name.startsWith(PUBLIC_TOOL_PREFIX)) {
      knownLegacyToolNames.add(LEGACY_TOOL_PREFIX + name.slice(PUBLIC_TOOL_PREFIX.length));
    }
  }
  publicToolPattern = null;
}

/** True only for the old clued_ spelling of a tool the continuity handler
 * registered. Used by the B8-G0 count-only logs: client text that is not a
 * registered tool name (a typo, free text, a clued_-prefixed credential) is
 * never logged verbatim. */
export function isKnownLegacyToolName(name: unknown): name is string {
  return typeof name === "string" && knownLegacyToolNames.has(name);
}

function wholeWordPattern(): RegExp | null {
  if (!knownLegacyToolNames.size) return null;
  publicToolPattern ??= new RegExp(
    // The alternation is grouped, so both boundaries apply to every name (before
    // the rename the ungrouped form bound them to the first and last name only).
    `(?<![A-Za-z0-9_])(?:${[...knownLegacyToolNames]
      .sort((a, b) => b.length - a.length)
      .map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join("|")})(?![A-Za-z0-9_])`,
    "g",
  );
  return publicToolPattern;
}

/** Replace only whole-word occurrences of the old spelling of known tool names
 * (longest first, right boundary (?![A-Za-z0-9_])) with their whimwren_ public
 * names. Credential prefixes (clued_bnd_, clued_lk_, clued_p5s_), _meta keys,
 * RPC names and URLs are not tool names, so they are untouched. */
export function publicToolText(text: string): string {
  const pattern = wholeWordPattern();
  return pattern ? text.replace(pattern, (name) => publicToolName(name)) : text;
}
