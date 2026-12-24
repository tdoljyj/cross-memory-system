-- 0b47b996 (Decision 37b727d8): a connection creates a Project when the Owner asked for it in the conversation.
-- A connection creates a Project only with recognition.source=v2_explicit_create, the Owner's words in
-- recognition.reason and user_confirmed=true. Any other create is refused, whatever the connection may already
-- write (Owner 2026-12-24: the Agent's own recognition no longer creates Projects); a create committed earlier
-- still replays. A declared create passes when the connection can really write somewhere, and otherwise only
-- through the system:projects door, which the other operations keep.
-- No table, column or index; the core function and the Owner's web entrance are unchanged.
--
-- The upper bound of 20 context_keys is removed: each Project a connection creates adds its key, so a connection
-- holding 20 could no longer create one (the whole creation rolled back, and every retry with it). At least one
-- key and no null key are still required. The lock wait is bounded: every request reads this table.
set local lock_timeout = '5s';
alter table public.whimwren_agent_bindings drop constraint clued_agent_bindings_context_keys_check;
alter table public.whimwren_agent_bindings add constraint clued_agent_bindings_context_keys_check
  check (cardinality(context_keys)>=1 and array_position(context_keys,null) is null);

-- The connection when it is alive and can write personal records, the profile or a Project; otherwise no row,
-- and the caller falls back to resolve_binding (the system:projects door).
create function whimwren_private.project_owner_create_binding_v1(p_token_hash text)
returns public.whimwren_agent_bindings language plpgsql security definer set search_path='' as $$
declare b public.whimwren_agent_bindings; a whimwren_private.authorizations_v12;
begin
  if p_token_hash is null or p_token_hash !~ '^[0-9a-f]{64}$' then return null; end if;
  select * into b from public.whimwren_agent_bindings
    where token_hash=whimwren_private.credential_verifier_v1(p_token_hash) for share;
  if not found or b.revoked_at is not null or (to_jsonb(b)->>'expires_at')::timestamptz<=clock_timestamp()
    or not('context:write'=any(b.scopes)) then return null; end if;
  select * into a from whimwren_private.authorizations_v12 where binding_id=b.id for share;
  if not found or a.revoked_at is not null or a.expires_at<=clock_timestamp() or a.owner_id<>b.user_id then
    return null; end if;
  if not exists(select 1 from whimwren_private.authorization_entries_v12 e
    where e.binding_id=b.id and e.resource_kind='scope'
      and (e.resource_id in ('global','profile') or e.resource_id like 'project:%')
      and 'write'=any(whimwren_private.authorization_effective_no_lock_v2(b.id,e.resource_kind,e.resource_id,e.environment))) then
    return null; end if;
  perform whimwren_private.authorization_account_v12(b.user_id);
  return b;
end $$;

-- The answer to a create the Owner did not ask for: an M1 rejection the Agent can read, with nothing written.
-- Null when the call must go on: a committed request being replayed, or no live connection (the door refuses it).
create function whimwren_private.project_owner_create_refusal_v1(p_token_hash text,p_input jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare b public.whimwren_agent_bindings;
begin
  if p_token_hash is null or p_token_hash !~ '^[0-9a-f]{64}$' then return null; end if;
  select * into b from public.whimwren_agent_bindings
    where token_hash=whimwren_private.credential_verifier_v1(p_token_hash);
  if not found or b.revoked_at is not null or (to_jsonb(b)->>'expires_at')::timestamptz<=clock_timestamp() then
    return null; end if;
  if exists(select 1 from public.whimwren_audit_receipts r
    where r.user_id=b.user_id and r.operation_family='project_mutation_v2' and r.owns_idempotency_key
      and r.idempotency_key=btrim(coalesce(p_input->>'idempotency_key','')) and r.status<>'pending'
      and r.request_sha256=whimwren_private.m1_sha256(jsonb_build_object('operation','project_mutation_v2',
        'payload',p_input-'idempotency_key'-'request_hash'))) then
    return null; end if;
  return jsonb_build_object('status','rejected','error_code','project_create_requires_owner_request',
    'message','A connection creates a Project only when the Owner explicitly asked for it in this conversation. '
      ||'If the Owner did, retry with the same idempotency key with recognition.source=v2_explicit_create, '
      ||'recognition.reason (the Owner''s words) and user_confirmed=true. If not, ask the Owner first; do not '
      ||'declare it on your own.');
end $$;

-- Write access to the Project just created, for the connection that created it and no other resource: the
-- actions it already holds elsewhere, without audit, until the connection expires. A connection whose standing
-- policy already lets it write the new Project is left as it is. Any failure rolls back the creation.
create function whimwren_private.project_owner_create_grant_v1(p_binding_id uuid,p_project_id uuid)
returns void language plpgsql security definer set search_path='' as $$
declare b public.whimwren_agent_bindings; a whimwren_private.authorizations_v12;
  v_context text:='project:'||p_project_id; v_actions text[]; v_selected jsonb; v_receipt uuid;
begin
  select * into b from public.whimwren_agent_bindings where id=p_binding_id;
  perform whimwren_private.authorization_writer_require_v2(b.user_id);
  if 'write'=any(whimwren_private.authorization_effective_no_lock_v2(b.id,'scope',v_context,'canonical')) then return; end if;
  select receipt_id into strict v_receipt from public.whimwren_projects where id=p_project_id and user_id=b.user_id;
  select array_agg(distinct x order by x) into v_actions
    from whimwren_private.authorization_entries_v12 e
    cross join lateral unnest(whimwren_private.authorization_effective_no_lock_v2(b.id,e.resource_kind,e.resource_id,e.environment)) x
    where e.binding_id=b.id and e.resource_kind='scope'
      and (e.resource_id in ('global','profile') or e.resource_id like 'project:%') and e.resource_id<>v_context
      and x<>'audit';
  perform whimwren_private.authorization_initialize_sources_v2(b.id,true);
  v_selected:=jsonb_build_array(jsonb_build_object('resource_kind','scope','resource_id',v_context,
    'environment','canonical','actions',to_jsonb(v_actions)));
  update public.whimwren_agent_bindings set context_keys=case when '*'=any(context_keys) then context_keys
    else array(select distinct x from unnest(context_keys||v_context) x order by x) end where id=b.id;
  perform whimwren_private.authorization_add_selection_v2(b.id,v_selected,v_receipt,'owner-create:'||v_receipt);
  update whimwren_private.authorizations_v12 set version=version+1 where binding_id=b.id returning * into a;
  insert into whimwren_private.authorization_audit_v12(owner_id,binding_id,request_id,operation,version,selected)
    values(b.user_id,b.id,a.request_id,'extend',a.version,whimwren_private.authorization_selection_v12(b.id));
end $$;

revoke all on function whimwren_private.project_owner_create_binding_v1(text) from public,anon,authenticated,service_role;
revoke all on function whimwren_private.project_owner_create_grant_v1(uuid,uuid) from public,anon,authenticated,service_role;
revoke all on function whimwren_private.project_owner_create_refusal_v1(text,jsonb) from public,anon,authenticated,service_role;

-- The current body is patched at one exact anchor, so that the writer lock, owner and grants are kept; a drifted
-- body stops the migration instead of being overwritten.
do $patch$
declare
  body text:=replace(pg_get_functiondef('public.whimwren_project_mutate_v2(text,jsonb)'::regprocedure),E'\r\n',E'\n');
  anchor text:=replace($a$  b:=whimwren_private.resolve_binding(p_token_hash,'context:write','system:projects');
  return whimwren_private.project_mutation_core_v2(b.user_id,b.id,p_input,
    whimwren_private.m1_sha256(jsonb_build_object('operation','project_mutation_v2','payload',p_input)));
$a$,E'\r\n',E'\n');
  replacement text:=replace($r$  declare owner_declared boolean:=false; result jsonb;
  begin
    if p_input->>'operation'='create' then
      if p_input->'recognition'->>'source'='v2_explicit_create'
        and p_input->'user_confirmed'='true'::jsonb and jsonb_typeof(p_input->'recognition'->'reason')='string'
        and p_input->'recognition'->>'reason' ~ '\S' then
        b:=whimwren_private.project_owner_create_binding_v1(p_token_hash);
        owner_declared:=b.id is not null;
      else
        result:=whimwren_private.project_owner_create_refusal_v1(p_token_hash,p_input);
        if result is not null then return result; end if;
      end if;
    end if;
    if not owner_declared then
      b:=whimwren_private.resolve_binding(p_token_hash,'context:write','system:projects');
    end if;
    result:=whimwren_private.project_mutation_core_v2(b.user_id,b.id,p_input,
      whimwren_private.m1_sha256(jsonb_build_object('operation','project_mutation_v2','payload',p_input)));
    if owner_declared and result->>'status'='committed' and result->'replayed'='false'::jsonb then
      perform whimwren_private.project_owner_create_grant_v1(b.id,(result->'supplemental'->'project'->>'id')::uuid);
    end if;
    return result;
  end;
$r$,E'\r\n',E'\n');
begin
  if length(body)-length(replace(body,anchor,''))<>length(anchor) then
    raise exception 'project_owner_create_anchor_mismatch: public.whimwren_project_mutate_v2'; end if;
  execute replace(body,anchor,replacement);
end $patch$;

notify pgrst,'reload schema';
