-- Whimwren rename B8, credential verifier v2, step 2 of 2 ("write cv2, convert on use").
--
-- Step 1 (20261226003000) made every check and comparison accept a stored 'cv1:' or 'cv2:' verifier. This file:
-- * Writes new credentials as cv2. The three writers that still turned a proof into cv1 now call the new
--   whimwren_private.credential_verifier_write_v2(proof): the normalize trigger function
--   (credential_columns_normalize_v1, which covers every raw value inserted into the six normalized columns),
--   credential_request_verifiers_v1 (Resource Center rotation requests) and ci_renew_binding_v1 (CI self-renewal).
--   credential_verifier_write_v2 keeps the internal-proof map of this transaction, as credential_verifier_v1 does: an
--   internal proof (credential_internal_proof_v1) is written back as the stored value it stands for, cv1 or cv2, so a
--   value copied through an internal proof is still the same value.
-- * Converts an agent Binding from cv1 to cv2 the first time its holder presents the proof to one of the five central
--   lookups (resolve_binding, resolve_binding_action_v12, public.whimwren_resolve_binding, integration_auth_binding_v1,
--   storage_binding_v1). The lookup calls credential_upgrade_binding_v2(proof), which only queues the conversion in
--   whimwren_private.credential_upgrades_v2; a deferred constraint trigger applies it when the transaction commits,
--   after the request has finished with the row, so nothing the request read or mapped earlier changes under it. The
--   conversion is skipped for an internal proof, in a read-only transaction and for a revoked Binding; if applying it
--   fails for any reason, the commit goes ahead and the row stays cv1 (it is tried again on the next use).
--   The system Projection Builder Binding is converted the same way the first time the projection refresh presents it
--   (its proof is held by the refresh, so it is not re-keyed here).
-- * Not changed: Resource Center connections (none is live; new ones are cv2 through the trigger and they expire within
--   30 days), copies kept as history (resource_center_mutations_v1.authority_token_hash, rotations' old_* and request,
--   ci_connection_renewals_v1.replacement_verifier), issuer credentials (a new generation is a separate, approved step),
--   the CI heartbeat hash, credential_verifier_v1 itself and every check constraint (they already accept both).
-- A guard at the end stops the file when any function other than credential_verifier_v1 (and its forwarding shell)
-- still calls credential_verifier_v1, or when a lookup lacks the conversion.
--
-- Bodies are patched in place: each anchor must occur exactly the given number of times, or the file stops; a body
-- that already holds the replacement is skipped, so the file can run again. The old definitions are saved in
-- whimwren_private.b8_fn14_backup_v1 (kind b8cv3_function, old_value->>'definition') first. Rollback
-- (supabase/rollback/20261226015000_…): executes the saved definitions and drops the new objects; rows already written
-- or converted as cv2 stay valid under step 1.
--
-- A database without whimwren_private (the legacy-name replay before the rename expand) is left alone.
set local lock_timeout = '5s';
set local search_path = public, extensions;

create or replace function pg_temp.b8cv3_patch(sig text, anchor text, replacement text, times integer) returns void
language plpgsql as $fn$
declare body text := pg_get_functiondef(sig::regprocedure);
begin
  if (length(body) - length(replace(body, replacement, ''))) = length(replacement) * times then return; end if;
  if (length(body) - length(replace(body, anchor, ''))) <> length(anchor) * times then
    raise exception 'whimwren_b8cv3_anchor_mismatch: % / %', sig, left(anchor, 80);
  end if;
  execute replace(body, anchor, replacement);
end $fn$;

do $do$
begin
  if to_regnamespace('whim' || 'wren_private') is null then return; end if;

  insert into whimwren_private.b8_fn14_backup_v1(kind, row_key, old_value)
  select 'b8cv3_function', p.oid::regprocedure::text, jsonb_build_object('definition', pg_get_functiondef(p.oid))
  from unnest(array[
    'whimwren_private.credential_columns_normalize_v1()',
    'whimwren_private.credential_request_verifiers_v1(jsonb)',
    'whimwren_private.ci_renew_binding_v1(public.whimwren_agent_bindings,whimwren_private.authorizations_v12,text,timestamp with time zone)',
    'whimwren_private.resolve_binding(text,text,text)',
    'whimwren_private.resolve_binding_action_v12(text,text,text,text)',
    'public.whimwren_resolve_binding(text,text)',
    'whimwren_private.integration_auth_binding_v1(text,uuid[],boolean)',
    'whimwren_private.storage_binding_v1(text,uuid,text)'
  ]) s(sig) join pg_catalog.pg_proc p on p.oid = s.sig::regprocedure
  on conflict do nothing;

  -- The cv2 form for a value being written; an internal proof of this transaction stays the stored value it maps to.
  create or replace function whimwren_private.credential_verifier_write_v2(p_proof text) returns text
  language plpgsql stable set search_path = '' as $fn$
  declare
    internal text;
    mapped text;
  begin
    if p_proof is null or p_proof !~ '^[0-9a-f]{64}$' then
      return 'cv0:';
    end if;
    internal := nullif(pg_catalog.current_setting('clued.credential_internal_v1', true), '');
    if internal is not null then
      mapped := internal::jsonb ->> p_proof;
      if mapped ~ '^cv[12]:[0-9a-f]{64}$' then
        return mapped;
      end if;
    end if;
    return whimwren_private.credential_verifier_v2(p_proof);
  end $fn$;
  revoke all on function whimwren_private.credential_verifier_write_v2(text) from public, anon, authenticated, service_role;

  -- Conversions waiting for the end of their transaction (normally empty: each row is removed as it is applied).
  create table if not exists whimwren_private.credential_upgrades_v2(
    binding_id uuid primary key,
    old_verifier text not null check (old_verifier ~ '^cv1:[0-9a-f]{64}$'),
    new_verifier text not null check (new_verifier ~ '^cv2:[0-9a-f]{64}$'),
    queued_at timestamptz not null default pg_catalog.clock_timestamp());
  alter table whimwren_private.credential_upgrades_v2 enable row level security;
  revoke all on whimwren_private.credential_upgrades_v2 from public, anon, authenticated, service_role;

  create or replace function whimwren_private.credential_upgrade_apply_v2() returns trigger
  language plpgsql security definer set search_path = '' as $fn$
  begin
    begin
      -- nowait: a row another transaction holds is left for a later use rather than waited for (no deadlock at commit)
      perform 1 from public.whimwren_agent_bindings
       where id = new.binding_id and token_hash = new.old_verifier and revoked_at is null for update nowait;
      if found then
        update public.whimwren_agent_bindings set token_hash = new.new_verifier where id = new.binding_id;
      end if;
    exception when others then
      null; -- the Binding stays cv1, which step 1 accepts; it is converted on a later use
    end;
    delete from whimwren_private.credential_upgrades_v2 where binding_id = new.binding_id;
    return null;
  end $fn$;
  revoke all on function whimwren_private.credential_upgrade_apply_v2() from public, anon, authenticated, service_role;

  if not exists (select 1 from pg_catalog.pg_trigger
                  where tgrelid = 'whimwren_private.credential_upgrades_v2'::regclass and tgname = 'credential_upgrade_at_commit_v2') then
    create constraint trigger credential_upgrade_at_commit_v2 after insert on whimwren_private.credential_upgrades_v2
      deferrable initially deferred for each row execute function whimwren_private.credential_upgrade_apply_v2();
  end if;

  -- Queue the conversion of the live cv1 Binding whose proof the caller presented. Never raises.
  create or replace function whimwren_private.credential_upgrade_binding_v2(p_proof text) returns void
  language plpgsql security definer set search_path = '' as $fn$
  declare
    internal text;
    forms text[];
  begin
    if p_proof is null or p_proof !~ '^[0-9a-f]{64}$'
       or pg_catalog.current_setting('transaction_read_only') = 'on' then
      return;
    end if;
    internal := nullif(pg_catalog.current_setting('clued.credential_internal_v1', true), '');
    if internal is not null and internal::jsonb ? p_proof then
      return;
    end if;
    forms := whimwren_private.credential_verifiers_v2(p_proof); -- array[cv2, cv1] for a presented proof
    begin
      insert into whimwren_private.credential_upgrades_v2(binding_id, old_verifier, new_verifier)
      select b.id, b.token_hash, forms[1] from public.whimwren_agent_bindings b
       where b.token_hash = forms[2] and b.revoked_at is null
      on conflict (binding_id) do nothing;
    exception when others then
      null;
    end;
  end $fn$;
  revoke all on function whimwren_private.credential_upgrade_binding_v2(text) from public, anon, authenticated, service_role;

  -- Writers: cv2 for a new value.
  perform pg_temp.b8cv3_patch($p$whimwren_private.credential_columns_normalize_v1()$p$,
    $p$patch := patch || jsonb_build_object(col, whimwren_private.credential_verifier_v1(val));$p$,
    $p$patch := patch || jsonb_build_object(col, whimwren_private.credential_verifier_write_v2(val));$p$, 1);
  perform pg_temp.b8cv3_patch($p$whimwren_private.credential_request_verifiers_v1(jsonb)$p$,
    $p$jsonb_object_agg(k, whimwren_private.credential_verifier_v1(p_request ->> k))$p$,
    $p$jsonb_object_agg(k, whimwren_private.credential_verifier_write_v2(p_request ->> k))$p$, 1);
  perform pg_temp.b8cv3_patch(
    $p$whimwren_private.ci_renew_binding_v1(public.whimwren_agent_bindings,whimwren_private.authorizations_v12,text,timestamp with time zone)$p$,
    $p$old.agent_name,whimwren_private.credential_verifier_v1(proof),old.scopes$p$,
    $p$old.agent_name,whimwren_private.credential_verifier_write_v2(proof),old.scopes$p$, 1);

  -- Central lookups: queue the conversion before reading the row.
  perform pg_temp.b8cv3_patch($p$whimwren_private.resolve_binding(text,text,text)$p$,
    $p$select * into b from public.whimwren_agent_bindings where token_hash=any(whimwren_private.credential_verifiers_v2(p_token_hash)) for share;$p$,
    $p$perform whimwren_private.credential_upgrade_binding_v2(p_token_hash);
  select * into b from public.whimwren_agent_bindings where token_hash=any(whimwren_private.credential_verifiers_v2(p_token_hash)) for share;$p$, 1);
  perform pg_temp.b8cv3_patch($p$whimwren_private.resolve_binding_action_v12(text,text,text,text)$p$,
    $p$select * into b from public.whimwren_agent_bindings where token_hash=any(whimwren_private.credential_verifiers_v2(p_token_hash)) for share;$p$,
    $p$perform whimwren_private.credential_upgrade_binding_v2(p_token_hash);
  select * into b from public.whimwren_agent_bindings where token_hash=any(whimwren_private.credential_verifiers_v2(p_token_hash)) for share;$p$, 1);
  perform pg_temp.b8cv3_patch($p$whimwren_private.storage_binding_v1(text,uuid,text)$p$,
    $p$select * into b from public.whimwren_agent_bindings where token_hash=any(whimwren_private.credential_verifiers_v2(p_hash)) for share;$p$,
    $p$perform whimwren_private.credential_upgrade_binding_v2(p_hash);
  select * into b from public.whimwren_agent_bindings where token_hash=any(whimwren_private.credential_verifiers_v2(p_hash)) for share;$p$, 1);
  perform pg_temp.b8cv3_patch($p$whimwren_private.integration_auth_binding_v1(text,uuid[],boolean)$p$,
    $p$select id into v_id from public.whimwren_agent_bindings where token_hash = any(whimwren_private.credential_verifiers_v2(p_token_hash));$p$,
    $p$perform whimwren_private.credential_upgrade_binding_v2(p_token_hash);
  select id into v_id from public.whimwren_agent_bindings where token_hash = any(whimwren_private.credential_verifiers_v2(p_token_hash));$p$, 1);
  perform pg_temp.b8cv3_patch($p$public.whimwren_resolve_binding(text,text)$p$,
    $p$return query$p$,
    $p$perform whimwren_private.credential_upgrade_binding_v2(p_token_hash);
  return query$p$, 1);
end $do$;

-- Guard: nothing writes cv1 any more, and every central lookup converts.
do $do$
declare
  hits text;
begin
  if to_regnamespace('whim' || 'wren_private') is null then return; end if;
  select string_agg(n.nspname || '.' || p.proname, ', ' order by 1) into hits
    from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace
   where p.prokind in ('f', 'p') and n.nspname not in ('information_schema') and n.nspname !~ '^pg_'
     and strpos(pg_catalog.pg_get_functiondef(p.oid), 'credential_verifier_v1(') > 0
     and (n.nspname, p.proname) not in (('whimwren_private', 'credential_verifier_v1'), ('clued_private', 'credential_verifier_v1'));
  if hits is not null then raise exception 'whimwren_b8cv3_cv1_writer: %', hits; end if;
  select string_agg(s.sig, ', ') into hits
    from unnest(array['whimwren_private.resolve_binding(text,text,text)', 'whimwren_private.resolve_binding_action_v12(text,text,text,text)',
      'public.whimwren_resolve_binding(text,text)', 'whimwren_private.integration_auth_binding_v1(text,uuid[],boolean)',
      'whimwren_private.storage_binding_v1(text,uuid,text)']) s(sig)
   where strpos(pg_catalog.pg_get_functiondef(s.sig::regprocedure), 'credential_upgrade_binding_v2(') = 0;
  if hits is not null then raise exception 'whimwren_b8cv3_lookup_without_upgrade: %', hits; end if;
end $do$;
