-- 489152fa B8-J: revoke two projection builder Bindings that were never used.
--
-- Two releases on 2026-12-24 (09:43 and 10:25 UTC) each registered a new
-- builder; the release at 11:51 UTC registered the one the Worker uses now.
-- The first two tokens never expire and have made no call. The Owner agreed to
-- revoke them on 2026-12-25. After this, only a Worker rolled back to one of
-- those two releases could not refresh projections.
--
-- Each one is left alone, with a notice, when it has ever been used or holds a
-- live work claim, or when the current builder is not live or has not
-- refreshed every projection it covers. These Bindings were issued outside
-- OAuth, so they have no authorizations_v12 row to update. A database without
-- them (every test database) is left unchanged, and a second run changes
-- nothing.
do $revoke_unused_projection_builders$
declare
  v_unused constant uuid[] := array['89d908fb-7bb5-4487-bdc5-ed68208b7f32', '9ff72757-190c-47ab-a6da-b491efa9fa27']::uuid[];
  v_current constant uuid := 'a7ab7e9a-309e-433a-87d6-be98bdf6be32';
  v_id uuid;
  v_owner uuid;
begin
  if to_regclass('public.whimwren_agent_bindings') is null then return; end if;
  perform set_config('lock_timeout', '30s', true);
  foreach v_id in array v_unused loop
    select b.user_id into v_owner from public.whimwren_agent_bindings b where b.id = v_id and b.revoked_at is null;
    continue when not found;
    perform whimwren_private.authorization_writer_guard_v2(v_owner);
    perform 1 from public.whimwren_agent_bindings b where b.id = v_id and b.revoked_at is null for update;
    continue when not found;
    if exists (select 1 from public.whimwren_audit_receipts r where r.binding_id = v_id)
      or exists (select 1 from whimwren_private.projection_refresh_attempts t where t.builder_binding_id = v_id)
      or exists (select 1 from whimwren_private.work_claims_v1 c
        where v_id in (c.holder_binding_id, c.issued_binding_id)
        and c.released_at is null and c.expires_at > clock_timestamp()) then
      raise notice 'revoke_unused_projection_builders: % has been used, left alone', v_id;
      continue;
    end if;
    if exists (select 1 from whimwren_private.projection_builder_grants g where g.binding_id = v_id and g.active
        and not exists (select 1 from public.whimwren_agent_bindings b
          join whimwren_private.projection_builder_grants n on n.binding_id = b.id
          join whimwren_private.projection_refresh_attempts t on t.builder_binding_id = b.id
          where b.id = v_current and b.user_id = v_owner and b.revoked_at is null and n.active
            and n.target_scope = g.target_scope and n.projection_key = g.projection_key
            and t.target_scope = g.target_scope and t.projection_key = g.projection_key and t.outcome = 'SUCCEEDED')) then
      raise notice 'revoke_unused_projection_builders: current builder % is not ready, % left alone', v_current, v_id;
      continue;
    end if;
    if exists (select 1 from whimwren_private.authorizations_v12 z where z.binding_id = v_id) then
      raise exception 'revoke_unused_projection_builders_authorization_mismatch:%', v_id;
    end if;
    insert into public.whimwren_audit_receipts(user_id, binding_id, context_key, operation, object_type, object_id, metadata)
      values (v_owner, v_id, 'global', 'authorization_revoke', 'agent_binding', v_id::text,
        jsonb_build_object('receipt_kind', 'AUTHORIZATION_SOURCE_CHANGE', 'principal', 'migration',
          'input', jsonb_build_object('op', 'revoke', 'binding_id', v_id, 'reason', 'never_used_builder_token',
            'replaced_by', v_current)));
    update public.whimwren_agent_bindings set revoked_at = clock_timestamp() where id = v_id;
    update whimwren_private.projection_builder_grants set active = false where binding_id = v_id and active;
    raise notice 'revoke_unused_projection_builders: % revoked', v_id;
  end loop;
end
$revoke_unused_projection_builders$;
