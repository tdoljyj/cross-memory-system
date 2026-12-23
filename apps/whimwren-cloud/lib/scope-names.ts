// The only place the web pages take a scope's display name and description from
// (ScopeModel.v0.1 §1.2, §4.1). The database side is whimwren_private.scope_display_name_v1;
// tests/scope-names-db.test.mjs proves both agree. Scope ids and stored grants never change here.
export type ScopeLocale = "zh" | "en";
export type ScopeNameId = "profile" | "global";
type Text = Record<ScopeLocale, string>;

export const SCOPE_NAMES: Record<ScopeNameId, Text> = {
  profile: { zh: "个人资料", en: "Profile" },
  global: { zh: "日常", en: "Everyday" },
};
export const SCOPE_DESCRIPTIONS: Record<ScopeNameId | "project", Text> = {
  profile: { zh: "你的身份、偏好、长期背景，以及你对 AI 的要求。", en: "Your identity, preferences, background, and how you want AI to work with you." },
  global: { zh: "不属于任何项目的待办、想法和决定，以及各项目的先后安排。", en: "To-dos, ideas and decisions outside any project, plus priorities across projects." },
  project: { zh: "该项目的目标、任务、决定和进展。", en: "This project's goals, tasks, decisions and progress." },
};
// Fixed display order: profile, everyday, then projects.
export const PERSONAL_SCOPE_IDS: readonly ScopeNameId[] = ["profile", "global"];
export const PROFILE_FACT_LABEL: Text = { zh: "个人事实", en: "Personal fact" };

export const isNamedScope = (id: unknown): id is ScopeNameId => id === "profile" || id === "global";
export const scopeName = (id: ScopeNameId, locale: ScopeLocale = "zh") => SCOPE_NAMES[id][locale];
export const scopeDescription = (id: ScopeNameId | "project", locale: ScopeLocale = "zh") => SCOPE_DESCRIPTIONS[id][locale];
// Description for a record scope id ("profile", "global", "project:<id>", "project:*"); null for anything else.
export const describeScope = (id: string, locale: ScopeLocale = "zh") => isNamedScope(id) ? scopeDescription(id, locale)
  : id.startsWith("project:") ? scopeDescription("project", locale) : null;
