-- Unpausing a task on the Owner's word (Decision 651d1322). An Agent connection that takes a pause off a task sends the
-- Owner's exact words in the same write; they stay on the task and the board page shows them. The server cannot tell
-- whether the words were said: the Agent contract says when an Agent may send this.
create function whimwren_private.unpause_patch_v1(p_function regprocedure,p_anchors text[],p_news text[])
returns void language plpgsql set search_path='' as $$
declare v_def text; v_count integer; i integer;
begin
  v_def:=replace(pg_catalog.pg_get_functiondef(p_function),E'\r\n',E'\n');
  for i in 1..array_length(p_anchors,1) loop
    v_count:=(length(v_def)-length(replace(v_def,replace(p_anchors[i],E'\r\n',E'\n'),'')))/length(replace(p_anchors[i],E'\r\n',E'\n'));
    if v_count<>1 then raise exception 'step3c: % anchor % (%)',p_function,i,v_count; end if;
    v_def:=replace(v_def,replace(p_anchors[i],E'\r\n',E'\n'),replace(p_news[i],E'\r\n',E'\n'));
  end loop;
  execute v_def;
end $$;

select whimwren_private.unpause_patch_v1(
  'whimwren_private.task_board_write_check_v1(uuid,uuid,jsonb)',
  array[$a$  if v_new_pause is distinct from v_old_pause and coalesce(p_input->>'authority','')<>'user_explicit' then
    return jsonb_build_object('status','rejected','error_code','board_pause_owner_only',
      'next_step','Only the Owner pauses or unpauses a task: nothing was written.');
  end if;$a$],
  array[$r$  if v_new_pause is distinct from v_old_pause and coalesce(p_input->>'authority','')<>'user_explicit' then
    return jsonb_build_object('status','rejected','error_code','board_pause_owner_only',
      'next_step','A task is paused or unpaused only when the Owner says so: nothing was written. When the Owner tells you to unpause it, send authority user_explicit, user_confirmed true, board_pause null and board_unpause {"words": their exact words}.');
  end if;
  declare
    v_words jsonb:=nullif(v_fields->'board_unpause','null'::jsonb);
    v_old_words jsonb:=nullif(v_task.type_fields->'board_unpause','null'::jsonb);
    v_unpausing boolean:=v_old_pause is not null and v_new_pause is null;
    -- What the task will carry after this write, so that removing the words counts as a change.
    v_new_words jsonb:=case
      when not coalesce(p_input->'mutation' ? 'type_fields',false) then nullif(v_task.type_fields->'board_unpause','null'::jsonb)
      when p_input->>'field_mode'='replace' or v_fields ? 'board_unpause' then nullif(v_fields->'board_unpause','null'::jsonb)
      else nullif(v_task.type_fields->'board_unpause','null'::jsonb) end;
  begin
    if v_words is not null and (jsonb_typeof(v_words)<>'object' or jsonb_typeof(v_words->'words') is distinct from 'string'
        or v_words->>'words' ~ '^\s*$' or v_words-'words'<>'{}'::jsonb) then
      return jsonb_build_object('status','rejected','error_code','board_field_invalid',
        'fields',jsonb_build_array('board_unpause'),'next_step','board_unpause is {"words": text}.');
    end if;
    -- The Owner's own session needs no quotation of the Owner.
    if p_binding_id is not null then
      if v_unpausing and v_words is null then
        return jsonb_build_object('status','rejected','error_code','board_unpause_words_required',
          'next_step','The task is still paused. Unpause it only when the Owner has told you to in this conversation, and send board_unpause {"words": their exact words} in the same write.');
      end if;
      if not v_unpausing and v_new_words is distinct from v_old_words then
        return jsonb_build_object('status','rejected','error_code','board_unpause_not_unpausing',
          'next_step','Nothing was written: board_unpause is written only by the write that unpauses the task. Leave it as it is, or with field_mode replace send it back unchanged.');
      end if;
    end if;
  end;$r$]);

-- A new pause drops the words of the earlier unpause: they never serve or describe a later one.
create function whimwren_private.board_pause_words_v1() returns trigger language plpgsql set search_path='' as $$
begin
  if new.record_type='task' and jsonb_typeof(new.type_fields->'board_pause')='object'
    and (tg_op='INSERT' or jsonb_typeof(old.type_fields->'board_pause') is distinct from 'object') then
    new.type_fields:=new.type_fields-'board_unpause';
  end if;
  return new;
end $$;
revoke all on function whimwren_private.board_pause_words_v1() from public,anon,authenticated,service_role;
create trigger board_pause_words_v1 before insert or update on public.whimwren_memories
  for each row execute function whimwren_private.board_pause_words_v1();

-- The board page shows why a task is paused, and after it is unpaused the words that did it.
select whimwren_private.unpause_patch_v1(
  'public.whimwren_project_board_v1(jsonb)',
  array[$a$'owner_waiting',w.task_id is not null) order by r.position)$a$],
  array[$r$'owner_waiting',w.task_id is not null)
          || (select jsonb_strip_nulls(jsonb_build_object('pause_note',m.type_fields->'board_pause'->>'note',
              'unpause_words',case when jsonb_typeof(m.type_fields->'board_pause') is distinct from 'object'
                then m.type_fields->'board_unpause'->>'words' end))
            from public.whimwren_memories m where m.id=r.id and m.user_id=v_owner) order by r.position)$r$]);

-- The sections view lists them apart from the columns: every paused task, and open tasks that were unpaused.
select whimwren_private.unpause_patch_v1(
  'public.whimwren_project_board_v1(jsonb)',
  array[$a$'view',coalesce(v_view,'generic'),'columns',v_columns)$a$],
  array[$r$'view',coalesce(v_view,'generic'),'columns',v_columns,'pauses',coalesce((
      select jsonb_agg(jsonb_strip_nulls(jsonb_build_object('id',p.id,'title',p.title,'pause_note',p.note,
          'unpause_words',p.words)) order by p.note is null,p.updated_at desc,p.id)
      from (select t.id,t.title,t.updated_at,m.type_fields->'board_pause'->>'note' as note,
          case when jsonb_typeof(m.type_fields->'board_pause') is distinct from 'object'
            then m.type_fields->'board_unpause'->>'words' end as words
        from whimwren_private.project_board_tasks_v1(v_owner,array[v_project.id]) t
        join public.whimwren_memories m on m.id=t.id and m.user_id=v_owner
        where jsonb_typeof(m.type_fields->'board_pause')='object'
          or (t.column_key<>'completed' and m.type_fields->'board_unpause' ? 'words')) p),'[]'::jsonb))$r$]);

drop function whimwren_private.unpause_patch_v1(regprocedure,text[],text[]);
notify pgrst,'reload schema';
