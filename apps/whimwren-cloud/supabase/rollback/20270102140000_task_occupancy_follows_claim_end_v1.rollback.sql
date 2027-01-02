-- Returns to the previous behaviour. Occupancies already brought back keep their earlier end.
drop trigger task_occupancy_follows_claim_end on whimwren_private.work_claims_v1;
drop function whimwren_private.task_occupancy_claim_end_v1();
do $do$
declare
  v_old constant text:=$a$'owner',case when l.label is null then null else jsonb_build_object('label',l.label) end,$a$;
  v_new constant text:=$r$'owner',case when l.label is not null then jsonb_build_object('label',l.label) else (
            select jsonb_build_object('label',pg_catalog.string_agg(coalesce(h.holder_label,h.holder_session_title,
              h.holder_client,'某个会话'),'、' order by h.issued_at,h.id)||'（占着，还没认领）')
            from whimwren_private.task_occupancies_live_v1(v_owner) h where h.task_id=r.id having count(*)>0) end,$r$;
  v_def text:=pg_catalog.pg_get_functiondef('public.whimwren_project_board_v1(jsonb)'::regprocedure);
begin
  if pg_catalog.strpos(v_def,v_new)=0 then raise exception 'project board owner expression not found'; end if;
  execute pg_catalog.replace(v_def,v_new,v_old);
end $do$;
notify pgrst,'reload schema';
