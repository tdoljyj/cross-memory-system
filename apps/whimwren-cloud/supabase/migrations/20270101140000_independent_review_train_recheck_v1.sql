-- Independent review gate, batch 3: the train re-checks the review verdict when it
-- reserves a batch and again before landing (Task 22c5a0ff; proposal v2, Note b7a46a91).
-- Batch 1 gave the server receipts and a status; batch 2 made admission consult it.
-- Admission is not the last word, though: a fail submitted, or a pass voided, after
-- admission went green was invisible to the train, whose member re-check
-- (ci_train_batch_members_v2, re-run by batch_reserve and by every non-exempt batch
-- command including landing_prepare and landing_send) never looked at the review state.
--
-- What this slice does, and its boundaries:
--   * Queue join records the review evidence: both join paths (hosted enqueue inside the
--     admission verify, and the node merge_queue_join settle) store the server-computed
--     {gate, verdict, receipt_seq, recorded_at} in the join row's queue_settlement.
--     Admission itself is judged by the admission script, which the server cannot replay:
--     a blocking verdict at join time can only have been satisfied on the admission side
--     (mechanical exemption, stale-receipt carry-over, or the exact-head waiver), none of
--     which the server can reproduce from what it holds (no PR file list, no git history).
--     So the member re-check blocks on change, not on the verdict alone: under an
--     effective enforce gate, a member whose current verdict is blocking
--     (failed/required/stale/unverifiable) and differs from the verdict recorded at join
--     is refused. The same blocking verdict as recorded passes, because admission already
--     answered for it. That is also the grandfathering rule: a member queued while the
--     gate was off or warn keeps its recorded verdict as its baseline when enforce turns
--     on; only a later change blocks it.
--   * A join row without recorded evidence (queued before this migration, or settled by
--     a client that sent no disposition) has no baseline to compare against. Only a
--     current failed verdict blocks it: required/stale could still be a mechanical or
--     carry-over admission the server cannot tell apart, but a standing fail is the one
--     state admission would not have waved through without a waiver, and the waiver
--     check below rescues exactly that case.
--   * The waiver is the one admission-side answer the server can verify: a non-revoked
--     repo.independent_review_waiver grant for repo:<owner>/<name>/<exact head> lifts a
--     block. With recorded evidence the grant must postdate the recording, so a waiver
--     issued for an earlier state does not silently cover a fail that arrived afterwards;
--     it is also the remedy after a block (waive, then the train may proceed). The other
--     remedies need no new door: a superseding pass, or voiding the fail back to the
--     recorded verdict, unblocks on the next command.
--   * Gate off or warn never blocks. The exempt batch commands (batch_acquire,
--     batch_release, batch_cleanup, staging_publish, landing_reconcile,
--     landing_invalidate) keep tolerating a null member check, so a blocked batch can
--     still be acquired and cleaned up; batch_reserve, batch_seal, staging and landing
--     commands refuse. The refusal keeps the existing ci_work_lease_stale code the train
--     already handles, and gains an independent_review_block detail naming the member PR,
--     the current and recorded verdicts, and the admission-style reason code.
--   * No table, no new RPC, no request or reply shape change beyond that additive detail
--     on an existing rejection. Each anchor must occur exactly once, or the file stops;
--     re-running it after it applied is a no-op.
set local lock_timeout='5s';
-- The release door may have opened a pending migration request in this transaction; fire its
-- deferred triggers before the DDL below (task 860d31b8, as in batch 1).
set constraints all immediate;

-- 1. Evidence and block helpers -----------------------------------------------------------------

-- The snapshot stored at queue join. A PR number outside the status function's integer
-- range records nothing, which the re-check then treats as a legacy row.
create or replace function whimwren_private.ci_train_review_evidence_v1(
  p_user uuid,p_claim_id uuid,p_repository text,p_pr bigint,p_head_sha text,p_base_ref text)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare v_status jsonb;
begin
  if p_pr is null or p_pr<1 or p_pr>2147483647 then return null; end if;
  v_status:=whimwren_private.work_review_status_v1(
    p_user,p_claim_id,p_repository,p_pr::integer,p_head_sha,p_base_ref);
  return jsonb_build_object('gate',v_status->>'effective_gate','verdict',v_status->>'verdict',
    'receipt_seq',v_status->'receipt_seq','recorded_at',pg_catalog.clock_timestamp());
end $$;

-- Null when the member may proceed; otherwise the block detail. The member shape was
-- already validated by ci_train_batch_members_v2; a malformed member is that function's
-- refusal to give, not this one's, so it answers null here.
create or replace function whimwren_private.ci_train_member_review_block_v1(
  p_user uuid,p_repository text,p_base_ref text,p_member jsonb,p_settlement jsonb)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare
  v_pr bigint; v_head text:=lower(coalesce(p_member->>'headSha',''));
  v_status jsonb; v_verdict text; v_recorded text; v_recorded_at timestamptz;
begin
  if coalesce(p_member->>'pr','') !~ '^[1-9][0-9]{0,9}$' or v_head !~ '^[0-9a-f]{40}$'
      or coalesce(p_member->>'claimId','') !~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' then
    return null; end if;
  v_pr:=(p_member->>'pr')::bigint;
  if v_pr>2147483647 then return null; end if;
  v_status:=whimwren_private.work_review_status_v1(
    p_user,(p_member->>'claimId')::uuid,p_repository,v_pr::integer,v_head,p_base_ref);
  if v_status->>'effective_gate' is distinct from 'enforce' then return null; end if;
  v_verdict:=v_status->>'verdict';
  if v_verdict in ('passed','conditional_pass') then return null; end if;
  v_recorded:=p_settlement->'independent_review'->>'verdict';
  if v_recorded is not null and v_recorded=v_verdict then return null; end if;
  if v_recorded is null and v_verdict<>'failed' then return null; end if;
  if coalesce(p_settlement->'independent_review'->>'recorded_at','')
      ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}[T ][0-9]{2}:[0-9]{2}:[0-9]{2}' then
    v_recorded_at:=(p_settlement->'independent_review'->>'recorded_at')::timestamptz;
  end if;
  if exists(select 1 from whimwren_private.owner_grants_v1 g
      where g.user_id=p_user and g.action='repo.independent_review_waiver'
        and g.resources=array['repo:'||lower(p_repository)||'/'||v_head]
        and g.revoked_at is null
        and (v_recorded_at is null or g.granted_at>=v_recorded_at)) then
    return null; end if;
  return jsonb_build_object('pr',v_pr,'head_sha',v_head,'verdict',v_verdict,
    'recorded_verdict',v_recorded,
    'reason',case v_verdict when 'failed' then 'independent_review_failed'
      when 'required' then 'independent_review_required'
      when 'stale' then 'independent_review_stale_head'
      else 'independent_review_unverifiable' end,
    'reviewer_label',v_status->'reviewer_label','receipt_seq',v_status->'receipt_seq',
    'reviewed_head',v_status->'reviewed_head');
end $$;

-- The first blocked member of a batch (or of a batch_reserve candidate), for the
-- rejection detail. The join-row lookup mirrors ci_train_batch_members_v2; a member
-- whose join row is gone is already refused as a stale lease and needs no detail here.
create or replace function whimwren_private.ci_train_batch_review_block_v1(
  batch whimwren_private.ci_train_batches_v2,repo text)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare member jsonb; w whimwren_private.ci_train_work_v2; v_block jsonb;
begin
  if jsonb_typeof(batch.members) is distinct from 'array' then return null; end if;
  for member in select value from jsonb_array_elements(batch.members) loop
    select * into w from whimwren_private.ci_train_work_v2 q
      where q.user_id=batch.user_id and q.project_id=batch.project_id
        and q.repository_id=batch.repository_id and q.target_branch=batch.target_branch
        and q.pr=(member->>'pr')::bigint and q.head_sha=member->>'headSha'
        and q.action='merge_queue_join' and q.state='completed'
        and q.claim_id=(member->>'claimId')::uuid and q.claim_fence=(member->>'fence')::bigint
        and q.execution_epoch=(member->>'epoch')::bigint
        and q.source_manifest_sha256=batch.source_manifest_sha256
        and q.policy_version=batch.policy_version
        and q.queue_settlement->>'disposition' is distinct from 'discard';
    if w.work_key is null then continue; end if;
    v_block:=whimwren_private.ci_train_member_review_block_v1(
      batch.user_id,repo,batch.target_branch,member,w.queue_settlement);
    if v_block is not null then return v_block; end if;
  end loop;
  return null;
end $$;

revoke all on function
  whimwren_private.ci_train_review_evidence_v1(uuid,uuid,text,bigint,text,text),
  whimwren_private.ci_train_member_review_block_v1(uuid,text,text,jsonb,jsonb),
  whimwren_private.ci_train_batch_review_block_v1(whimwren_private.ci_train_batches_v2,text)
  from public,anon,authenticated,service_role,clued_worker_gateway;
do $gateway_acl$ begin
  if exists(select 1 from pg_catalog.pg_roles where rolname='whimwren_worker_gateway') then
    revoke all on function
      whimwren_private.ci_train_review_evidence_v1(uuid,uuid,text,bigint,text,text),
      whimwren_private.ci_train_member_review_block_v1(uuid,text,text,jsonb,jsonb),
      whimwren_private.ci_train_batch_review_block_v1(whimwren_private.ci_train_batches_v2,text)
      from whimwren_worker_gateway;
  end if;
end $gateway_acl$;

-- 2. Anchored patches ---------------------------------------------------------------------------

create function whimwren_private.ci_train_review_patch_v1(
  signature regprocedure,anchor text,replacement text) returns void
language plpgsql set search_path='' as $$
declare body text:=replace(pg_catalog.pg_get_functiondef(signature),E'\r\n',E'\n');
begin
  anchor:=replace(anchor,E'\r\n',E'\n');
  replacement:=replace(replacement,E'\r\n',E'\n');
  -- Already applied (the replacement is in place exactly once): re-running is a no-op.
  if (length(body)-length(replace(body,replacement,'')))=length(replacement) then return; end if;
  if (length(body)-length(replace(body,anchor,'')))<>length(anchor) then
    raise exception 'ci_train_review_patch_anchor_mismatch: % / %',signature,left(anchor,80); end if;
  execute replace(body,anchor,replacement);
end $$;

-- The member re-check itself: after the head-claim check, before the queue rank check.
select whimwren_private.ci_train_review_patch_v1(
  'whimwren_private.ci_train_batch_members_v2(whimwren_private.ci_train_batches_v2,text,boolean)',
  $old$    expiry:=least(expiry,next_expiry);$old$,
  $new$    expiry:=least(expiry,next_expiry);
    if whimwren_private.ci_train_member_review_block_v1(batch.user_id,repo,batch.target_branch,
        member,w.queue_settlement) is not null then return null; end if;$new$);

-- The rejection detail, at both member-check refusal sites of the batch command.
select whimwren_private.ci_train_review_patch_v1(
  'whimwren_private.ci_train_batch_command_v2(whimwren_private.ci_nodes_v1,text,bigint,text,jsonb,jsonb)',
  -- Anchor on the whole declaration line including batch_round (added by
  -- 20261204235000): appending after it keeps that migration's replacement text
  -- intact, so re-running it stays a no-op instead of re-inserting batch_round.
  $old$  reason text:=payload->>'reason'; subject_proof jsonb; batch_round jsonb;$old$,
  $new$  reason text:=payload->>'reason'; subject_proof jsonb; batch_round jsonb; review_block jsonb;$new$);
select whimwren_private.ci_train_review_patch_v1(
  'whimwren_private.ci_train_batch_command_v2(whimwren_private.ci_nodes_v1,text,bigint,text,jsonb,jsonb)',
  $old$    expiry:=whimwren_private.ci_train_batch_members_v2(candidate,repo,true);
    if expiry is null then return whimwren_private.ci_train_reject_v2('ci_work_lease_stale'); end if;$old$,
  $new$    expiry:=whimwren_private.ci_train_batch_members_v2(candidate,repo,true);
    if expiry is null then
      review_block:=whimwren_private.ci_train_batch_review_block_v1(candidate,repo);
      return whimwren_private.ci_train_reject_v2('ci_work_lease_stale')
        ||case when review_block is null then '{}'::jsonb
          else jsonb_build_object('independent_review_block',review_block) end;
    end if;$new$);
select whimwren_private.ci_train_review_patch_v1(
  'whimwren_private.ci_train_batch_command_v2(whimwren_private.ci_nodes_v1,text,bigint,text,jsonb,jsonb)',
  $old$    expiry:=whimwren_private.ci_train_batch_members_v2(batch,repo,op not in ('landing_reconcile','landing_invalidate') and not whimwren_private.ci_train_is_executor_v1(n.node_id));
    if expiry is null and op not in ('batch_acquire','landing_reconcile','landing_invalidate','batch_release','batch_cleanup','staging_publish') then
      return whimwren_private.ci_train_reject_v2('ci_work_lease_stale'); end if;$old$,
  $new$    expiry:=whimwren_private.ci_train_batch_members_v2(batch,repo,op not in ('landing_reconcile','landing_invalidate') and not whimwren_private.ci_train_is_executor_v1(n.node_id));
    if expiry is null and op not in ('batch_acquire','landing_reconcile','landing_invalidate','batch_release','batch_cleanup','staging_publish') then
      review_block:=whimwren_private.ci_train_batch_review_block_v1(batch,repo);
      return whimwren_private.ci_train_reject_v2('ci_work_lease_stale')
        ||case when review_block is null then '{}'::jsonb
          else jsonb_build_object('independent_review_block',review_block) end;
    end if;$new$);

-- Evidence at queue join, hosted path: the settlement written by the enqueue insert
-- (the on-conflict update copies it from excluded, so one anchor covers both).
select whimwren_private.ci_train_review_patch_v1(
  'whimwren_private.ci_train_executor_enqueue_v1(text,jsonb,jsonb)',
  $old$jsonb_build_object('disposition','join','admitted_by','hosted'),r,t)$old$,
  $new$jsonb_build_object('disposition','join','admitted_by','hosted','independent_review',
      whimwren_private.ci_train_review_evidence_v1(u,c.claim_id,repo,pr,head,'main')),r,t)$new$);

-- Evidence at queue join, node path: the merge_queue_join settle.
select whimwren_private.ci_train_review_patch_v1(
  'whimwren_private.ci_train_command_v2(whimwren_private.ci_nodes_v1,text,jsonb)',
  $old$queue_settlement=jsonb_build_object('input',payload,'result',verification,'disposition',disposition) where work_key=k;$old$,
  $new$queue_settlement=jsonb_build_object('input',payload,'result',verification,'disposition',disposition,
      'independent_review',whimwren_private.ci_train_review_evidence_v1(n.user_id,w.claim_id,repo,w.pr,w.head_sha,branch)) where work_key=k;$new$);

drop function whimwren_private.ci_train_review_patch_v1(regprocedure,text,text);
