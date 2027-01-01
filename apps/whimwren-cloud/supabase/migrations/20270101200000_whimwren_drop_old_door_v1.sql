-- whimwren-release: breaking 删掉发布门函数的旧名转发，只剩 whimwren 名
-- Whimwren rename: drop public.clued_owner_grant_door_consume_v1(text, jsonb), the last function with the earlier name.
--
-- It only forwarded to public.whimwren_owner_grant_door_consume_v1(text, jsonb). The sealed node package
-- fleet-node-g20270101192618 and everything built after it call the new name, so nothing asks for the old one.
-- rollback/20270101200000_whimwren_drop_old_door_v1.rollback.sql puts the forwarder and its grant back.
set local lock_timeout = '5s';

do $do$
declare
  door constant text := 'public.' || 'clued_owner_grant_door_consume_v1(text,jsonb)';
begin
  -- Before the database rename the earlier name is the function itself, not a forwarder.
  if to_regnamespace('whim' || 'wren_private') is null then return; end if;
  if to_regprocedure(door) is null then return; end if;
  -- Never drop a body of its own: only the plain forwarder goes.
  if (select strpos(prosrc, 'public.whimwren_owner_grant_door_consume_v1(') = 0
        from pg_catalog.pg_proc where oid = to_regprocedure(door)) then
    raise exception 'whimwren_drop_old_door_not_a_forwarder';
  end if;
  execute 'drop function ' || door;
end $do$;
