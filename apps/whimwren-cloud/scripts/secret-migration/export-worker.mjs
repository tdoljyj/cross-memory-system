// Temporary export module (Task 489152fa B5a-2, plan 2). Uploaded as a NEW VERSION of the old Worker, never deployed
// (traffic stays on the running version); reachable only through that version's preview URL. It does one thing: seal every
// movable string binding to the job's one-time public key and return the boxes. It never returns or logs a plain value.
// Revocation does not depend on the job surviving: the module refuses after NOT_AFTER (baked in at build time).
// The movable list lives in exactly one place: secret-names.mjs (migrate.mjs copies it next to this module).
import { seal } from './seal.mjs';
import { isMovableName } from './secret-names.mjs';

const RECIPIENT_PUBLIC_KEY = '__RECIPIENT_PUBLIC_KEY__';
const NOT_AFTER_MS = Number('__NOT_AFTER_MS__');
const NONCE = '__NONCE__';

export default {
  async fetch(request, env) {
    if (request.method !== 'POST' || request.headers.get('x-export-nonce') !== NONCE) return new Response('not found', { status: 404 });
    if (!(Date.now() < NOT_AFTER_MS)) return new Response('expired', { status: 410 });
    const boxes = {};
    for (const [name, value] of Object.entries(env)) {
      if (typeof value !== 'string' || !isMovableName(name)) continue;
      boxes[name] = await seal(RECIPIENT_PUBLIC_KEY, value);
    }
    return Response.json({ boxes }, { headers: { 'cache-control': 'no-store' } });
  },
  // The old Worker consumes a queue (clued-storage-jobs) and carries a cron trigger, and a version without these
  // two handlers may be refused at upload time (unconfirmed: no source or official-doc evidence, one community post).
  // This version is never deployed, so the platform never delivers queue messages or cron invocations to it. The
  // handlers exist only to answer a possible "a consumer or a cron must have a handler" check. Note that
  // clued-storage-jobs is configured with max_retries 0, so retryAll here would not preserve messages; that is
  // acceptable only because nothing is ever delivered. Do not read these handlers as message-safe.
  queue(batch) {
    batch.retryAll();
  },
  scheduled() {},
};