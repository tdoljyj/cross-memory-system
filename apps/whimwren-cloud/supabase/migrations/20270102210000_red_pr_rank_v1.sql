-- Red PR ranks ahead of green inside the close-out class (task 626d03ba, plan
-- v1.1 §8/§9 step 1b): two tasks of the same tier and score that both sit in
-- the close-out class, the one whose PR is red (whimwren_private.red_pr_states_v1
-- holds its row) is dispatched first. Outside the close-out class the order is
-- untouched; before the one order went live nothing changed either.

set local lock_timeout='5s';

do $patch$
declare v_def text; v_old text; v_new text; v_count integer;
begin
  v_def:=replace(pg_catalog.pg_get_functiondef('whimwren_private.priority_order_v1(uuid,text)'::regprocedure),E'\r\n',E'\n');

  v_old:=E'      (o.segment=2 and o.state=''todo'' and o.kind in (''fix_pr'',''close_out'')) is true as close_out,
';
  v_new:=E'      (o.segment=2 and o.state=''todo'' and o.kind in (''fix_pr'',''close_out'')) is true as close_out,
      exists(select 1 from whimwren_private.red_pr_states_v1 rp where rp.task_id=o.id) as red,
';
  v_count:=(length(v_def)-length(replace(v_def,v_old,'')))/length(v_old);
  if v_count<>1 then raise exception 'red_pr_rank_patch_anchor_1 (%)',v_count; end if;
  v_def:=replace(v_def,v_old,v_new);

  v_old:=E'      q.close_out desc,q.best_tier,q.score desc,q.manual desc,(q.holds_n>0) desc,q.created_at,q.id) as position
';
  v_new:=E'      q.close_out desc,q.best_tier,q.score desc,(q.close_out and q.red) desc,q.manual desc,(q.holds_n>0) desc,q.created_at,q.id) as position
';
  v_count:=(length(v_def)-length(replace(v_def,v_old,'')))/length(v_old);
  if v_count<>1 then raise exception 'red_pr_rank_patch_anchor_2 (%)',v_count; end if;
  execute replace(v_def,v_old,v_new);
end $patch$;
notify pgrst,'reload schema';
