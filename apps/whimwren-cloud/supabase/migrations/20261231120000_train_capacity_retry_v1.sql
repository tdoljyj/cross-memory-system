-- Executor capacity on the train's lease paths is a retryable reply, not an exception (Task 674630b7, item 1).
-- ci_train_batch_command_v2 (batch_reserve, batch_acquire) and ci_train_command_v2 (head_acquire, queue_acquire,
-- queue_action_acquire) raised CI_NODE_CAPACITY_UNAVAILABLE (55000) when the node already held a lease. PostgREST
-- answers that with HTTP 500, so a whole hosted train tick failed with hosted_train_rpc_500.
--
-- The reply is {status:'rejected', error_code:'ci_head_lease_held', reason:'CI_NODE_CAPACITY_UNAVAILABLE',
-- retryable:true, ci_retry_after}. error_code is the one the train already treats as "wait"; reason says why;
-- ci_retry_after is when the last of the leases in the way expires. No batchId: there is no batch to take over.
-- Nothing is written before either check. ci_job_lease_v1 (node job leases, not the train) is unchanged.
set local lock_timeout='5s';

-- Each anchor must occur exactly once in the current body, or the file stops.
create function whimwren_private.ci_train_capacity_patch_v1(signature regprocedure,anchor text,replacement text) returns void
language plpgsql set search_path='' as $$
declare body text:=replace(pg_catalog.pg_get_functiondef(signature),E'\r\n',E'\n');
begin
  anchor:=replace(anchor,E'\r\n',E'\n');
  if (length(body)-length(replace(body,anchor,'')))<>length(anchor) then
    raise exception 'ci_train_capacity_patch_anchor_mismatch: %',signature; end if;
  execute replace(body,anchor,replacement);
end $$;

select whimwren_private.ci_train_capacity_patch_v1(
  'whimwren_private.ci_train_batch_command_v2(whimwren_private.ci_nodes_v1,text,bigint,text,jsonb,jsonb)',
$old$    if exists(select 1 from whimwren_private.ci_train_batches_v2 d where d.node_id=n.node_id and d.batch_id<>k
        and d.state not in ('completed','invalidated') and d.expires_at>t)
      or exists(select 1 from whimwren_private.ci_train_work_v2 w where w.node_id=n.node_id and w.state='leased' and w.expires_at>t)
      or exists(select 1 from whimwren_private.ci_job_leases_v1 l where l.holder_node_id=n.node_id and l.state='current' and l.expires_at>t)
      then raise exception 'CI_NODE_CAPACITY_UNAVAILABLE' using errcode='55000'; end if;$old$,
$new$    declare held_until timestamptz;
    begin
      select max(x.expires_at) into held_until from (
        select d.expires_at from whimwren_private.ci_train_batches_v2 d where d.node_id=n.node_id and d.batch_id<>k
          and d.state not in ('completed','invalidated') and d.expires_at>t
        union all
        select w.expires_at from whimwren_private.ci_train_work_v2 w where w.node_id=n.node_id and w.state='leased' and w.expires_at>t
        union all
        select l.expires_at from whimwren_private.ci_job_leases_v1 l where l.holder_node_id=n.node_id and l.state='current' and l.expires_at>t
      ) x;
      if held_until is not null then
        return whimwren_private.ci_train_reject_v2('ci_head_lease_held')||jsonb_build_object(
          'reason','CI_NODE_CAPACITY_UNAVAILABLE','retryable',true,'ci_retry_after',held_until);
      end if;
    end;$new$);

select whimwren_private.ci_train_capacity_patch_v1(
  'whimwren_private.ci_train_command_v2(whimwren_private.ci_nodes_v1,text,jsonb)',
$old$    if exists(select 1 from whimwren_private.ci_train_work_v2 q where q.node_id=n.node_id and q.work_key<>k
        and q.state='leased' and q.expires_at>t)
      or exists(select 1 from whimwren_private.ci_train_batches_v2 q where q.node_id=n.node_id
        and q.state not in ('completed','invalidated') and q.expires_at>t)
      or exists(select 1 from whimwren_private.ci_job_leases_v1 q where q.holder_node_id=n.node_id
        and q.state='current' and q.expires_at>t)
      or exists(select 1 from whimwren_private.ci_job_leases_v1 q
        join whimwren_private.ci_jobs_v1 j on j.job_id=q.job_id and j.current_generation=q.generation
        where j.user_id=n.user_id and j.project_id=n.project_id and j.repository_id=repo_id and j.target_branch=branch
          and j.pr_ref=repo||'#'||wanted.pr and j.head_sha=wanted.head_sha and q.state='current' and q.expires_at>t
          and j.kind in ('control','publication'))
      then raise exception 'CI_NODE_CAPACITY_UNAVAILABLE' using errcode='55000'; end if;$old$,
$new$    declare held_until timestamptz;
    begin
      select max(x.expires_at) into held_until from (
        select q.expires_at from whimwren_private.ci_train_work_v2 q where q.node_id=n.node_id and q.work_key<>k
          and q.state='leased' and q.expires_at>t
        union all
        select q.expires_at from whimwren_private.ci_train_batches_v2 q where q.node_id=n.node_id
          and q.state not in ('completed','invalidated') and q.expires_at>t
        union all
        select q.expires_at from whimwren_private.ci_job_leases_v1 q where q.holder_node_id=n.node_id
          and q.state='current' and q.expires_at>t
        union all
        select q.expires_at from whimwren_private.ci_job_leases_v1 q
          join whimwren_private.ci_jobs_v1 j on j.job_id=q.job_id and j.current_generation=q.generation
          where j.user_id=n.user_id and j.project_id=n.project_id and j.repository_id=repo_id and j.target_branch=branch
            and j.pr_ref=repo||'#'||wanted.pr and j.head_sha=wanted.head_sha and q.state='current' and q.expires_at>t
            and j.kind in ('control','publication')
      ) x;
      if held_until is not null then
        return whimwren_private.ci_train_reject_v2('ci_head_lease_held')||jsonb_build_object(
          'reason','CI_NODE_CAPACITY_UNAVAILABLE','retryable',true,'ci_retry_after',held_until);
      end if;
    end;$new$);

drop function whimwren_private.ci_train_capacity_patch_v1(regprocedure,text,text);
