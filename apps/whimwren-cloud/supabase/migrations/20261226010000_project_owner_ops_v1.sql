-- Project operations the Owner asked for (Task 96b52978).
-- 1. update, complete, archive, restore and delete run for a connection that really holds write on the Project and
--    states the Owner's words (user_confirmed, owner_instruction; delete also expected_name). system:projects is no
--    way around the statement. No permission changes before or after.
-- 2. A connection never merges by itself. It registers project.merge (both sides writable, trial run rolled back);
--    the Owner approves it once on the confirmation page and that transaction re-checks and merges the whole batch.
--    project.merge is never approved automatically.
-- 3. Project events keep who asked: the connection's statement of the Owner's words, or the Owner's approval.
set local lock_timeout='5s';
-- The release door may have opened a pending migration request in this transaction; fire its deferred triggers
-- before the ALTER TABLEs below (task 860d31b8).
set constraints all immediate;

-- Registry ----------------------------------------------------------------------------------------------------

insert into whimwren_private.work_claim_resource_kinds(kind,doors,note) values
  ('project-merge',array['project-merge'],
   'project-merge:<source id>/<source version>/<target id>/<target version>; one Project merge the Owner approves once');
alter table whimwren_private.owner_grant_actions drop constraint owner_grant_actions_auto_approvable_check;
alter table whimwren_private.owner_grant_actions add constraint owner_grant_actions_auto_approvable_check
  check (not auto_approvable or action<>all(array['connection.permission','ci.hosted_identity','project.merge']));
insert into whimwren_private.owner_grant_actions(action,doors,title,risk,auto_approvable,owner_why,if_approved,if_ignored) values
  ('project.merge',array['project-merge'],
   '合并项目：把来源项目并入目标项目。合并不可撤销。只批这一次，只给提请求的连接，24 小时内有效',
   'high',false,
   '合并项目不可撤销，来源项目从此只读，必须由你本人确认',
   '立即在同一步里完成这批合并，不需要再做别的事',
   '什么都不合并；请求过期后要重新发起');

create function whimwren_private.project_merge_resources_ok_v1(p_resources text[]) returns boolean
language sql immutable set search_path='' as $$
  select coalesce(cardinality(p_resources) between 1 and 50 and not exists(
    select 1 from unnest(p_resources) r where r is null or r !~
      '^project-merge:[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/[1-9][0-9]{0,17}/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/[1-9][0-9]{0,17}$'),false)
$$;
revoke all on function whimwren_private.project_merge_resources_ok_v1(text[]) from public,anon,authenticated,service_role;

alter table whimwren_private.owner_requests_v1 add constraint owner_requests_v1_project_merge_check
  check (action<>'project.merge' or whimwren_private.project_merge_resources_ok_v1(resources));
alter table whimwren_private.owner_grants_v1 add constraint owner_grants_v1_project_merge_check
  check (action<>'project.merge' or (whimwren_private.project_merge_resources_ok_v1(resources)
    and max_uses is not distinct from 1 and grantee_binding_id is not null and request_id is not null
    and expires_at<=granted_at+interval '24 hours'));

-- Checks ------------------------------------------------------------------------------------------------------

-- A live connection that may write at all; which Projects it may write is checked per Project.
create function whimwren_private.project_owner_op_binding_v1(p_token_hash text) returns public.whimwren_agent_bindings
language plpgsql security definer set search_path='' as $$
declare b public.whimwren_agent_bindings; a whimwren_private.authorizations_v12;
begin
  if p_token_hash is null or p_token_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'binding_not_authorized' using errcode='42501'; end if;
  select * into b from public.whimwren_agent_bindings
    where token_hash=any(whimwren_private.credential_verifiers_v2(p_token_hash)) for share;
  if not found or b.revoked_at is not null or (to_jsonb(b)->>'expires_at')::timestamptz<=clock_timestamp()
    or not('context:write'=any(b.scopes)) then
    raise exception 'binding_not_authorized' using errcode='42501'; end if;
  select * into a from whimwren_private.authorizations_v12 where binding_id=b.id for share;
  if found and (a.revoked_at is not null or a.expires_at<=clock_timestamp() or a.owner_id<>b.user_id) then
    raise exception 'binding_not_authorized' using errcode='42501'; end if;
  perform whimwren_private.authorization_account_v12(b.user_id);
  return b;
end $$;
revoke all on function whimwren_private.project_owner_op_binding_v1(text) from public,anon,authenticated,service_role;

-- False alike for a Project that does not exist, is another Owner's or is not writable.
create function whimwren_private.project_owner_op_write_v1(p_binding uuid,p_project text) returns boolean
language plpgsql security definer set search_path='' as $$
begin
  return coalesce('write'=any(whimwren_private.authorization_effective_no_lock_v2(
    p_binding,'scope','project:'||lower(p_project),'canonical')),false);
end $$;
revoke all on function whimwren_private.project_owner_op_write_v1(uuid,text) from public,anon,authenticated,service_role;

-- What the door answers instead of running the operation; null lets it run. Refusals write nothing, so the same
-- idempotency key works once the input is complete.
create function whimwren_private.project_owner_op_refusal_v1(p_binding public.whimwren_agent_bindings,p_input jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare v_operation text:=p_input->>'operation';
  v_uuid constant text:='^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$';
  v_id text; v_target text; v_base text; v_target_base text; v_name text; v_resource text;
  v_codes text[]:='{}'; v_messages text[]:='{}'; v_suggested jsonb;
  v_day text:=to_char(clock_timestamp() at time zone 'utc','YYYYMMDD');
begin
  -- A replay of an operation this connection already ran returns its receipt; nothing runs again.
  if exists(select 1 from public.whimwren_audit_receipts r
    where r.user_id=p_binding.user_id and r.binding_id=p_binding.id and r.operation_family='project_mutation_v2'
      and r.owns_idempotency_key and r.status<>'pending'
      and r.idempotency_key=btrim(coalesce(p_input->>'idempotency_key',''))
      and r.request_sha256=whimwren_private.m1_sha256(jsonb_build_object('operation','project_mutation_v2',
        'payload',p_input-'idempotency_key'-'request_hash'))) then
    return null; end if;
  v_id:=case when p_input->>'canonical_project_id' ~ v_uuid then lower(p_input->>'canonical_project_id') end;
  if v_operation='merge' then
    v_target:=case when p_input->>'target_project_id' ~ v_uuid then lower(p_input->>'target_project_id') end;
    v_base:=case when p_input->>'base_version' ~ '^[1-9][0-9]{0,17}$' then p_input->>'base_version' end;
    v_target_base:=case when p_input->>'target_base_version' ~ '^[1-9][0-9]{0,17}$' then p_input->>'target_base_version' end;
    if v_id is not null and v_target is not null and v_base is not null and v_target_base is not null then
      v_resource:='project-merge:'||v_id||'/'||v_base||'/'||v_target||'/'||v_target_base;
      v_suggested:=jsonb_build_object('scope','project:'||v_target,'action','project.merge',
        'resources',jsonb_build_array(v_resource),'idempotency_key',v_resource||':'||v_day);
    end if;
    return jsonb_strip_nulls(jsonb_build_object('status','rejected',
      'error_code','project_merge_requires_owner_confirmation',
      'message','A connection does not merge Projects itself and nothing was merged. If the Owner asked for this merge, '
        ||'send suggested_request to whimwren_owner_request (without it: canonical_project_id, base_version, '
        ||'target_project_id and target_base_version from a current read are needed), give the Owner the confirm link: '
        ||'one approval there completes the merge. It cannot be undone.',
      'suggested_request',v_suggested));
  end if;
  if p_input->'user_confirmed' is distinct from 'true'::jsonb
    or jsonb_typeof(p_input->'owner_instruction') is distinct from 'string'
    or p_input->>'owner_instruction' !~ '\S' or char_length(p_input->>'owner_instruction')>500 then
    v_codes:=v_codes||'project_operation_requires_owner_request'::text;
    v_messages:=v_messages||('This runs only when the Owner asked for it. If the Owner did, retry with the same '
      ||'idempotency key with owner_instruction (the Owner''s words, 1-500 characters) and user_confirmed=true. '
      ||'If not, ask the Owner first; never declare it on your own.')::text;
  end if;
  if v_id is null or not whimwren_private.project_owner_op_write_v1(p_binding.id,v_id) then
    v_codes:=v_codes||'project_write_not_authorized'::text;
    v_messages:=v_messages||('This connection has no write permission on Project '
      ||coalesce(p_input->>'canonical_project_id','(none given)')||'. If the Owner wants this done, send '
      ||'suggested_request to whimwren_owner_request and give the Owner the confirm link.')::text;
    if v_id is not null then
      v_suggested:=jsonb_build_object('action','connection.permission',
        'resources',jsonb_build_array('permission:project:'||v_id||'/write'),
        'idempotency_key','project-write:'||v_id||':'||v_day);
    end if;
  elsif v_operation='delete' then
    select name into v_name from public.whimwren_projects where id=v_id::uuid and user_id=p_binding.user_id;
    if jsonb_typeof(p_input->'expected_name') is distinct from 'string' or p_input->>'expected_name' is distinct from v_name then
      v_codes:=v_codes||'project_expected_name_mismatch'::text;
      v_messages:=v_messages||('delete needs expected_name, exactly the current name of the Project with this id. '
        ||'Read the Project list again and check that it is the one the Owner named.')::text;
    end if;
  end if;
  if cardinality(v_codes)=0 then return null; end if;
  return jsonb_strip_nulls(jsonb_build_object('status','rejected','error_code',v_codes[1],
    'message',array_to_string(v_messages,' '),'suggested_request',v_suggested));
end $$;
revoke all on function whimwren_private.project_owner_op_refusal_v1(public.whimwren_agent_bindings,jsonb)
  from public,anon,authenticated,service_role;

-- Audit -------------------------------------------------------------------------------------------------------

create function whimwren_private.project_owner_change_summary_v1(p_binding uuid,p_input jsonb) returns jsonb
language sql immutable set search_path='' as $$
  select case when p_binding is not null and p_input->>'operation' in ('update','complete','archive','restore','delete')
      and p_input->'user_confirmed'='true'::jsonb and jsonb_typeof(p_input->'owner_instruction')='string'
    then jsonb_build_array(jsonb_build_object('field','owner_instruction','text',p_input->>'owner_instruction',
      'declared_by','connection'))
    else '[]'::jsonb end
$$;
revoke all on function whimwren_private.project_owner_change_summary_v1(uuid,jsonb) from public,anon,authenticated,service_role;

-- The approval a merge runs under is named only by the confirmation transaction (a transaction-local setting);
-- nothing in an operation's input reaches it.
create function whimwren_private.project_merge_change_summary_v1(p_user_id uuid) returns jsonb
language plpgsql stable security definer set search_path='' as $$
begin
  return coalesce((select jsonb_build_array(jsonb_build_object('field','owner_approval','grant_id',g.id,'request_id',g.request_id))
    from whimwren_private.owner_grants_v1 g
    where g.id=nullif(current_setting('whimwren.project_merge_approval',true),'')::uuid
      and g.user_id=p_user_id and g.action='project.merge'),'[]'::jsonb);
end $$;
revoke all on function whimwren_private.project_merge_change_summary_v1(uuid) from public,anon,authenticated,service_role;

-- Merge -------------------------------------------------------------------------------------------------------

-- The batch in order through the one merge core; any merge that does not commit raises, which undoes all of it.
-- The first merge into a target must match the pinned version, each later one takes what the previous one returned.
create function whimwren_private.project_merge_run_v1(p_owner uuid,p_resources text[],p_key_prefix text) returns void
language plpgsql security definer set search_path='' as $$
declare r text; part text[]; n integer:=0; v_versions jsonb:='{}'; v_input jsonb; v_result jsonb;
begin
  foreach r in array p_resources loop
    n:=n+1;
    part:=string_to_array(substr(r,length('project-merge:')+1),'/');
    v_input:=jsonb_build_object('operation','merge','canonical_project_id',part[1],'project_schema_version',2,
      'base_version',part[2]::bigint,'target_project_id',part[3],
      'target_base_version',coalesce((v_versions->>part[3])::bigint,part[4]::bigint),
      'idempotency_key',p_key_prefix||':'||n,'mutation','{}'::jsonb);
    v_result:=whimwren_private.project_mutation_core_v2(p_owner,null,v_input,
      whimwren_private.m1_sha256(jsonb_build_object('operation','project_mutation_v2','payload',v_input)));
    if v_result->>'status' is distinct from 'committed' then
      raise exception '%',coalesce(v_result->>'error_code','project_merge_failed') using errcode='55000'; end if;
    v_versions:=v_versions||jsonb_build_object(part[3],v_result->'committed_versions'->part[3]);
  end loop;
end $$;
revoke all on function whimwren_private.project_merge_run_v1(uuid,text[],text) from public,anon,authenticated,service_role;

-- True when the connection may write both sides of every merge.
create function whimwren_private.project_merge_writable_v1(p_binding uuid,p_resources text[]) returns boolean
language plpgsql security definer set search_path='' as $$
begin
  return not exists(select 1 from unnest(p_resources) r,
      lateral (select string_to_array(substr(r,length('project-merge:')+1),'/') part) p
    where not whimwren_private.project_owner_op_write_v1(p_binding,p.part[1])
      or not whimwren_private.project_owner_op_write_v1(p_binding,p.part[3]));
end $$;
revoke all on function whimwren_private.project_merge_writable_v1(uuid,text[]) from public,anon,authenticated,service_role;

-- A project.merge request is opened only when the whole batch would merge now: the trial runs the core in a
-- subtransaction that is always rolled back, so the core alone decides what can merge.
create function whimwren_private.project_merge_request_check_v1(p_binding public.whimwren_agent_bindings,
  p_resources text[],p_input jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare v_code text; v_message text; v_state text; v_error text;
begin
  if p_input ?| array['task_id','suggested_grant'] then
    raise exception 'owner_request_project_merge_fields_invalid' using errcode='22023'; end if;
  if not whimwren_private.project_merge_resources_ok_v1(p_resources) then
    v_code:='owner_request_project_merge_resources_invalid';
    v_message:='Each resource is project-merge:<source id>/<source version>/<target id>/<target version>.';
  elsif not whimwren_private.project_merge_writable_v1(p_binding.id,p_resources) then
    v_code:='project_write_not_authorized';
    v_message:='A merge needs write permission on the source and the target Project. Request the missing one with '
      ||'action connection.permission, resource permission:project:<id>/write.';
  else
    with m as (select split_part(substr(r,length('project-merge:')+1),'/',1) source,
        split_part(substr(r,length('project-merge:')+1),'/',3) target,
        split_part(substr(r,length('project-merge:')+1),'/',4) target_version from unnest(p_resources) r)
    select case when exists(select 1 from m where source=target) then 'merge_same_project'
      when exists(select 1 from m group by source having count(*)>1) then 'owner_request_project_merge_duplicate_source'
      when exists(select 1 from m a join m b on a.target=b.source) then 'owner_request_project_merge_target_is_source'
      when exists(select 1 from m group by target having count(distinct target_version)>1) then 'project_version_conflict'
      end into v_code;
    if v_code is null then
      begin
        perform whimwren_private.project_merge_run_v1(p_binding.user_id,p_resources,
          'project-merge-trial:'||gen_random_uuid());
        raise exception 'project_merge_trial_passed' using errcode='P0001';
      exception when others then
        get stacked diagnostics v_error=message_text,v_state=returned_sqlstate;
        if v_error='project_merge_trial_passed' then v_code:=null;
        elsif v_state in ('22023','23505','40001','42501','P0002','55000') then v_code:=v_error;
        else raise;
        end if;
      end;
    end if;
    v_message:='These Projects cannot be merged as listed; nothing changed. Read them again and send a new request.';
  end if;
  if v_code is null then return null; end if;
  return jsonb_build_object('status','rejected','error_code',v_code,'message',v_message);
end $$;
revoke all on function whimwren_private.project_merge_request_check_v1(public.whimwren_agent_bindings,text[],jsonb)
  from public,anon,authenticated,service_role;

-- What the Owner sees before approving: each pair as it is now.
create function whimwren_private.project_merge_view_v1(p_user_id uuid,p_resources jsonb) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare r text; part text[]; s public.whimwren_projects%rowtype; t public.whimwren_projects%rowtype;
  v_aliases jsonb:='{}'; v_names text[]; v_out jsonb:='[]'; v_records integer; v_tasks integer;
begin
  for r in select e from jsonb_array_elements_text(p_resources) with ordinality x(e,o) order by o loop
    part:=string_to_array(substr(r,length('project-merge:')+1),'/');
    select * into s from public.whimwren_projects where id=part[1]::uuid and user_id=p_user_id;
    select * into t from public.whimwren_projects where id=part[3]::uuid and user_id=p_user_id;
    select count(*) filter (where m.record_type is distinct from 'task'),count(*) filter (where m.record_type='task')
      into v_records,v_tasks from public.whimwren_memories m
      where m.user_id=p_user_id and (m.canonical_scope='project:'||s.id or m.project_id=s.id);
    v_names:=case when v_aliases ? part[3] then array(select jsonb_array_elements_text(v_aliases->part[3]))
      else coalesce(t.aliases,'{}') end;
    select coalesce(array_agg(x.alias order by x.ord),'{}') into v_names from (
      select distinct on (lower(btrim(c.a))) btrim(c.a) alias,c.ord
      from unnest(v_names||s.name||coalesce(s.aliases,'{}')) with ordinality c(a,ord)
      where btrim(c.a)<>'' and lower(btrim(c.a))<>lower(btrim(t.name))
      order by lower(btrim(c.a)),c.ord) x;
    v_aliases:=v_aliases||jsonb_build_object(part[3],to_jsonb(v_names));
    v_out:=v_out||jsonb_build_array(jsonb_build_object(
      'source',jsonb_build_object('id',part[1],'name',s.name,'status',s.progress_status,'version',s.version,
        'pinned_version',part[2]::bigint,'records',v_records,'tasks',v_tasks),
      'target',jsonb_build_object('id',part[3],'name',t.name,'status',t.progress_status,'version',t.version,
        'pinned_version',part[4]::bigint,'aliases_after',to_jsonb(v_names))));
  end loop;
  return v_out;
end $$;
revoke all on function whimwren_private.project_merge_view_v1(uuid,jsonb) from public,anon,authenticated,service_role;

-- Runs inside the Owner's confirmation transaction, after the grant is written: everything is checked again and the
-- whole batch merges, or the transaction rolls back and the request stays pending.
create function whimwren_private.project_merge_apply_grant_v1(p_owner uuid,p_grant uuid) returns void
language plpgsql security definer set search_path='' as $$
declare g whimwren_private.owner_grants_v1%rowtype; r whimwren_private.owner_requests_v1%rowtype;
  b public.whimwren_agent_bindings; a whimwren_private.authorizations_v12; v_receipt uuid;
begin
  select * into g from whimwren_private.owner_grants_v1 where id=p_grant and user_id=p_owner for update;
  if g.id is null or g.action<>'project.merge' or g.request_id is null or g.uses<>0 then
    raise exception 'owner_grant_project_merge_invalid' using errcode='42501'; end if;
  select * into r from whimwren_private.owner_requests_v1 where id=g.request_id and user_id=p_owner;
  if r.id is null or r.action<>'project.merge' or r.binding_id is distinct from g.grantee_binding_id
    or r.resources is distinct from g.resources then
    raise exception 'owner_grant_project_merge_invalid' using errcode='42501'; end if;
  select * into b from public.whimwren_agent_bindings where id=r.binding_id and user_id=p_owner for share;
  if b.id is null or b.revoked_at is not null or (to_jsonb(b)->>'expires_at')::timestamptz<=clock_timestamp()
    or not('context:write'=any(b.scopes)) then
    raise exception 'binding_not_authorized' using errcode='42501'; end if;
  select * into a from whimwren_private.authorizations_v12 where binding_id=b.id for share;
  if a.binding_id is null or a.revoked_at is not null or a.expires_at<=clock_timestamp() or a.owner_id<>p_owner then
    raise exception 'binding_not_authorized' using errcode='42501'; end if;
  if not whimwren_private.project_merge_writable_v1(b.id,g.resources) then
    raise exception 'project_write_not_authorized' using errcode='42501'; end if;
  perform set_config('whimwren.project_merge_approval',g.id::text,true);
  perform whimwren_private.project_merge_run_v1(p_owner,g.resources,'owner-grant:'||g.id);
  perform set_config('whimwren.project_merge_approval','',true);
  update whimwren_private.owner_grants_v1 set uses=uses+1 where id=g.id;
  insert into public.whimwren_audit_receipts(user_id,binding_id,context_key,operation,object_type,object_id,version,metadata)
  values(p_owner,null,'global','owner_grant_use','owner_grant',g.id::text,1,
    jsonb_build_object('receipt_kind','OWNER_GRANT_USED','grant_id',g.id,'action',g.action,'resources',to_jsonb(g.resources),
      'task_id',g.task_id,'door','project-merge','use',1,'max_uses',g.max_uses,'used_by','owner_approval',
      'request_id',g.request_id))
  returning id into v_receipt;
end $$;
revoke all on function whimwren_private.project_merge_apply_grant_v1(uuid,uuid) from public,anon,authenticated,service_role;

-- Patches to the current definitions ---------------------------------------------------------------------------

create function pg_temp.owner_ops_patch(sig text,anchor text,replacement text) returns void
language plpgsql as $$
-- Some production bodies carry CRLF line breaks; the anchors are LF.
declare body text:=replace(pg_get_functiondef(sig::regprocedure),E'\r\n',E'\n');
  a text:=replace(anchor,E'\r\n',E'\n'); b text:=replace(replacement,E'\r\n',E'\n');
begin
  if length(body)-length(replace(body,a,''))<>length(a) then
    raise exception 'project_owner_ops_anchor_mismatch: % / %',sig,left(a,80); end if;
  execute replace(body,a,b);
end $$;

-- The door. create keeps its own rule (20261225002000); the other six no longer need system:projects.
select pg_temp.owner_ops_patch('public.whimwren_project_mutate_v2(text,jsonb)',
  $a$    if not owner_declared then
      b:=whimwren_private.resolve_binding(p_token_hash,'context:write','system:projects');
    end if;$a$,
  $r$    if p_input->>'operation' in ('update','complete','archive','restore','delete','merge') then
      b:=whimwren_private.project_owner_op_binding_v1(p_token_hash);
      result:=whimwren_private.project_owner_op_refusal_v1(b,p_input);
      if result is not null then return result; end if;
    elsif not owner_declared then
      b:=whimwren_private.resolve_binding(p_token_hash,'context:write','system:projects');
    end if;$r$);

select pg_temp.owner_ops_patch('whimwren_private.project_mutation_core_v2(uuid,uuid,jsonb,text)',
  $a$v_refs,'project:'||v_project.id,null,'[]',p_input->>'idempotency_key'$a$,
  $r$v_refs,'project:'||v_project.id,null,whimwren_private.project_owner_change_summary_v1(p_binding_id,p_input),p_input->>'idempotency_key'$r$);

select pg_temp.owner_ops_patch('whimwren_private.project_merge_apply_v1(uuid,uuid,jsonb,public.whimwren_audit_receipts,public.whimwren_projects)',
  $a$'project:'||v_target.id,'project:'||v_source.id,'[]',$a$,
  $r$'project:'||v_target.id,'project:'||v_source.id,whimwren_private.project_merge_change_summary_v1(p_user_id),$r$);

-- Request: the writer locks of a Project write (the trial run is one), a connection valid for any scope, the check.
select pg_temp.owner_ops_patch('public.whimwren_owner_request_v1(text,jsonb)',patch.anchor,patch.replacement)
from (values
  ($a$  perform whimwren_private.authorization_writer_gateway_hint_v2(p_token_hash);
  v_binding:=case when p_input->>'action'='connection.permission'
    then whimwren_private.connection_permission_binding_v1(p_token_hash)$a$,
   $r$  if p_input->>'action'='project.merge' then
    perform whimwren_private.authorization_writer_project_hint_v2(p_token_hash,true);
  else
    perform whimwren_private.authorization_writer_gateway_hint_v2(p_token_hash);
  end if;
  v_binding:=case when p_input->>'action'='project.merge'
    then whimwren_private.project_owner_op_binding_v1(p_token_hash)
    when p_input->>'action'='connection.permission'
    then whimwren_private.connection_permission_binding_v1(p_token_hash)$r$),
  ($a$  if cardinality(v_resources)>50 then raise exception 'owner_request_resources_invalid' using errcode='22023'; end if;$a$,
   $r$  if cardinality(v_resources)>50 then raise exception 'owner_request_resources_invalid' using errcode='22023'; end if;
  if p_input->>'action'='project.merge' then
    declare v_refusal jsonb:=whimwren_private.project_merge_request_check_v1(v_binding,v_resources,p_input);
    begin
      if v_refusal is not null then return v_refusal; end if;
    end;
  end if;$r$)
) patch(anchor,replacement);

-- A connection reads the answer to its own merge request without naming a scope.
select pg_temp.owner_ops_patch('whimwren_private.owner_request_status_binding_v1(text,jsonb)',
  $a$r.action='connection.permission'$a$, $r$r.action in ('connection.permission','project.merge')$r$);

select pg_temp.owner_ops_patch('public.whimwren_owner_request_bundle_v1(text,jsonb)',
  $a$'ci.hosted_identity','script.identity'))$a$, $r$'ci.hosted_identity','script.identity','project.merge'))$r$);

select pg_temp.owner_ops_patch('public.whimwren_owner_request_view_v1(jsonb)',
  $a$in ('repo.protected_change','ci.resident_upgrade','ci.connection_renew','fleet.accept','ci.hosted_identity','script.identity') then$a$,
  $r$in ('repo.protected_change','ci.resident_upgrade','ci.connection_renew','fleet.accept','ci.hosted_identity','script.identity','project.merge') then$r$);

-- Once only, to the requester, never granted without a request.
select pg_temp.owner_ops_patch('public.whimwren_owner_grant_confirmation_issue_v1(jsonb)',patch.anchor,patch.replacement)
from (values
  ($a$if v_req.action in ('connection.permission','ci.resident_upgrade','ci.connection_renew','fleet.accept','ci.hosted_identity','script.identity')$a$,
   $r$if v_req.action in ('connection.permission','ci.resident_upgrade','ci.connection_renew','fleet.accept','ci.hosted_identity','script.identity','project.merge')$r$),
  ($a$or (v_req.action in ('repo.protected_change','ci.resident_upgrade','ci.connection_renew','fleet.accept','ci.hosted_identity','script.identity')$a$,
   $r$or (v_req.action in ('repo.protected_change','ci.resident_upgrade','ci.connection_renew','fleet.accept','ci.hosted_identity','script.identity','project.merge')$r$),
  ($a$if p_input->>'action' in ('connection.permission','ci.resident_upgrade','ci.connection_renew','fleet.accept','ci.hosted_identity','script.identity') then$a$,
   $r$if p_input->>'action' in ('connection.permission','ci.resident_upgrade','ci.connection_renew','fleet.accept','ci.hosted_identity','script.identity','project.merge') then$r$)
) patch(anchor,replacement);

select pg_temp.owner_ops_patch('whimwren_private.owner_grant_view_v1(uuid,jsonb)',
  $a$ if p_choices->>'action'<>'connection.permission' then return result; end if;$a$,
  $r$ if p_choices->>'action'='project.merge' then
   return result||jsonb_build_object('project_merge',
     whimwren_private.project_merge_view_v1(p_user_id,p_choices->'resources'));
 end if;
 if p_choices->>'action'<>'connection.permission' then return result; end if;$r$);

select pg_temp.owner_ops_patch('public.whimwren_owner_grant_v1(jsonb)',
  $a$    if v_grant.action='script.identity' then
      perform whimwren_private.script_identity_apply_v1(v_owner,v_grant.id);
    end if;$a$,
  $r$    if v_grant.action='script.identity' then
      perform whimwren_private.script_identity_apply_v1(v_owner,v_grant.id);
    end if;
    if v_grant.action='project.merge' then
      perform whimwren_private.project_merge_apply_grant_v1(v_owner,v_grant.id);
    end if;$r$);

-- The confirmation of a merge takes the writer locks of the web merge, before the grant lock, at issue and approval.
select pg_temp.owner_ops_patch('whimwren_private.authorization_writer_permission_request_v2(uuid,uuid)',
  $a$  if req.action is distinct from 'connection.permission' then return; end if;$a$,
  $r$  if req.action='project.merge' then
    perform whimwren_private.authorization_writer_guard_v2(p_owner);
    perform whimwren_private.authorization_writer_lock_fanout_v2(p_owner,array[req.binding_id]);
    return;
  end if;
  if req.action is distinct from 'connection.permission' then return; end if;$r$);

select pg_temp.owner_ops_patch('whimwren_private.authorization_writer_permission_token_v2(uuid,text)',
  $a$  if choices->>'action' is distinct from 'connection.permission' then return; end if;$a$,
  $r$  if choices->>'action'='project.merge' then
    perform whimwren_private.authorization_writer_guard_v2(p_owner);
    perform whimwren_private.authorization_writer_lock_fanout_v2(p_owner,array(select r.binding_id
      from whimwren_private.owner_requests_v1 r
      where r.id=(choices->>'request_id')::uuid and r.user_id=p_owner and r.action='project.merge'));
    return;
  end if;
  if choices->>'action' is distinct from 'connection.permission' then return; end if;$r$);

notify pgrst,'reload schema';
