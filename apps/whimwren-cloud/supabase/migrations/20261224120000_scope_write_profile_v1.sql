-- 7d3fccaf: scope redesign step 3 (writes), ScopeModel.v0.1.md sections 2, 2.1, 2.3 and 4.2.
-- New identity and preference facts go to the profile scope, moves need both write grants, promotion follows the
-- new mapping, CI notices go to a configured project. No existing record is moved or changed here.
-- Current bodies are patched at exact anchors, so a drifted body stops the migration.
set local lock_timeout='5s';

create function pg_temp.scope_write_patch(sig text,anchor text,replacement text,expected integer default 1) returns void
language plpgsql as $$
-- Some production bodies carry CRLF line breaks; the anchors are LF.
declare body text:=replace(pg_get_functiondef(sig::regprocedure),E'\r\n',E'\n');
begin
  anchor:=replace(anchor,E'\r\n',E'\n'); replacement:=replace(replacement,E'\r\n',E'\n');
  if length(body)-length(replace(body,anchor,''))<>length(anchor)*expected then
    raise exception 'scope_write_anchor_mismatch: % / %',sig,left(anchor,80); end if;
  execute replace(body,anchor,replacement);
end $$;

-- §2 rule 2: only creation is limited; records moved into profile keep their type and stay editable.
select pg_temp.scope_write_patch('whimwren_private.record_mutation_core(uuid,uuid,jsonb,text)',
  $a$      if v_lifecycle<>'active' then raise exception 'create_must_be_active' using errcode='22023'; end if;$a$,
  $r$      if v_lifecycle<>'active' then raise exception 'create_must_be_active' using errcode='22023'; end if;
      if v_scope='profile' and v_record_type<>'profile_fact' then
        raise exception 'profile_accepts_only_profile_fact: retry with record_type=profile_fact, or with scope=global or project:<project_id>' using errcode='22023'; end if;
      if v_scope<>'profile' and v_record_type='profile_fact' then
        raise exception 'profile_fact_requires_profile_scope: retry with scope=profile, or with record_type=decision or note' using errcode='22023'; end if;$r$);

-- §2 rule 4: the old scope column of a profile replacement is global, never a project without an id.
select pg_temp.scope_write_patch('whimwren_private.decision_supersede_core(uuid,uuid,jsonb,text)',
  $a$case when v_scope='global' then 'global' else 'project' end$a$,
  $r$case when v_scope in ('global','profile') then 'global' else 'project' end$r$);

-- §4.2: a move needs write on the source scope too, for every connection.
select pg_temp.scope_write_patch('public.whimwren_record_mutate(text,jsonb)',
  $a$ if exists(select 1 from whimwren_private.authorizations_v12 where binding_id=b.id)
   and p_input->>'operation'='reclassify_scope' then$a$,
  $r$ if p_input->>'operation'='reclassify_scope' then$r$);
select pg_temp.scope_write_patch('public.whimwren_record_mutate(text,jsonb)',
  $a$  perform whimwren_private.authorization_assert_entry_v12(
    b.id,'scope',original_scope,'canonical','write');$a$,
  $r$  -- Also checks the context list of a connection without an itemized grant.
  perform whimwren_private.resolve_binding(p_token_hash,'context:write',original_scope);$r$);

-- §2.1: promotion mapping. A preference submitted by a connection needs that connection's write grant on profile.
select pg_temp.scope_write_patch('whimwren_private.candidate_record_body_v1(uuid,text,uuid,jsonb,uuid)',
  $a$    v_scope:=v_info.scope;
$a$,
  $r$    v_scope:=v_info.scope;
    if v_kind='preference' and v_scope in ('global','profile') then
      v_scope:='profile';
      if v_info.binding_id is not null and not ('write'=any(coalesce(
          whimwren_private.authorization_effective_no_lock_v2(v_info.binding_id,'scope','profile','canonical'),'{}'))) then
        raise exception 'profile_write_not_granted: the submitting connection has no write access to the profile scope' using errcode='42501';
      end if;
    elsif v_scope='profile' then
      raise exception 'profile_accepts_only_preferences: submit this item again with scope=global or project:<project_id>' using errcode='22023';
    end if;
$r$);
select pg_temp.scope_write_patch('whimwren_private.candidate_record_body_v1(uuid,text,uuid,jsonb,uuid)',
  $a$case v_kind when 'preference' then 'profile_fact' when 'decision'$a$,
  $r$case v_kind when 'preference' then case when v_scope='profile' then 'profile_fact' else 'note' end when 'decision'$r$);
select pg_temp.scope_write_patch('whimwren_private.candidate_record_body_v1(uuid,text,uuid,jsonb,uuid)',
  $a$case v_kind when 'preference' then jsonb_build_object('fact_kind','preference')$a$,
  $r$case v_kind when 'preference' then jsonb_build_object(
        case when v_scope='profile' then 'fact_kind' else 'note_kind' end,'preference')$r$);
select pg_temp.scope_write_patch('whimwren_private.candidate_record_body_v1(uuid,text,uuid,jsonb,uuid)',
  $a$    v_scope:=v_know.scope;
$a$,
  $r$    v_scope:=v_know.scope;
    if v_scope='profile' then
      raise exception 'profile_accepts_only_preferences: submit this item again with scope=global or project:<project_id>' using errcode='22023';
    end if;
$r$);

-- §2.3: the project that receives CI notices. This function is the one setting both writers read; another account's
-- project is another row in the list. No table: a migration that creates one is refused once the database is near its size line.
create function whimwren_private.ci_notice_scope_v1(p_owner uuid) returns text
language sql stable security definer set search_path='' as $$
  select 'project:'||p.id from public.whimwren_projects p
  where p.user_id=p_owner and p.id in ('0597aa60-9b98-4da6-a4ab-63d7705b632f')
$$;
revoke all on function whimwren_private.ci_notice_scope_v1(uuid) from public,anon,authenticated,service_role;

select pg_temp.scope_write_patch('whimwren_private.ci_failover_note_v1(uuid,uuid,text,text,text)',
  $a$declare v_input jsonb; v_result jsonb; v_error text;
begin
$a$,
  $r$declare v_input jsonb; v_result jsonb; v_error text; v_scope text:=whimwren_private.ci_notice_scope_v1(p_owner);
begin
  if v_scope is null then
    -- Most callers drop the outcome, so the receipt keeps the code. A receipt that refuses changes must not stop them.
    begin
      update public.whimwren_audit_receipts set metadata=metadata||jsonb_build_object('notice_error_code','ci_notice_project_missing')
        where id=p_receipt and user_id=p_owner;
    exception when others then null;
    end;
    return jsonb_build_object('status','failed','error_code','ci_notice_project_missing'); end if;
$r$);
select pg_temp.scope_write_patch('whimwren_private.ci_failover_note_v1(uuid,uuid,text,text,text)',
  $a$'scope','global'$a$,$r$'scope',v_scope$r$);
select pg_temp.scope_write_patch('whimwren_private.ci_flaky_defect_v1(uuid,text)',
  $a$      return;
    end if;
    v_input:=jsonb_build_object('operation','create','scope','global'$a$,
  $r$      return;
    end if;
    if whimwren_private.ci_notice_scope_v1(v_owner) is null then
      update whimwren_private.ci_flaky_quarantine_v1 set defect_problem='ci_notice_project_missing' where entry_id=p_entry;
      return;
    end if;
    v_input:=jsonb_build_object('operation','create','scope',whimwren_private.ci_notice_scope_v1(v_owner)$r$);

-- §4.2: MTPE reads every scope. A connection without an itemized grant never reads profile, so once profile
-- records are in the read set it gets the same coverage refusal an itemized connection gets.
create function whimwren_private.mtpe_profile_denial_v1(p_binding uuid,p_read_set jsonb,p_returned_scopes jsonb) returns jsonb
language sql stable security definer set search_path='' as $$
  select case when (coalesce(p_read_set->'scopes','[]'::jsonb)||coalesce(p_returned_scopes,'[]'::jsonb)) ? 'profile'
      and not whimwren_private.profile_read_allowed_v1(p_binding)
    then whimwren_private.mtpe_read_coverage_denial_v1('{}'::text[],'{"scopes":["profile"]}'::jsonb,'[]'::jsonb) end
$$;
revoke all on function whimwren_private.mtpe_profile_denial_v1(uuid,jsonb,jsonb) from public,anon,authenticated,service_role;
select pg_temp.scope_write_patch('public.whimwren_mcp_mtpe_snapshot(text,jsonb)',
  $a$  if v_denial is not null then return v_denial; end if;$a$,
  $r$  if v_denial is null then
    v_denial:=whimwren_private.mtpe_profile_denial_v1(b.id,v_read_set,
      (select coalesce(jsonb_agg(c->'scope'),'[]'::jsonb)
        from jsonb_array_elements(coalesce(v_result->'candidate_universe','[]'::jsonb)) c));
  end if;
  if v_denial is not null then return v_denial; end if;$r$);
select pg_temp.scope_write_patch('public.whimwren_mcp_mtpe_validate(text,jsonb)',
  $a$  if v_denial is not null then return v_denial; end if;$a$,
  $r$  v_denial:=coalesce(v_denial,whimwren_private.mtpe_profile_denial_v1(b.id,v_read_set,'[]'::jsonb));
  if v_denial is not null then return v_denial; end if;$r$);

drop function pg_temp.scope_write_patch(text,text,text,integer);
notify pgrst,'reload schema';
