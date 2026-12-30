-- 503ec706: a pull request that CI has not reported on no longer keeps a task in "merging" for ever. Authorizing a
-- head writes the pull request number down as 'unknown' without asking GitHub, and only a report about that pull request
-- ends the state, so a wrong number never ends. The board now counts an 'unknown' pull request only while the task has a
-- live claim; an 'active' one still outlives its claim. Only this reading changes: the bindings, the rule that closes
-- tasks and the merge queue are as before.
set local lock_timeout='5s';

do $migration$
declare
  v_source text;
  v_old constant text:='where p.user_id=p_owner and whimwren_private.work_claim_pr_binding_open_v1(p.status)';
  v_new constant text:='where p.user_id=p_owner and whimwren_private.work_claim_pr_binding_open_v1(p.status)
      -- ''unknown'' is a number that a claim named and CI has not reported on: a wrong number, or a real pull request
      -- that has not reached the merge queue. Without that claim nothing here tells them apart.
      and (p.status<>''unknown'' or exists(select 1 from live l where l.task_id=p.task_id))';
begin
  v_source:=pg_catalog.pg_get_functiondef('whimwren_private.board_read_v1(uuid,uuid,jsonb)'::regprocedure);
  if (length(v_source)-length(replace(v_source,v_old,'')))<>length(v_old) then
    raise exception 'board_read_v1: open pull request anchor not found exactly once';
  end if;
  execute replace(v_source,v_old,v_new);
end $migration$;
