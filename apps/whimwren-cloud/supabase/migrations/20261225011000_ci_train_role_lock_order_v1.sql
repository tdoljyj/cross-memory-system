-- One lock order for train commands (Task 5a93b325): the account's work-claim
-- lock, the ci-admission role lock (exclusive), the pool lock, the node row.
-- With a sealed fleet the duty check takes the role lock shared. A hosted train
-- command then waited for the pool and asked for the same role lock exclusive,
-- while an admission check held it shared and waited for the pool: 40P01, at
-- least 12 times in production within 13 hours.
-- The hosted entry now takes the exclusive lock before the duty check, and the
-- account lock before that for the actions that reach it later. Reads that run
-- every few seconds do not take the account lock, which every record write needs.
do $migration$
declare
  body text := replace(pg_catalog.pg_get_functiondef('whimwren_private.ci_train_executor_command_v1(text,jsonb)'::regprocedure),E'\r\n',E'\n');
  old_text constant text := $o$  if not whimwren_private.ci_train_executor_binding_v1(u,b.id) then$o$;
  new_text constant text := $n$  -- Lock order: account, role (exclusive), pool, node row.
  if p_input#>>'{command,action}' in ('claim_adopt','batch_cleanup','queue_action_acquire','merge_slot_return',
    'claim_lease_extend','work_release') then
    perform whimwren_private.work_claim_lock(u);
  end if;
  perform whimwren_private.fleet_role_lock_v1(u);
  if not whimwren_private.ci_train_executor_binding_v1(u,b.id) then$n$;
  found_count integer := (length(body) - length(replace(body, old_text, ''))) / length(old_text);
begin
  if found_count <> 1 then
    raise exception 'ci_train_executor_command_v1_definition_mismatch: % occurrence(s), expected 1', found_count;
  end if;
  execute replace(body, old_text, new_text);
end $migration$;

-- The signed node gateway held the pool lock before its commands asked for the
-- role lock. It already runs under the account lock, so this adds no waiting.
do $migration$
declare
  body text := replace(pg_catalog.pg_get_functiondef('public.whimwren_ci_node_command_v1(text,jsonb,jsonb,jsonb)'::regprocedure),E'\r\n',E'\n');
  item record;
  found_count integer;
begin
  for item in
    select * from (values
      ($o$    -- Every core function's lock order: the account's work-claim lock, the pool
    -- lock, then the node row.$o$,
       $n$    -- Every core function's lock order: the account's work-claim lock, the
    -- ci-admission role lock, the pool lock, then the node row.$n$),
      ($o$    perform whimwren_private.work_claim_lock(n.user_id);
    perform whimwren_private.ci_policy_v1(n.user_id,n.project_id);$o$,
       $n$    perform whimwren_private.work_claim_lock(n.user_id);
    perform whimwren_private.fleet_role_lock_v1(n.user_id);
    perform whimwren_private.ci_policy_v1(n.user_id,n.project_id);$n$)
    ) as t(old_text, new_text)
  loop
    found_count := (length(body) - length(replace(body, item.old_text, ''))) / length(item.old_text);
    if found_count <> 1 then
      raise exception 'whimwren_ci_node_command_v1_definition_mismatch: % occurrence(s), expected 1 of %', found_count, left(item.old_text, 80);
    end if;
    body := replace(body, item.old_text, item.new_text);
  end loop;
  execute body;
end $migration$;
