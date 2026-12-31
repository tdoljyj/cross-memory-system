// Task 06f340c3: session resume sometimes hits the database gateway's 3s
// statement_timeout. Restore is a single RPC, so it is one transaction: a
// statement timeout rolls back every write it made (context stream, earlier
// session, new session row, audit receipt) and it has no effect outside the
// database. Running it once more is therefore safe. Nothing else is retried.

// Only this exact PostgREST answer proves the transaction rolled back. A lost
// response or an AbortError does not.
export function isStatementTimeout(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const { status, details } = error as Error & { status?: unknown; details?: unknown };
  return status === 500 && !!details && typeof details === "object" &&
    (details as { code?: unknown }).code === "57014" &&
    error.message === "canceling statement due to statement timeout";
}

// The log lines are the acceptance count: first timeouts and the ones that
// still failed after the retry. No token, input or message is logged.
function report(operation: string, outcome: "retrying" | "recovered" | "failed") {
  console.warn(JSON.stringify({ event: "statement_timeout_retry", operation, outcome }));
}

export async function retryOnceOnStatementTimeout<T>(operation: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (!isStatementTimeout(error)) throw error;
    report(operation, "retrying");
  }
  try {
    const result = await run();
    report(operation, "recovered");
    return result;
  } catch (error) {
    // Any failure of the second attempt leaves the caller without a result.
    report(operation, "failed");
    throw error;
  }
}
