-- 489152fa B8-J: revoke the projection builder's old Binding, replaced on 2026-12-24.
--
-- Its token still has the old prefix and never expires. The Worker has carried
-- the replacement's token since 2026-12-24 11:51 UTC (issuer-provision.mjs);
-- the old Binding's last call was 2026-12-24 09:36 UTC. After this, a Worker
-- version from before that change can no longer refresh projections, so a
-- rollback that far back needs a new builder token.
--
-- The old Binding is left alone, with a notice, when it was used after the
-- review or holds a live work claim, or when the replacement is not live or
-- has not refreshed successfully since the old one stopped. This Binding was
-- issued outside OAuth, so it has no authorizations_v12 row to update. A
-- database without it (every test database) is left unchanged, and a second
-- run changes nothing.
do $revoke_replaced_projection_builder$
declare
  v_reviewed_at constant timestamptz := '2026-12-25 12:25:00+00';
  v_old constant uuid := '05effaa9-966d-43ad-904b-1f3426394410';
  v_new constant uuid := 'a7ab7e9a-309e-433a-87d6-be98bdf6be32';
  v_owner uuid;
begin
  if to_regclass('public.whimwren_agent_bindings') is null then return; end if;
  select b.user_id into v_owner from public.whimwren_agent_bindings b where b.id = v_old and b.revoked_at is null;
  if not found then return; end if;
  perform set_config('lock_timeout', '30s', true);
  perform whimwren_private.authorization_writer_guard_v2(v_owner);
  perform 1 from public.whimwren_agent_bindings b where b.id = v_old and b.revoked_at is null for update;
  if not found then return; end if;
  if exists (select 1 from public.whimwren_audit_receipts r where r.binding_id = v_old
      and r.created_at > v_reviewed_at)
    or exists (select 1 from whimwren_private.projection_refresh_attempts t
      where t.builder_binding_id = v_old and t.started_at > v_reviewed_at)
    or exists (select 1 from whimwren_private.work_claims_v1 c
      where v_old in (c.holder_binding_id, c.issued_binding_id)
      and c.released_at is null and c.expires_at > clock_timestamp()) then
    raise notice 'revoke_replaced_projection_builder: % is in use again, left alone', v_old;
    return;
  end if;
  if exists (select 1 from whimwren_private.projection_builder_grants g where g.binding_id = v_old and g.active
      and not exists (select 1 from public.whimwren_agent_bindings b
        join whimwren_private.projection_builder_grants n on n.binding_id = b.id
        join whimwren_private.projection_refresh_attempts t on t.builder_binding_id = b.id
        where b.id = v_new and b.user_id = v_owner and b.revoked_at is null and n.active
          and n.target_scope = g.target_scope and n.projection_key = g.projection_key
          and t.target_scope = g.target_scope and t.projection_key = g.projection_key and t.outcome = 'SUCCEEDED')) then
    raise notice 'revoke_replaced_projection_builder: replacement % is not ready, left alone', v_new;
    return;
  end if;
  if exists (select 1 from whimwren_private.authorizations_v12 z where z.binding_id = v_old) then
    raise exception 'revoke_replaced_projection_builder_authorization_mismatch:%', v_old;
  end if;
  insert into public.whimwren_audit_receipts(user_id, binding_id, context_key, operation, object_type, object_id, metadata)
    values (v_owner, v_old, 'global', 'authorization_revoke', 'agent_binding', v_old::text,
      jsonb_build_object('receipt_kind', 'AUTHORIZATION_SOURCE_CHANGE', 'principal', 'migration',
        'input', jsonb_build_object('op', 'revoke', 'binding_id', v_old, 'reason', 'replaced_legacy_prefix_token',
          'replaced_by', v_new)));
  update public.whimwren_agent_bindings set revoked_at = clock_timestamp() where id = v_old;
  update whimwren_private.projection_builder_grants set active = false where binding_id = v_old and active;
  raise notice 'revoke_replaced_projection_builder: % revoked', v_old;
end
$revoke_replaced_projection_builder$;
