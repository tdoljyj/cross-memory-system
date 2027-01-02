-- Undoes 20270102220000_priority_switch_v1: the order goes off and what the switch wrote is taken back.
-- Run it before the rollbacks of the earlier priority steps.
set local lock_timeout='5s';

do $off$
declare
  v_owner uuid; t record; v_tf jsonb; v_fields jsonb; v_field text;
begin
  if not whimwren_private.priority_merge_live_v1() then raise exception 'priority_merge_not_live'; end if;
  for v_owner in select distinct m.user_id from public.whimwren_memories m where m.record_type='task' order by 1 loop
    perform whimwren_private.currentness_user_lock(v_owner);
  end loop;
  update whimwren_private.priority_merge_flag_v1 set live=false,switched_at=null;

  -- Only what still stands as the switch left it is taken back; a value changed since then stays.
  perform pg_catalog.set_config('whimwren.priority_system','on',true);
  for t in select l.ref,l.detail from whimwren_private.priority_switch_log_v1 l where l.kind='task' order by l.ref loop
    select coalesce(m.type_fields,'{}'::jsonb) into v_tf from public.whimwren_memories m where m.id=t.ref for update;
    if not found then continue; end if;
    v_fields:=v_tf;
    foreach v_field in array array['board_lane','board_level'] loop
      if t.detail->'added' ? v_field and exists(select 1 from whimwren_private.priority_source_v1 s
        where s.task_id=t.ref and s.field=v_field and s.source='server_default' and s.used=0 and s.value=v_tf->>v_field) then
        v_fields:=v_fields-v_field;
      end if;
      if t.detail->'sourced' ? v_field then
        delete from whimwren_private.priority_source_v1 s where s.task_id=t.ref and s.field=v_field
          and s.source in ('server_default','agent_create','migrated') and s.used=0 and s.value=v_tf->>v_field;
      end if;
    end loop;
    if v_fields<>v_tf then perform whimwren_private.priority_write_fields_v1(t.ref,v_fields,null); end if;
  end loop;
  perform pg_catalog.set_config('whimwren.priority_system','',true);

  update whimwren_private.project_boards_v1 x set board_state='read_only',content_version=x.content_version+1,
    updated_at=pg_catalog.clock_timestamp()
    from whimwren_private.priority_switch_log_v1 l
    where l.kind='board' and x.project_id=l.ref and x.user_id=l.user_id and x.board_state='open';

  delete from whimwren_private.project_board_rule_v1 r using whimwren_private.priority_switch_log_v1 l
    where l.kind='rule' and r.project_id=l.ref and r.ordering='rows' and r.dispatch_unplaced
      and r.default_columns='{"later":{"dispatched":false}}'::jsonb;

  perform count(whimwren_private.mtpe_sync_record(m.id)) from public.whimwren_memories m
    where m.record_type='task' and whimwren_private.task_lifecycle_v1(m.lifecycle_status,m.status)='active';
end $off$;

drop function whimwren_private.priority_switch_on_v1();
drop table whimwren_private.priority_switch_log_v1;
