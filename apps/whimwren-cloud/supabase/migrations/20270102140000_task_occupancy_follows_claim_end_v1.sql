-- A claim carries its session's occupancy forward (up to the 24 h a pull request pins), and nothing brought the
-- occupancy back when the claim ended or its lease was shortened: a session that had handed over kept the Task until
-- that instant. From now on the occupancy comes back with the claim, never below the ordinary 2 hours from now.
create function whimwren_private.task_occupancy_claim_end_v1() returns trigger
language plpgsql security definer set search_path='' as $$
declare v_live boolean;
begin
  begin
    v_live:=new.status in ('ACTIVE','DRAINING') and new.expires_at>pg_catalog.clock_timestamp();
    if v_live and new.expires_at>=old.expires_at then return null; end if;
    -- Both holders: a move that shortens the lease has already carried the far instant to the new one. Each occupancy
    -- keeps what the live claims of its own session still carry, this one included (a session may hold copies).
    update whimwren_private.task_occupancies_v1 o set expires_at=least(o.expires_at,greatest(
        pg_catalog.clock_timestamp()+interval '7200 seconds',
        case when v_live and o.binding_id=new.holder_binding_id
          and o.session_ref=coalesce(new.holder_session_ref,old.holder_session_ref) then new.expires_at end,
        (select pg_catalog.max(c.expires_at) from whimwren_private.work_claims_v1 c
          where c.user_id=o.user_id and c.task_id=o.task_id and c.claim_id<>old.claim_id
            and c.holder_binding_id=o.binding_id and c.holder_session_ref=o.session_ref
            and c.status in ('ACTIVE','DRAINING') and c.expires_at>pg_catalog.clock_timestamp())))
      where o.user_id=old.user_id and o.task_id=old.task_id and o.ended_at is null
        and ((o.binding_id=old.holder_binding_id and o.session_ref=old.holder_session_ref)
          or (o.binding_id=new.holder_binding_id
            and o.session_ref=coalesce(new.holder_session_ref,old.holder_session_ref)));
  exception when others then
    raise warning 'task occupancy did not follow the end of the claim: %',sqlerrm;
  end;
  return null;
end $$;
revoke all on function whimwren_private.task_occupancy_claim_end_v1() from public,anon,authenticated,service_role;
create trigger task_occupancy_follows_claim_end
  after update of status,expires_at on whimwren_private.work_claims_v1
  for each row execute function whimwren_private.task_occupancy_claim_end_v1();

-- The occupancies already left behind.
update whimwren_private.task_occupancies_v1 o set expires_at=pg_catalog.clock_timestamp()+interval '7200 seconds'
  where o.ended_at is null and o.expires_at>pg_catalog.clock_timestamp()+interval '7200 seconds'
    and not exists(select 1 from whimwren_private.work_claims_v1 c where c.user_id=o.user_id and c.task_id=o.task_id
      and c.holder_binding_id=o.binding_id and c.holder_session_ref=o.session_ref
      and c.status in ('ACTIVE','DRAINING') and c.expires_at>pg_catalog.clock_timestamp());

-- The board page names who occupies a Task that has no live claim.
do $do$
declare
  v_old constant text:=$a$'owner',case when l.label is null then null else jsonb_build_object('label',l.label) end,$a$;
  v_new constant text:=$r$'owner',case when l.label is not null then jsonb_build_object('label',l.label) else (
            select jsonb_build_object('label',pg_catalog.string_agg(coalesce(h.holder_label,h.holder_session_title,
              h.holder_client,'某个会话'),'、' order by h.issued_at,h.id)||'（占着，还没认领）')
            from whimwren_private.task_occupancies_live_v1(v_owner) h where h.task_id=r.id having count(*)>0) end,$r$;
  v_def text:=pg_catalog.pg_get_functiondef('public.whimwren_project_board_v1(jsonb)'::regprocedure);
begin
  if pg_catalog.strpos(v_def,v_old)=0 then raise exception 'project board owner expression not found'; end if;
  execute pg_catalog.replace(v_def,v_old,v_new);
end $do$;
notify pgrst,'reload schema';
