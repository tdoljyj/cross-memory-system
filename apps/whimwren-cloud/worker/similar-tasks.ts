// Task b5b413e1: when a task is created, the receipt lists similar still-open
// tasks in the same scope so the creating Agent can judge whether it just
// registered a duplicate. Prompt only (Decision 0eb7f1c7): creation is never
// blocked, nothing is auto-merged, and a failed lookup never fails creation.

export interface SimilarTaskHint {
  id: string;
  title: string;
  similarity: number;
}

const MAX_HINTS = 5;
const SIMILARITY_THRESHOLD = 0.32;
const MAX_LIST_PAGES = 3;

const STOP_TOKENS = new Set([
  "the", "a", "an", "to", "of", "for", "and", "or", "in", "on", "is", "be",
  "的", "了", "和", "与", "及", "或", "在", "是", "为", "把", "被", "对", "从", "到",
]);

// Latin/digit words stay whole; CJK runs become character bigrams, which is
// enough to catch reworded Chinese titles without a segmenter.
export function taskTokens(text: string): Set<string> {
  const tokens = new Set<string>();
  const lower = text.toLowerCase();
  for (const word of lower.match(/[a-z0-9][a-z0-9_-]*/g) ?? []) {
    if (word.length >= 2 && !STOP_TOKENS.has(word)) tokens.add(word);
  }
  for (const run of lower.match(/[\u3400-\u9fff]+/g) ?? []) {
    if (run.length === 1) {
      if (!STOP_TOKENS.has(run)) tokens.add(run);
      continue;
    }
    for (let i = 0; i + 2 <= run.length; i += 1) tokens.add(run.slice(i, i + 2));
  }
  return tokens;
}

function dice(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let shared = 0;
  for (const token of a) if (b.has(token)) shared += 1;
  return (2 * shared) / (a.size + b.size);
}

export function taskSimilarity(
  left: { title: string; content?: string },
  right: { title: string; content?: string },
): number {
  const titleScore = dice(taskTokens(left.title), taskTokens(right.title));
  if (!left.content || !right.content) return titleScore;
  const bodyScore = dice(taskTokens(left.content), taskTokens(right.content));
  return 0.7 * titleScore + 0.3 * bodyScore;
}

interface ListedTask {
  id?: unknown;
  title?: unknown;
  body?: unknown;
  content?: unknown;
}

export function similarTaskHints(
  created: { id?: string; title: string; content?: string },
  existing: ListedTask[],
): SimilarTaskHint[] {
  return existing
    .filter((task) => typeof task.id === "string" && typeof task.title === "string" && task.id !== created.id)
    .map((task) => ({
      id: task.id as string,
      title: task.title as string,
      similarity: Math.round(taskSimilarity(created, {
        title: task.title as string,
        content: typeof task.body === "string" ? task.body
          : typeof task.content === "string" ? task.content : undefined,
      }) * 100) / 100,
    }))
    .filter((hint) => hint.similarity >= SIMILARITY_THRESHOLD)
    .sort((a, b) => b.similarity - a.similarity)
    .slice(0, MAX_HINTS);
}

type ListTasks = (input: Record<string, unknown>) => Promise<unknown>;

// Attach `supplemental.similar_tasks` to a committed task-create receipt.
// Any other result, and any lookup failure, returns the result unchanged
// apart from an explicit unavailable marker on lookup failure.
export async function withSimilarTaskHints(
  input: unknown,
  result: unknown,
  listTasks: ListTasks,
): Promise<unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input)) return result;
  if (!result || typeof result !== "object" || Array.isArray(result)) return result;
  const request = input as Record<string, unknown>;
  const receipt = result as Record<string, unknown>;
  if (request.operation !== "create" || request.record_type !== "task") return result;
  if (receipt.status !== "committed" || receipt.replayed === true) return result;
  const mutation = request.mutation as Record<string, unknown> | undefined;
  const title = typeof mutation?.title === "string" ? mutation.title : "";
  if (!title) return result;
  const scope = typeof request.scope === "string" ? request.scope : "global";
  const projectMatch = /^project:([0-9a-fA-F-]{36})$/.exec(scope);
  if (scope !== "global" && !projectMatch) return result;

  const supplemental = receipt.supplemental && typeof receipt.supplemental === "object" &&
    !Array.isArray(receipt.supplemental)
    ? receipt.supplemental as Record<string, unknown> : {};
  const createdRecord = supplemental.record as Record<string, unknown> | undefined;
  const createdId = typeof createdRecord?.id === "string" ? createdRecord.id
    : typeof request.id === "string" ? request.id : undefined;

  try {
    const existing: ListedTask[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
      const listed = await listTasks({
        level: projectMatch ? "project" : "global",
        ...(projectMatch ? { project_id: projectMatch[1] } : {}),
        record_type: "task",
        lifecycle_status: ["active"],
        limit: 200,
        ...(cursor ? { cursor } : {}),
      }) as Record<string, unknown> | null;
      const records = Array.isArray(listed?.records) ? listed.records as ListedTask[] : [];
      existing.push(...records);
      const next = (listed?.page as Record<string, unknown> | undefined)?.next_cursor;
      if (typeof next !== "string" || !next) break;
      cursor = next;
    }
    const hints = similarTaskHints({
      id: createdId,
      title,
      content: typeof mutation?.content === "string" ? mutation.content : undefined,
    }, existing);
    return { ...receipt, supplemental: { ...supplemental, similar_tasks: hints } };
  } catch {
    return { ...receipt, supplemental: { ...supplemental, similar_tasks: [], similar_tasks_unavailable: true } };
  }
}
