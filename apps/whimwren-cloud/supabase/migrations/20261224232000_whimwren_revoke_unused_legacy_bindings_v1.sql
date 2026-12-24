-- 489152fa B8-J: revoke the unused Bindings whose token still has the old prefix.
--
-- The Owner asked on 2026-12-24 to replace every token with the old prefix now
-- instead of waiting for expiry. These 14 Bindings have no user left: eight
-- OAuth clients that were reconnected or given up, and six tokens of resident
-- CI node services that are no longer installed. The Bindings still in use are
-- not listed here; each is replaced first and revoked afterwards.
--
-- Same writes as `whimwren_authorization_manage_v12` op=revoke: receipt,
-- Binding, authorization sources, authorization, authorization audit row.
-- A listed Binding is left alone, with a notice, when it was used after the
-- review (a receipt other than the automatic expiry alert, a session, a
-- heartbeat) or when it holds a live work claim. A database without these rows
-- (every test database) is left unchanged, and a second run changes nothing.
do $revoke_unused_legacy_bindings$
declare
  v_reviewed_at constant timestamptz := '2026-12-24 08:15:00+00';
  v_ids constant uuid[] := array[
    '1c4ba329-6b4c-4bb5-9676-b1eaa07970da',
    '0496ca93-4598-4e65-b5c9-13bc7be4d60e',
    '93b56246-5812-4956-bbb8-d6998dca830c',
    'ffa04e84-af9b-40e9-bf65-48abe86a8a89',
    '90e8cb9d-29f2-4544-96ed-7bce93d42a65',
    '918c11f6-fc21-49b4-a26e-9399f0bb0431',
    '7a6a43d0-1dfb-4414-bf0e-a520e1937e0d',
    'd89369de-765c-4ef0-83d6-0af0331b7996',
    '85cc6563-127c-43de-b5c0-72874329f4a9',
    '0f24a76b-23a6-4f52-9b41-9db321c39121',
    'df871cad-f030-45b7-b9e5-bb258f6c63a8',
    '16bb88b5-6bd0-432b-993e-6be4f0b266eb',
    '8d3599af-4d01-49a4-a4b9-8121e2c9fbe4',
    '55174d01-277e-4a05-b490-6a2b0dbb5d7c'
  ]::uuid[];
  v_id uuid;
  v_owner uuid;
  v_receipt uuid;
  a whimwren_private.authorizations_v12;
  v_revoked int := 0;
begin
  perform set_config('lock_timeout', '30s', true);
  -- one owner lock at a time, always in the same order
  for v_owner in
    select distinct b.user_id from public.whimwren_agent_bindings b
    where b.id = any (v_ids) and b.revoked_at is null order by 1
  loop
    perform whimwren_private.authorization_writer_guard_v2(v_owner);
    for v_id in
      select b.id from public.whimwren_agent_bindings b
      where b.id = any (v_ids) and b.user_id = v_owner and b.revoked_at is null
      order by b.id for update
    loop
      if exists (select 1 from public.whimwren_audit_receipts r where r.binding_id = v_id
          and r.created_at > v_reviewed_at and r.operation <> 'ci_admission_failover_alert')
        or exists (select 1 from public.whimwren_continuity_sessions s where s.binding_id = v_id
          and s.last_seen_at > v_reviewed_at)
        or exists (select 1 from whimwren_private.ci_node_liveness_v1 l where l.last_sender_binding_id = v_id
          and l.last_heartbeat_at > v_reviewed_at)
        or exists (select 1 from whimwren_private.work_claims_v1 c
          where v_id in (c.holder_binding_id, c.issued_binding_id)
          and c.released_at is null and c.expires_at > clock_timestamp()) then
        raise notice 'revoke_unused_legacy_bindings: % is in use again, left alone', v_id;
        continue;
      end if;
      select * into a from whimwren_private.authorizations_v12 z
        where z.binding_id = v_id and z.owner_id = v_owner for update;
      if not found or a.revoked_at is not null then
        raise exception 'revoke_unused_legacy_bindings_authorization_mismatch:%', v_id;
      end if;
      insert into public.whimwren_audit_receipts(user_id, binding_id, context_key, operation, object_type, object_id, version, metadata)
        values (v_owner, v_id, 'global', 'authorization_revoke', 'agent_binding', v_id::text, a.version + 1,
          jsonb_build_object('receipt_kind', 'AUTHORIZATION_SOURCE_CHANGE', 'principal', 'migration',
            'input', jsonb_build_object('op', 'revoke', 'binding_id', v_id, 'reason', 'unused_legacy_prefix_token')))
        returning id into v_receipt;
      update public.whimwren_agent_bindings set revoked_at = clock_timestamp() where id = v_id;
      update whimwren_private.authorization_sources_v2
        set revoked_at = clock_timestamp(), version = version + 1, receipt_id = v_receipt
        where binding_id = v_id and revoked_at is null;
      update whimwren_private.authorizations_v12
        set revoked_at = clock_timestamp(), version = version + 1 where binding_id = v_id returning * into a;
      insert into whimwren_private.authorization_audit_v12(owner_id, binding_id, request_id, operation, version, selected)
        values (v_owner, v_id, a.request_id, 'revoke', a.version, whimwren_private.authorization_selection_v12(v_id));
      v_revoked := v_revoked + 1;
    end loop;
  end loop;
  raise notice 'revoke_unused_legacy_bindings: % revoked', v_revoked;
end
$revoke_unused_legacy_bindings$;
