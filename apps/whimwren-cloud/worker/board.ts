// whimwren_board_read (Task 503ec706, design v0.5 step 2): the task board for any agent that speaks MCP, with no host
// hook or plugin. The database function works out states and order, and checks permissions and arguments.

export const boardRpcByTool = { whimwren_board_read: "whimwren_board_read_v1" } as const;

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
}] as const;

export const boardToolPolicies = {
  whimwren_board_read: {
    scopes: ["context:read"], readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true,
  },
} as const;
