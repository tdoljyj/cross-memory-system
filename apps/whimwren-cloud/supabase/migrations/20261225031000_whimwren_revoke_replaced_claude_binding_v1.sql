-- 489152fa B8-J: revoke the Owner's old Claude Binding, replaced on 2026-12-24.
--
-- Its token still has the old prefix. The Owner reconnected Claude on
-- 2026-12-24 13:48 UTC and the replacement carries every live work claim. The
-- lease script on the Owner's machine signed for the old Binding until it was
-- switched to the replacement on 2026-12-25 03:38 UTC; nothing has used the
-- old one since.
--
-- Same writes as `whimwren_authorization_manage_v12` op=revoke, as in
-- 20261224232000. The old Binding is left alone, with a notice, when it was
-- used after the review or holds a live work claim, or when the replacement is
-- not live or has no signing key registered (revoking then would cut the
-- script off). A database without this Binding (every test database) is left
-- unchanged, and a second run changes nothing. Nothing is declared with a
-- table's row type, so the order relative to the rename does not matter there.
do $revoke_replaced_claude_binding$
declare
  v_reviewed_at constant timestamptz := '2026-12-25 11:15:00+00';
  v_old constant uuid := 'f0f1f2c7-9d2b-4be9-b72d-f9c7ba920264';
  v_new constant uuid := '9edbae51-d0d8-4447-813f-f3f18ac984a5';
  v_owner uuid;
  v_receipt uuid;
  a record;
begin
  if to_regclass('public.whimwren_agent_bindings') is null then return; end if;
  select b.user_id into v_owner from public.whimwren_agent_bindings b where b.id = v_old and b.revoked_at is null;
  if not found then return; end if;
  perform set_config('lock_timeout', '30s', true);
  perform whimwren_private.authorization_writer_guard_v2(v_owner);
  perform 1 from public.whimwren_agent_bindings b where b.id = v_old and b.revoked_at is null for update;
  if not found then return; end if;
  if exists (select 1 from public.whimwren_audit_receipts r where r.binding_id = v_old
      and r.created_at > v_reviewed_at and r.operation <> 'ci_admission_failover_alert')
    or exists (select 1 from public.whimwren_continuity_sessions s where s.binding_id = v_old
      and s.last_seen_at > v_reviewed_at)
    or exists (select 1 from whimwren_private.work_claims_v1 c
      where v_old in (c.holder_binding_id, c.issued_binding_id)
      and c.released_at is null and c.expires_at > clock_timestamp()) then
    raise notice 'revoke_replaced_claude_binding: % is in use again, left alone', v_old;
    return;
  end if;
  if not exists (select 1 from public.whimwren_agent_bindings b
      join whimwren_private.authorizations_v12 z on z.binding_id = b.id
      join whimwren_private.script_identity_v1 k on k.anchor_binding_id = b.id
      where b.id = v_new and b.user_id = v_owner and b.revoked_at is null
        and z.revoked_at is null and z.expires_at > clock_timestamp()) then
    raise notice 'revoke_replaced_claude_binding: replacement % is not ready, left alone', v_new;
    return;
  end if;
  select * into a from whimwren_private.authorizations_v12 z
    where z.binding_id = v_old and z.owner_id = v_owner for update;
  if not found or a.revoked_at is not null then
    raise exception 'revoke_replaced_claude_binding_authorization_mismatch:%', v_old;
  end if;
  insert into public.whimwren_audit_receipts(user_id, binding_id, context_key, operation, object_type, object_id, version, metadata)
    values (v_owner, v_old, 'global', 'authorization_revoke', 'agent_binding', v_old::text, a.version + 1,
      jsonb_build_object('receipt_kind', 'AUTHORIZATION_SOURCE_CHANGE', 'principal', 'migration',
        'input', jsonb_build_object('op', 'revoke', 'binding_id', v_old, 'reason', 'replaced_legacy_prefix_token',
          'replaced_by', v_new)))
    returning id into v_receipt;
  update public.whimwren_agent_bindings set revoked_at = clock_timestamp() where id = v_old;
  update whimwren_private.authorization_sources_v2
    set revoked_at = clock_timestamp(), version = version + 1, receipt_id = v_receipt
    where binding_id = v_old and revoked_at is null;
  update whimwren_private.authorizations_v12
    set revoked_at = clock_timestamp(), version = version + 1 where binding_id = v_old returning * into a;
  insert into whimwren_private.authorization_audit_v12(owner_id, binding_id, request_id, operation, version, selected)
    values (v_owner, v_old, a.request_id, 'revoke', a.version, whimwren_private.authorization_selection_v12(v_old));
  raise notice 'revoke_replaced_claude_binding: % revoked', v_old;
end
$revoke_replaced_claude_binding$;
