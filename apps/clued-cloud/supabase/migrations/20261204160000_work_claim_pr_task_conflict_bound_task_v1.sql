-- authorize_head: a pr_task_binding_conflict refusal names the Task the pull request is bound to (Clued Task b29178b1;
-- PLAN-pr-task-binding-20261204 §2 B).
--
-- Production 2026-12-04 (Beijing): PR #1373 had been bound to Task ab904530 since 11-26 (claim 59f0dbaa). At 14:00 a
-- claim on Task d4bd8faa (the board row the PR belongs to) authorized a head of #1373 with pr_number and was answered
-- {status:rejected,error_code:pr_task_binding_conflict} and nothing else; which Task holds the PR had to be found by
-- reading local receipts and the claim ledger before the claim could be released and taken again under ab904530.
--
-- The refusal is produced in one place, work_claim_authorize_head_v1 of 20261108161615 (PT343 from
-- work_claim_pr_bind_v1), and passed through unchanged by every later wrapper. This wrapper becomes the outermost one:
--   - any other answer, and every raised error, is the predecessor's own;
--   - on pr_task_binding_conflict it looks up the binding of the named PR among the caller's own user's bindings only
--     (work_claim_pr_task_bindings_v1.user_id = the caller binding's user) and the bound Task's scope (computed as in
--     20261118213000), and adds pr_ref, bound_task_id and bound_scope when the caller may read that scope;
--   - the lookup is diagnostic: if it finds nothing, the caller cannot read the scope, or it fails in any way, the
--     refusal is returned exactly as before. It never turns a refusal into an error and never another user's row.
-- Only functions change: no table and no row.

do $copy_conflict_task_authorizer$
declare definition text;
begin
  definition:=pg_catalog.pg_get_functiondef('clued_private.work_claim_authorize_head_v1(text,jsonb)'::regprocedure);
  if position('FUNCTION clued_private.work_claim_authorize_head_v1(' in definition)=0 then
    raise exception 'work_claim_authorize_head_source_unexpected';
  end if;
  execute replace(definition,'FUNCTION clued_private.work_claim_authorize_head_v1(',
    'FUNCTION clued_private.work_claim_authorize_head_before_conflict_task_v1(');
end $copy_conflict_task_authorizer$;

create or replace function clued_private.work_claim_authorize_head_v1(p_token_hash text,p_input jsonb)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare result jsonb; b public.clued_agent_bindings; repo text; number bigint;
  bound_task uuid; bound_scope text; bound_ref text;
begin
  result:=clued_private.work_claim_authorize_head_before_conflict_task_v1(p_token_hash,p_input);
  if jsonb_typeof(result) is distinct from 'object' or result->>'error_code' is distinct from 'pr_task_binding_conflict' then
    return result;
  end if;
  begin
    -- The predecessor accepted these inputs before refusing, so they are well formed (20261108161615:188-200).
    repo:=lower(p_input->>'repository');
    number:=case when p_input ? 'pr_number' then (p_input->>'pr_number')::bigint
      else split_part(p_input->>'pr_ref','#',2)::bigint end;
    b:=clued_private.resolve_binding(p_token_hash,'context:write',coalesce(p_input->>'scope','global'));
    select t.task_id,coalesce(nullif(m.canonical_scope,''),case when m.project_id is null then 'global' else 'project:'||m.project_id::text end),
        t.repo_id||'#'||t.pr_number::text
      into bound_task,bound_scope,bound_ref from clued_private.work_claim_pr_task_bindings_v1 t
      join public.clued_memories m on m.id=t.task_id and m.user_id=t.user_id
      where t.user_id=b.user_id and t.repo_id=repo and t.pr_number=number;
    if not found then return result; end if;
    -- Named only to a caller that may read the bound Task's scope; resolve_binding raises otherwise.
    perform clued_private.resolve_binding(p_token_hash,'context:read',bound_scope);
    return result||jsonb_build_object('pr_ref',bound_ref,'bound_task_id',bound_task,'bound_scope',bound_scope);
  exception when others then
    return result;
  end;
end $$;

revoke all on function
  clued_private.work_claim_authorize_head_before_conflict_task_v1(text,jsonb),
  clued_private.work_claim_authorize_head_v1(text,jsonb)
  from public,anon,authenticated,service_role,clued_worker_gateway;

notify pgrst,'reload schema';
