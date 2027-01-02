-- Undoes 20270102200000_red_pr_rank_v1: the close-out order returns to
-- tier, score, manual, holds, age, id.
set local lock_timeout='5s';
do $patch$
declare v_def text; v_old text; v_new text; v_count integer;
begin
  v_def:=replace(pg_catalog.pg_get_functiondef('whimwren_private.priority_order_v1(uuid,text)'::regprocedure),E'\r\n',E'\n');

  v_old:=E'      exists(select 1 from whimwren_private.red_pr_states_v1 rp where rp.task_id=o.id) as red,
';
  v_count:=(length(v_def)-length(replace(v_def,v_old,'')))/length(v_old);
  if v_count<>1 then raise exception 'red_pr_rank_rollback_anchor_1 (%)',v_count; end if;
  v_def:=replace(v_def,v_old,'');

  v_old:=E'      q.close_out desc,q.best_tier,q.score desc,(q.close_out and q.red) desc,q.manual desc,(q.holds_n>0) desc,q.created_at,q.id) as position
';
  v_new:=E'      q.close_out desc,q.best_tier,q.score desc,q.manual desc,(q.holds_n>0) desc,q.created_at,q.id) as position
';
  v_count:=(length(v_def)-length(replace(v_def,v_old,'')))/length(v_old);
  if v_count<>1 then raise exception 'red_pr_rank_rollback_anchor_2 (%)',v_count; end if;
  execute replace(v_def,v_old,v_new);
end $patch$;
notify pgrst,'reload schema';
