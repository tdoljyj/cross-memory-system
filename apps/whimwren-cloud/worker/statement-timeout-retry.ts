// Task 06f340c3: session resume sometimes hits the database gateway's 3s
// statement_timeout. Restore is a single RPC, so it is one transaction: a
// statement timeout rolls back every write it made (context stream, earlier
// session, new session row, audit receipt) and it has no effect outside the
// database. Running it again is therefore safe, and it is sent again at most
// twice. Nothing else is retried.

// Only this exact PostgREST answer proves the transaction rolled back. A lost
// response or an AbortError does not.
export function isStatementTimeout(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const { status, details } = error as Error & { status?: unknown; details?: unknown };
  return status === 500 && !!details && typeof details === "object" &&
    (details as { code?: unknown }).code === "57014" &&
    error.message === "canceling statement due to statement timeout";
}

// The log lines are the acceptance count. There is one "retrying" line per send
// that is repeated, and each request that had a first timeout ends with exactly
// one "recovered" or "failed" line. No token, input or message is logged.
function report(operation: string, outcome: "retrying" | "recovered" | "failed") {
  console.warn(JSON.stringify({ event: "statement_timeout_retry", operation, outcome }));
}

const MAX_RETRIES = 2;

export async function retryOnStatementTimeout<T>(operation: string, run: () => Promise<T>): Promise<T> {
  for (let retries = 0; ; retries++) {
    try {
      const result = await run();
      if (retries > 0) report(operation, "recovered");
      return result;
    } catch (error) {
      if (retries < MAX_RETRIES && isStatementTimeout(error)) {
        report(operation, "retrying");
        continue;
      }
      // Any failure of a repeated send leaves the caller without a result.
      if (retries > 0) report(operation, "failed");
      throw error;
    }
  }
}

// The name continuity.ts imports.
export const retryOnceOnStatementTimeout = retryOnStatementTimeout;
