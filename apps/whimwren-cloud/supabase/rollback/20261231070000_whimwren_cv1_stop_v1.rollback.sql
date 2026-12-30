-- Rollback for migration 20261231070000_whimwren_cv1_stop_v1.sql (a cv1 credential verifier is no longer accepted).
-- Not a migration: it is kept outside supabase/migrations and is run by hand, as one transaction, only if that
-- migration has to be undone, and before any later migration changes the same functions.
--
-- What it does: makes the two conversion queues again, executes every function definition the migration saved
-- (whimwren_private.b8_fn14_backup_v1, kind cv1stop_function) and closes the restored functions to every API role.
-- Rows need nothing, because the migration changed none. public.whimwren_issuer_present_v1 was temporary and does not
-- come back; the Worker that called it is gone too. The backup rows are kept.
begin;
set local lock_timeout = '5s';
set local search_path = public, extensions;

do $rollback$
declare
  r record;
  n integer := 0;
begin
  create table whimwren_private.credential_upgrades_v2(
    binding_id uuid primary key,
    old_verifier text not null check (old_verifier ~ '^cv1:[0-9a-f]{64}$'),
    new_verifier text not null check (new_verifier ~ '^cv2:[0-9a-f]{64}$'),
    queued_at timestamptz not null default pg_catalog.clock_timestamp());
  create table whimwren_private.issuer_credential_upgrades_v2(
    issuer_id uuid not null,
    generation bigint not null,
    old_verifier text not null check (old_verifier ~ '^cv1:[0-9a-f]{64}$'),
    new_verifier text not null check (new_verifier ~ '^cv2:[0-9a-f]{64}$'),
    queued_at timestamptz not null default pg_catalog.clock_timestamp(),
    primary key (issuer_id, generation));
  alter table whimwren_private.credential_upgrades_v2 enable row level security;
  alter table whimwren_private.issuer_credential_upgrades_v2 enable row level security;
  revoke all on whimwren_private.credential_upgrades_v2, whimwren_private.issuer_credential_upgrades_v2
    from public, anon, authenticated, service_role;

  for r in select row_key, old_value->>'definition' def
             from whimwren_private.b8_fn14_backup_v1 where kind = 'cv1stop_function' order by row_key loop
    execute r.def;
    n := n + 1;
  end loop;
  if n <> 15 then
    raise exception 'whimwren_cv1_stop_rollback_backup: % saved function definitions (expected 15, kind cv1stop_function)', n;
  end if;
  revoke all on function whimwren_private.credential_verifier_v1(text), whimwren_private.credential_upgrade_apply_v2(),
    whimwren_private.credential_upgrade_binding_v2(text), whimwren_private.issuer_credential_upgrade_apply_v2(),
    whimwren_private.issuer_credential_upgrade_v2(uuid, bigint, text, text) from public, anon, authenticated, service_role;

  create constraint trigger credential_upgrade_at_commit_v2 after insert on whimwren_private.credential_upgrades_v2
    deferrable initially deferred for each row execute function whimwren_private.credential_upgrade_apply_v2();
  create constraint trigger issuer_credential_upgrade_at_commit_v2 after insert on whimwren_private.issuer_credential_upgrades_v2
    deferrable initially deferred for each row execute function whimwren_private.issuer_credential_upgrade_apply_v2();
  raise notice 'whimwren_cv1_stop_rollback: % function definitions restored', n;
end
$rollback$;

commit;
