-- Rollback for migration 20270101200000_whimwren_drop_old_door_v1.sql. Not a migration: it is kept outside supabase/migrations and is run by hand,
-- as one transaction, only if that migration has to be undone. It puts the forwarder back as production had it.
begin;
set local lock_timeout = '5s';

create or replace function public.clued_owner_grant_door_consume_v1(p_token_hash text, p_input jsonb) returns jsonb
language sql as $function$select public.whimwren_owner_grant_door_consume_v1($1,$2)$function$;
revoke all on function public.clued_owner_grant_door_consume_v1(text, jsonb) from public, anon, authenticated, service_role;
grant execute on function public.clued_owner_grant_door_consume_v1(text, jsonb) to anon;
commit;
