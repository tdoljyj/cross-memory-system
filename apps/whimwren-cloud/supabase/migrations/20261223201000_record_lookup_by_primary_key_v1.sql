-- Four functions found a record with m.id::text=lower(<ref>), which cannot use
-- the primary key and reads the user's rows until one matches. Compare the uuid
-- itself. Where the input may not be a uuid, CASE yields null for it, so it
-- still matches nothing. Only the id comparison is replaced in the current body;
-- owner, grants, security definer, search_path and every other condition stay.
do $migration$
declare
  item record; body text; found_count integer;
  uuid_pattern constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
begin
  for item in select * from (values
    ('whimwren_private.k_cont_visible_target_refs_v1(uuid,uuid,text,jsonb)'::regprocedure,
      'm.id', $v$ref->>'id'$v$),
    ('whimwren_private.k_cont_visible_target_refs_v1(uuid,uuid,text,jsonb)'::regprocedure,
      'm.id', $v$r->>'id'$v$),
    ('whimwren_private.k_cont_visible_target_refs_v1(uuid,uuid,text,jsonb)'::regprocedure,
      'e.id', $v$ref->>'id'$v$),
    ('whimwren_private.task_dependency_error_v1(uuid,uuid,uuid,jsonb)'::regprocedure,
      'm.id', $v$v_entry#>>'{}'$v$),
    ('whimwren_private.currentness_vector(uuid,text,uuid)'::regprocedure,
      'm.id', 'v_dep.target_id'),
    -- work_claim_task has already rejected anything but a uuid.
    ('whimwren_private.work_claim_task(uuid,text,text)'::regprocedure,
      'm.id', 'p_task_id')
  ) as t(target, column_name, input)
  loop
    body := pg_get_functiondef(item.target);
    declare
      old_text text := item.column_name || '::text=lower(' || item.input || ')';
      new_text text := case when item.input = 'p_task_id' then item.column_name || '=p_task_id::uuid'
        else format('%s=(case when (%s) ~* %L then (%s)::uuid end)',
          item.column_name, item.input, uuid_pattern, item.input) end;
    begin
      found_count := (length(body) - length(replace(body, old_text, ''))) / length(old_text);
      if found_count <> 1 then
        raise exception 'record_lookup_definition_mismatch: % % found %', item.target, old_text, found_count;
      end if;
      execute replace(body, old_text, new_text);
    end;
  end loop;
end $migration$;
