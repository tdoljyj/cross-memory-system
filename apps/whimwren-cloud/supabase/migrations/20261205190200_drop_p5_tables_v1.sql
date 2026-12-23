-- The P5 tenant-isolation design (20260827031728, 20260827050750) was never
-- applied to production: production-history.json marks those two files
-- repository_only, and to_regclass('public.clued_p5_gateway_attempts') and
-- to_regclass('public.clued_p5_idempotency') are both null there. Replay still
-- executes those files, so drop the two tables and the attempt-* functions that
-- depend only on them; this makes replay match production for these objects.
-- The other p5 tables (clued_p5_events/receipts/audit_events) stay: their
-- retention entries remain ledger, and clued_p5_events/receipts reference
-- clued_p5_idempotency only through foreign keys that the cascade below removes.
-- clued-release: breaking these P5 objects were never applied to production (production-history.json: never_applied), so the drop changes nothing there and only aligns replay
drop function if exists public.clued_p5_attempt_begin(text, jsonb);
drop function if exists public.clued_p5_attempt_resolve(text, jsonb, uuid);
drop function if exists public.clued_p5_mutate(text, jsonb, uuid);
drop function if exists public.clued_p5_record_commit_failure(text, jsonb, uuid, text);
drop function if exists clued_private.p5_mutate_gateway_core(text, jsonb);

-- Dropping the table drops its trigger; the trigger function is then free to drop.
drop table if exists public.clued_p5_gateway_attempts cascade;
drop function if exists clued_private.p5_attempt_issuance_parent_immutable();

-- Cascade removes the foreign keys from clued_p5_events/clued_p5_receipts.
drop table if exists public.clued_p5_idempotency cascade;
