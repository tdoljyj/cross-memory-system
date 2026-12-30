-- Task 9a248591 item b: a holder who never authorized any head must not release a claim as completed
-- citing an open pull request as evidence (2026-12-26, PR #2103: release succeeded, admission then
-- rejected the PR as pr_task_binding_unbound, burning a round).
--
-- work_claim_release_pr_open_v1 (20261126085000) only refuses when this claim served an open PR
-- (authorized naming it, or admitted for it). A claim that never authorized anything serves nothing,
-- and no PR-task binding exists yet, so the old check cannot see the PR at all. The only place the
-- PR is named is the release call's evidence_ref, so this guard reads it there.
--
-- Refuse with work_claim_release_pr_unauthorized when all hold:
--   * outcome is completed (abandoned/draining are dropping the work; they stay possible);
--   * evidence_ref names a pull request (#<n>, <owner>/<repo>#<n>, or .../pull/<n>);
--   * this claim has no unrevoked head authorization (with or without a PR ref) and no CI admission;
--   * no binding for that PR number on this Task says it already merged or closed
--     (status unknown to the service counts as open: the holder can authorize, or cite the merge commit);
--   * the existing exceptions do not apply: another live claim of the Task, or under two hours to the
--     hard deadline.
-- A refused release writes nothing. The worker adds the copyable next step (authorize_head with the
-- PR number, wait for admission and merge, then release).

create function whimwren_private.work_claim_evidence_pr_number_v1(p_evidence text)
returns integer language sql immutable set search_path='' as $$
  select nullif((regexp_match(coalesce(p_evidence,''),
    '(?:/pull/|#)([0-9]{1,9})(?:[^0-9]|$)'))[1],'')::integer
$$;

create function whimwren_private.work_claim_release_pr_unauthorized_v1(
  c whimwren_private.work_claims_v1,p_outcome text,p_evidence text,p_now timestamptz)
returns boolean language sql stable set search_path='' as $$
  select p_outcome='completed'
    and whimwren_private.work_claim_evidence_pr_number_v1(p_evidence) is not null
    and c.hard_deadline_at-p_now>=interval '2 hours'
    and not exists(select 1 from whimwren_private.work_claim_head_authorizations_v1 a
      where a.user_id=c.user_id and a.claim_id=c.claim_id and a.revoked_at is null)
    and not exists(select 1 from whimwren_private.work_claim_execution_admissions_v1 e
      where e.user_id=c.user_id and e.claim_id=c.claim_id)
    and not exists(select 1 from whimwren_private.work_claim_pr_task_bindings_v1 t
      where t.user_id=c.user_id and t.task_id=c.task_id
        and t.pr_number=whimwren_private.work_claim_evidence_pr_number_v1(p_evidence)
        and not whimwren_private.work_claim_pr_binding_open_v1(t.status))
    and not exists(select 1 from whimwren_private.work_claims_v1 w
      where w.user_id=c.user_id and w.task_id=c.task_id and w.claim_id<>c.claim_id
        and w.status='ACTIVE' and w.expires_at>p_now)
$$;

revoke all on function whimwren_private.work_claim_evidence_pr_number_v1(text),
  whimwren_private.work_claim_release_pr_unauthorized_v1(whimwren_private.work_claims_v1,text,text,timestamptz)
  from public,anon,authenticated,service_role,clued_worker_gateway;

do $release_pr_unauthorized$
declare
  definition text;
  anchor constant text := $a$  if whimwren_private.work_claim_release_pr_open_v1(c,v_now) then$a$;
  replacement constant text := $r$  if whimwren_private.work_claim_release_pr_unauthorized_v1(c,v_outcome,p_input->>'evidence_ref',v_now) then
    return whimwren_private.work_claim_rejected('work_claim_release_pr_unauthorized',
      jsonb_build_object('evidence_pr_number',
          whimwren_private.work_claim_evidence_pr_number_v1(p_input->>'evidence_ref'),
        'open_prs',whimwren_private.work_claim_open_prs_v1(c),
        'claim',whimwren_private.work_claim_view(c))); end if;
  if whimwren_private.work_claim_release_pr_open_v1(c,v_now) then$r$;
begin
  select pg_catalog.pg_get_functiondef(p.oid) into definition from pg_catalog.pg_proc p
    where p.oid='public.whimwren_work_release_v1(text,jsonb)'::regprocedure
      and p.proconfig=array['search_path=""']
      and pg_catalog.pg_get_userbyid(p.proowner)='postgres';
  if definition is null
    or length(definition)-length(replace(definition,anchor,'')) <> length(anchor) then
    raise exception 'work_claim_release_pr_unauthorized_source_changed' using errcode='22023';
  end if;
  execute replace(definition,anchor,replacement);
  if position('work_claim_release_pr_unauthorized_v1(' in
      (select p.prosrc from pg_catalog.pg_proc p
        where p.oid='public.whimwren_work_release_v1(text,jsonb)'::regprocedure))=0 then
    raise exception 'work_claim_release_pr_unauthorized_not_applied' using errcode='22023';
  end if;
end $release_pr_unauthorized$;

notify pgrst,'reload schema';
