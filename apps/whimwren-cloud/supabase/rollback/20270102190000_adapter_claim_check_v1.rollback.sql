-- Returns to the previous behaviour: claims and task writes no longer consult the adapter registry,
-- and the registry tables go. Declarations already written on tasks stay as inert type_fields.
set local lock_timeout='5s';

create function whimwren_private.adapter2a_patch_v1(p_function regprocedure,p_anchors text[],p_news text[])
returns void language plpgsql set search_path='' as $$
declare v_def text; v_count integer; i integer;
begin
  v_def:=replace(pg_catalog.pg_get_functiondef(p_function),E'\r\n',E'\n');
  for i in 1..array_length(p_anchors,1) loop
    v_count:=(length(v_def)-length(replace(v_def,replace(p_anchors[i],E'\r\n',E'\n'),'')))/length(replace(p_anchors[i],E'\r\n',E'\n'));
    if v_count<>1 then raise exception 'adapter2a rollback: % anchor % (%)',p_function,i,v_count; end if;
    v_def:=replace(v_def,replace(p_anchors[i],E'\r\n',E'\n'),replace(p_news[i],E'\r\n',E'\n'));
  end loop;
  execute v_def;
end $$;

select whimwren_private.adapter2a_patch_v1(
  'whimwren_private.work_claim_issue(public.whimwren_agent_bindings,jsonb,public.whimwren_memories,whimwren_private.work_claims_v1,text)',
  array[$a$  -- Generic adapter rule (contract section 9): no declaration, no implementation claim.
  declare v_adapter_rejection jsonb;
  begin
    v_adapter_rejection:=whimwren_private.adapter_claim_rejection_v1(p_binding,p_task,p_operation);
    if v_adapter_rejection is not null then return v_adapter_rejection; end if;
  end;

  -- Continuation (Decision 754dff5d): a new claim$a$],
  array[$r$  -- Continuation (Decision 754dff5d): a new claim$r$]);

select whimwren_private.adapter2a_patch_v1(
  'whimwren_private.record_mutation_with_terminal_guard(uuid,uuid,jsonb,text)',
  array[$a$  v_notice:=whimwren_private.adapter_declaration_write_check_v1(p_user_id,p_binding_id,p_input);
  if v_notice is not null then return v_notice; end if;
  v_notice:=whimwren_private.task_board_write_check_v1(p_user_id,p_binding_id,p_input);$a$],
  array[$r$  v_notice:=whimwren_private.task_board_write_check_v1(p_user_id,p_binding_id,p_input);$r$]);

drop function whimwren_private.adapter2a_patch_v1(regprocedure,text[],text[]);
drop function whimwren_private.adapter_claim_rejection_v1(public.whimwren_agent_bindings,public.whimwren_memories,text);
drop function whimwren_private.adapter_declaration_write_check_v1(uuid,uuid,jsonb);
drop function whimwren_private.adapter_declaration_fields_v1(jsonb);
drop table whimwren_private.adapter_registry_semantic_v1;
drop table whimwren_private.adapter_registry_host_v1;
drop table whimwren_private.adapter_registry_core_v1;
notify pgrst,'reload schema';
