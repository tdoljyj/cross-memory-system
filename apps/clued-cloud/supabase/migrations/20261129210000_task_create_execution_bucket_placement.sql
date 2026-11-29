-- Ordinary Task creation chooses its bucket while the existing account
-- transaction lock is held. The original input still claims the M1 Receipt
-- and determines idempotency. Internal writes keep exact placement.

create or replace function clued_private.m1_result_envelope(p_receipt public.clued_audit_receipts)
returns jsonb language sql stable set search_path='' as $$
  select jsonb_build_object(
    'status',p_receipt.status,'target_refs',coalesce(p_receipt.target_refs,'[]'::jsonb),
    'committed_versions',coalesce(p_receipt.committed_versions,'{}'::jsonb),
    'canonical_version',p_receipt.canonical_version,'event_ids',coalesce(to_jsonb(p_receipt.event_ids),'[]'::jsonb),
    'evidence_ids',coalesce(to_jsonb(p_receipt.evidence_ids),'[]'::jsonb),
    'artifact_refs',coalesce(p_receipt.artifact_refs,'[]'::jsonb),'error_code',p_receipt.error_code,
    'receipt_id',p_receipt.id
  ) || case when p_receipt.operation_family='record_mutation' and p_receipt.status='committed'
    then coalesce(p_receipt.metadata->'task_create_placement','{}'::jsonb)
    else '{}'::jsonb end
$$;

-- Preserve the current core, including its terminal, scope, priority and
-- dependency guards. Every anchor must match exactly once.
do $migration$
declare body text:=pg_get_functiondef('clued_private.record_mutation_core(uuid,uuid,jsonb,text)'::regprocedure);
  change record;
begin
  for change in select * from (values
    ('p_received_payload_hash text)', 'p_received_payload_hash text, p_place_new_task boolean)'),
    ($a$  v_error text; v_sqlstate text; v_result jsonb;$a$,
     $b$  v_error text; v_sqlstate text; v_result jsonb;
  v_placement_reason text;$b$),
    ($a$      v_type_fields:=coalesce(v_mutation->'type_fields','{}');$a$,
     $b$      v_type_fields:=coalesce(v_mutation->'type_fields','{}');
      if p_place_new_task and v_record_type='task' and jsonb_typeof(v_mutation)='object'
        and jsonb_typeof(v_type_fields)='object' and not (v_type_fields ? 'execution_bucket') then
        v_type_fields:=v_type_fields||jsonb_build_object('execution_bucket','next');
      end if;$b$),
    ($a$        if v_now_count>0 then raise exception 'NOW_CONFLICT' using errcode='23505'; end if;
      end if;
      insert into public.clued_memories($a$,
     $b$        if v_now_count>0 then
          if not p_place_new_task then raise exception 'NOW_CONFLICT' using errcode='23505'; end if;
          v_type_fields:=v_type_fields||jsonb_build_object('execution_bucket','next');
          v_placement_reason:='now_occupied';
        end if;
      end if;
      insert into public.clued_memories($b$),
    ($a$    v_result:=clued_private.m1_finish_receipt(v_receipt.id,'committed',v_target_refs,v_base_versions,$a$,
     $b$    if p_place_new_task and v_operation='create' and v_record_type='task' then
      update public.clued_audit_receipts
        set metadata=metadata||jsonb_build_object('task_create_placement',jsonb_strip_nulls(jsonb_build_object(
          'applied_execution_bucket',v_record.type_fields->>'execution_bucket',
          'placement_reason',v_placement_reason)))
        where id=v_receipt.id;
    end if;
    v_result:=clued_private.m1_finish_receipt(v_receipt.id,'committed',v_target_refs,v_base_versions,$b$)
  ) as changes(anchor,replacement) loop
    if array_length(string_to_array(body,change.anchor),1) is distinct from 2 then
      raise exception 'task_create_placement_core_definition_mismatch: %',left(change.anchor,80);
    end if;
    body:=replace(body,change.anchor,change.replacement);
  end loop;
  execute body;
end $migration$;

create or replace function clued_private.record_mutation_core(
  p_user_id uuid,p_binding_id uuid,p_input jsonb,p_received_payload_hash text
) returns jsonb language sql security definer set search_path='' as $$
  select clued_private.record_mutation_core(
    p_user_id,p_binding_id,p_input,p_received_payload_hash,false)
$$;

-- Only the two ordinary M1 entries enable placement. The existing four-argument
-- guard stays strict for internal calls, including native candidate promotion.
do $migration$
declare body text; target regprocedure; anchor text; replacement text;
begin
  target:='clued_private.record_mutation_with_terminal_guard(uuid,uuid,jsonb,text)'::regprocedure;
  body:=pg_get_functiondef(target);
  anchor:='p_received_payload_hash text)';
  if array_length(string_to_array(body,anchor),1) is distinct from 2 then
    raise exception 'task_create_placement_guard_signature_mismatch';
  end if;
  body:=replace(body,anchor,'p_received_payload_hash text, p_place_new_task boolean)');
  anchor:='p_user_id,p_binding_id,p_input,p_received_payload_hash);';
  if array_length(string_to_array(body,anchor),1) is distinct from 2 then
    raise exception 'task_create_placement_guard_definition_mismatch';
  end if;
  execute replace(body,anchor,'p_user_id,p_binding_id,p_input,p_received_payload_hash,p_place_new_task);');

  for target,anchor,replacement in select * from (values
    ('public.clued_record_mutate(text,jsonb)'::regprocedure,
     $a$'operation','record_mutation','payload',p_input)));$a$,
     $b$'operation','record_mutation','payload',p_input)),true);$b$),
    ('public.clued_user_record_mutate(jsonb,text)'::regprocedure,
     'v_owner,null,p_input,p_received_payload_hash);',
     'v_owner,null,p_input,p_received_payload_hash,true);')
  ) as changes(target,anchor,replacement) loop
    body:=pg_get_functiondef(target);
    if array_length(string_to_array(body,anchor),1) is distinct from 2 then
      raise exception 'task_create_placement_entry_definition_mismatch: %',target;
    end if;
    execute replace(body,anchor,replacement);
  end loop;
end $migration$;

create or replace function clued_private.record_mutation_with_terminal_guard(
  p_user_id uuid,p_binding_id uuid,p_input jsonb,p_received_payload_hash text
) returns jsonb language sql security definer set search_path='' as $$
  select clued_private.record_mutation_with_terminal_guard(
    p_user_id,p_binding_id,p_input,p_received_payload_hash,false)
$$;

revoke all on function clued_private.record_mutation_core(uuid,uuid,jsonb,text,boolean),
  clued_private.record_mutation_with_terminal_guard(uuid,uuid,jsonb,text,boolean)
  from public,anon,authenticated,service_role,clued_worker_gateway;
