# MPS-03 Native + Third-party Agent entry (non-production)

Scope: `WHIMWREN-UCR-UVC-MPS-03-START-AUTH-v1-20260920` (Events 837/838/839).

This directory contains the two bounded MPS-03 entry implementations and the thin PostgreSQL bridge. It does **not** start MPS-04/MPS-05/Legacy, change the 69 formal scenarios, deploy, release, or grant production authority.

## Authority and Current

- Native and Agent are separate HTTP processes and establish separate sessions.
- The six Native pages include a dedicated `/new` create surface plus listing, detail, suggestions, history, and connection/context views. They show plan content and plain-language results by default; protocol fields are available only in expandable technical details. The ordinary create form accepts plan text, while the existing JSON API and legacy form field remain available to development callers.
- Caller-provided principal/role labels are not authority. An entry credential is mapped to a server-side principal at gateway startup.
- Every Native request requires HTTP Basic authentication (`native` as username); every Agent request requires a Bearer credential. Configure four separate secrets with 32 random characters after their fixed prefixes: `mps03-native-gw-`, `mps03-agent-gw-`, `mps03-native-access-`, and `mps03-agent-access-`. The gateway receives both entry secrets in `MPS03_NATIVE_ENTRY_SECRET` and `MPS03_AGENT_ENTRY_SECRET`. Give the Native process only `MPS03_NATIVE_ENTRY_SECRET` and `MPS03_NATIVE_ACCESS_SECRET`; give the Agent process only `MPS03_AGENT_ENTRY_SECRET` and `MPS03_AGENT_ACCESS_SECRET`. Secrets are not accepted through command-line flags. Run these processes under separate protected service identities or containers so another local process cannot read their environments. Startup enforces disjoint namespaces. Native writes reject cross-origin browser requests. Both listeners and their `--gateway` HTTP origin are restricted to loopback; a third-party Agent Host must connect through a separately authenticated TLS ingress or tunnel terminating on loopback.
- Native checks its caller credential and Origin before reading any POST body. A rejected caller receives a 401 or 403 without the submitted fields being reflected; after restoring access, retry from the previously rendered unknown-result form with its original request key and payload. Gateway refusals after entry authentication still render that exact recovery form. The server never treats a recovery form as authority.
- Resource × Action permission is still resolved by the existing MPS context-pack/authorization state; list/history/proposal reads do not bypass it.
- D-003 provider context is disabled by default. The non-production gateway accepts only the exact mode `MPS03_PROVIDER_CONTEXT_MODE=TRUSTED_CLEAN_GIT_HEAD`; at startup it verifies that its working directory is the root of `tdoljyj/cross-memory-system`, the origin URL matches that repository, the worktree is clean, and HEAD is a full lowercase 40-character commit. It then supplies that verified commit and a server-generated Git provenance reference to the formal ContextPack primitive. Agent requests cannot submit or override either field, and the gateway rejects any returned pack whose provider fields differ from its startup binding.
- Neither entry stores a local Current. They re-read the shared gateway.
- Agent exposes read/propose/continue plus object-scoped read-only history/Receipt retrieval; Native exposes create/read/confirm/history/context only. Agent history first revalidates the same object read permission and ownership boundary, and never exposes a mutation route.
- Agent proposals must carry the exact `observed_state_stamp` from a prior Agent read. The full stamp and its digest are checked against the current ContextPack; a newer or altered Current fails closed instead of silently rebasing the recommendation.
- Gateway startup requires loopback and the dedicated credential namespaces, and rejects equal or empty principal bindings, so an Agent-held gateway credential cannot open a Native session through a misconfigured entry kind. The entry-to-gateway HTTP client uses a direct, proxy-free opener and refuses redirects, so ambient proxies or a redirect cannot receive gateway credentials or session tokens. Every object operation also checks the object's `user_id` against the fixed server-side user binding. The PostgreSQL password is passed to `psql` through its process environment, not its command line. Unexpected database/transport errors return fixed error codes without including the connection string in client responses.
- Read responses check the caller's `read` permission and return an action-bound `state_stamp` for the next bounded operation (`propose` for Agent, `update` for Native); `read_state_stamp` remains available separately. These stamps may have different authorization generations even for the same Current. Agent proposal issuance checks the Agent's `propose` basis, then binds the formal update MutationIntent to the fixed Native principal's `update` ContextPack. Only an authenticated Native confirmation can commit that intent. Different Current versions between these observations fail closed.
- The PostgreSQL bridge retrieves body content by the exact immutable Revision and Adoption named in the issued ContextPack. It does not combine a VOLATILE pack call with a separate Current read in the same outer SQL snapshot.
- Repeated pending Agent suggestions of the same content reuse the formal immutable ChangeSet identity and issue a fresh MutationIntent. Content already materialized as a Revision is proposed through the formal `PREMATERIALIZED` adoption path, so returning to an older body does not violate the per-object unique Revision digest. Native suggestion listing and confirmation require an MPS-03 proposal purpose plus the fixed Native update ContextPack provenance; unrelated formal intents cannot enter this confirmation path.
- A confirmation carrying a different adoption scope or purpose is rejected before the PostgreSQL bridge can commit. Both backends normalize request IDs exactly as the formal primitive does (ordinary leading/trailing spaces removed) before replay lookup and write.

## Durable mutation boundary

`mps02b_pg_gateway.py` is hard-guarded to `clued-auth-test/uscrdifznmlvczcekqpw` and requires `MPS03_ALLOW_NONPROD_WRITE=MPS03_NONPROD_WRITE_APPROVED`. Its database URL is read only from `MPS03_DATABASE_URL`, not process arguments. The target label alone does not authorize a connection: the PostgreSQL URI must use either `db.uscrdifznmlvczcekqpw.supabase.co:5432` with user `postgres`, or a Supabase session pooler on port 5432 with user `postgres.uscrdifznmlvczcekqpw`; database must be `postgres` and URI must specify `sslmode=verify-full`. DSN options that can override the destination are rejected, and libpq target environment overrides are cleared. A local disposable database test bypasses this live-entry constructor and is never a live target claim. Confirmation reuses only the existing formal primitives recorded in `MPS02B_PRIMITIVE_BINDING.json`; MPS-02A/02B SQL is intentionally not copied here.

The installed MPS-02B primitive set requires an existing Object/Current before a MutationIntent can be issued. Native create therefore establishes a server-side bootstrap basis and the formal `operation=create` intent inside one database transaction, while the durable request/outcome/Receipt commit still goes through `mps_commit_mutation`. The adapter takes the same formal request advisory lock before bootstrap, so same-key retries serialize before any basis is created. Same request + same payload replays the formal durable result; the same request + different payload fails `IDEMPOTENCY_CONFLICT`. The internal bootstrap revision uses a reserved sentinel payload so it cannot collide with the final user-content revision digest, and the bootstrap adoption is not exposed as user history. No second request/outcome/Receipt store is introduced.

Create requires a nonempty `title` and an object `body` without a second `title` key, so different accepted request payloads cannot collapse to the same canonical content. If the formal commit does not return `committed`, the bootstrap transaction fails and rolls back rather than leaving an invisible Current.

PostgreSQL write responses return the immutable committed outcome and its revision/adoption IDs. Read the object separately to obtain the latest Current and state stamp; a write replay never substitutes later Current data into an earlier Receipt response.

## Test-only reference backend

The SQLite reference gateway lives only at `tests/mps03/reference_gateway.py`. It is for local cross-process acceptance and is **not** a deployable or authoritative backend. Local reference PASS is never a live `clued-auth-test` PASS and never a G5/G7 aggregate claim.

The MPS-03 self-hosted CI job runs candidate code only for an owner-origin, same-repository PR or an owner-triggered manual run. A skipped untrusted job is not validation or acceptance.

## Local checks

```bash
python scripts/mps03/run_acceptance.py
python scripts/mps03/capture_cross_entry_evidence.py
```

Live PostgreSQL execution additionally requires an authorized non-production DSN with `sslmode=verify-full` and a trusted CA, `psql`, exact target ID, user/principal bindings, entry secrets, and the explicit non-production write guard.
