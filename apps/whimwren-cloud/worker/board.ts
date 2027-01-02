// whimwren_board_read (Task 503ec706, design v0.5 step 2): the task board for any agent that speaks MCP, with no host
// hook or plugin. The database function works out states and order, and checks permissions and arguments.
// whimwren_work_next (step 3) takes the next task from the same states and holds it for the calling session.

export const boardRpcByTool = {
  whimwren_board_read: "whimwren_board_read_v1",
  whimwren_work_next: "whimwren_work_next_v1",
  whimwren_board_write: "whimwren_board_write_v1",
} as const;

export const boardTools = [{
  name: "whimwren_board_read",
  title: "Read the task board",
  description: "Read one project's task board: every task with its state (todo, in_progress, merging, waiting_owner, waiting_dependency, completed, or paused) in the order it should be done, plus the count per state. Without a filter it returns every task that is not completed. filter mine needs session_ref, the holder_session_ref your claims were made with. At most 50 tasks per call; use offset for the next page. A moved answer names the project this one was merged into. Read-only: it claims nothing, so call whimwren_work_claim before you start on a task.",
  inputSchema: {
    type: "object",
    properties: {
      project_id: {type: "string", format: "uuid", description: "Canonical project ID."},
      filter: {type: "string", enum: ["mine", "todo", "in_progress", "merging", "waiting_owner", "waiting_dependency", "paused", "completed"], description: "Only these tasks. mine: tasks claimed by session_ref."},
      session_ref: {type: "string", minLength: 1, maxLength: 200, description: "Host session ID, required with filter mine."},
      limit: {type: "integer", minimum: 1, maximum: 50, default: 20, description: "Tasks per page."},
      offset: {type: "integer", minimum: 0, maximum: 999999999, default: 0, description: "Tasks to skip."},
    },
    required: ["project_id"],
    additionalProperties: false,
  },
}, {
  name: "whimwren_work_next",
  title: "Take the next task",
  description: "Take the next task of one project and hold it for this session, so that no other agent is given it. Send project_id, session_ref (your host session ID) and a new idempotency_key for each new request; repeating a key with the same arguments returns the same answer. outcome assigned: task (kind new, resume, fix_pr = take over its open pull request, or close_out = its pull request is merged, verify and close it), why, occupancy, rules (short index of the project's standing rules) and next_step. You must confirm within 300 seconds or the task goes back to todo: call again with a new idempotency_key and ack_occupancy_id = occupancy.id, or claim the task with whimwren_work_claim in the same session. A confirmed occupancy lasts 2 hours and is renewed whenever you call this tool or whimwren_board_read with the same session_ref. outcome unconfirmed: you already hold a task you have not confirmed; it is returned again. outcome none: nothing_todo or session_limit (3 tasks in progress per session). outcome lapsed: the occupancy of that idempotency_key has ended; ask again with a new key. To give a task back, send release_occupancy_id (no other options). task_id takes a named task; add owner_named only when the Owner named that task for this session and another session holds it without a claim. A refusal has status rejected and error_code, for example work_next_not_open: the project has not switched to the new board, so take work from the board as before.",
  inputSchema: {
    type: "object",
    properties: {
      project_id: {type: "string", format: "uuid", description: "Canonical project ID."},
      session_ref: {type: "string", minLength: 1, maxLength: 200, description: "Host session ID; use the same one with whimwren_work_claim."},
      idempotency_key: {type: "string", minLength: 8, maxLength: 160, description: "New for each new request."},
      holder_label: {type: "string", minLength: 1, maxLength: 200, description: "Name shown on the board for who holds the task."},
      holder_client: {type: "string", minLength: 1, maxLength: 80, description: "Host application."},
      holder_session_title: {type: "string", minLength: 1, maxLength: 200, description: "Title of this session."},
      task_id: {type: "string", format: "uuid", description: "Take this task instead of the next one."},
      owner_named: {type: "boolean", description: "The Owner named task_id for this session. Needs task_id."},
      ack_occupancy_id: {type: "string", format: "uuid", description: "Confirm the occupancy you were given."},
      release_occupancy_id: {type: "string", format: "uuid", description: "Give this occupancy back. Cannot be combined with task_id, owner_named or ack_occupancy_id."},
    },
    required: ["project_id", "session_ref", "idempotency_key"],
    additionalProperties: false,
  },
}, {
  name: "whimwren_board_write",
  title: "Write the project board",
  description: "Change one column of a project's board: send body to replace the whole text of an unlocked text column, or task_id with owner_words to add one row for that task at the end of a task column, only when the Owner asked for it. The place of a row is its priority. expected_version is the column's current version; on version_conflict the answer holds the current text. Columns themselves are added, moved and removed only by the Owner on the web, as are locked columns. Refusals have status rejected and error_code, for example priority_not_live: the shared priority order is not switched on yet.",
  inputSchema: {
    type: "object",
    properties: {
      project_id: {type: "string", format: "uuid", description: "Canonical project ID."},
      section_key: {type: "string", minLength: 1, maxLength: 64, description: "Column key."},
      expected_version: {type: "integer", minimum: 0, maximum: 999999999, description: "Current version of the column."},
      body: {type: "string", maxLength: 60000, description: "New text of a text column."},
      task_id: {type: "string", format: "uuid", description: "Task to add as a row of a task column. Needs owner_words."},
      owner_words: {type: "string", minLength: 1, maxLength: 500, description: "What the Owner said when asking for this task to be placed."},
    },
    required: ["project_id", "section_key", "expected_version"],
    additionalProperties: false,
  },
}] as const;

export const boardToolPolicies = {
  whimwren_board_read: {
    scopes: ["context:read"], readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true,
  },
  whimwren_work_next: {
    scopes: ["context:write"], readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true,
  },
  whimwren_board_write: {
    scopes: ["context:write"], readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true,
  },
} as const;

// The names of the arguments that break the whimwren_work_next schema: such a call never reaches the database.
export function invalidWorkNextArguments(args: unknown): string[] {
  if (!args || typeof args !== "object" || Array.isArray(args)) return ["arguments"];
  const input = args as Record<string, unknown>;
  const schema = boardTools[1].inputSchema;
  const properties = schema.properties as Record<string, {type: string; format?: string; minLength?: number; maxLength?: number}>;
  const bad = schema.required.filter(key => input[key] === undefined) as string[];
  for (const [key, value] of Object.entries(input)) {
    const rule = Object.hasOwn(properties, key) ? properties[key] : null;
    const fits = rule && typeof value === rule.type && (typeof value !== "string" ||
      (value.length >= (rule.minLength ?? 0) && value.length <= (rule.maxLength ?? Infinity) &&
        (rule.format !== "uuid" || /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value))));
    if (!fits) bad.push(key);
  }
  return bad;
}
