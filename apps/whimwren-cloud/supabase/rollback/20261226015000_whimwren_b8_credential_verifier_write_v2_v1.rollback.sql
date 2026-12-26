-- Rollback for migration 20261226015000_whimwren_b8_credential_verifier_write_v2_v1.sql (new credentials written as
-- cv2, agent Bindings converted to cv2 on use). Not a migration: it is kept outside supabase/migrations and is run by
-- hand, as one transaction, only if that migration has to be undone.
--
-- What it does:
--   1. Executes every function definition the migration saved in whimwren_private.b8_fn14_backup_v1
--      (kind b8cv3_function), restoring the exact bodies production had before: the three writers write cv1 again
--      and the five lookups no longer convert.
--   2. Drops the conversion queue (with its commit trigger) and the three new functions, which nothing calls any more.
-- Values already written or converted as cv2 stay as they are: step 1 (20261226003000) accepts both forms, so every
-- such credential keeps working. Step 1's own rollback refuses to run while any cv2 value is stored.
-- The backup rows are kept, so the migration can be applied again afterwards.
begin;
set local lock_timeout = '5s';
set local search_path = public, extensions;

do $rollback$
declare
  r record;
  n integer := 0;
begin
  for r in select row_key, old_value->>'definition' def
             from whimwren_private.b8_fn14_backup_v1 where kind = 'b8cv3_function' order by row_key loop
    execute r.def;
    n := n + 1;
  end loop;
  if n <> 8 then
    raise exception 'whimwren_b8cv3_rollback_backup: % saved function definitions (expected 8, kind b8cv3_function)', n;
  end if;

  drop table if exists whimwren_private.credential_upgrades_v2;
  drop function if exists whimwren_private.credential_upgrade_apply_v2();
  drop function if exists whimwren_private.credential_upgrade_binding_v2(text);
  drop function if exists whimwren_private.credential_verifier_write_v2(text);
  raise notice 'whimwren_b8cv3_rollback: % function definitions restored', n;
end
$rollback$;

commit;
