-- Rollback for migration 20270101210000_whimwren_train_key_v1.sql. Not a migration: it is kept outside supabase/migrations and is run by hand, as one
-- transaction, only if that migration has to be undone, together with the CI that derives the earlier keys.
--
-- It does the same work with the two labels exchanged. Batches it finds open are invalidated; their members stay queued.
begin;
set local lock_timeout = '5s';

do $rollback$
declare
  old_label constant text := 'whimwren.merge-train/2';
  new_label constant text := 'clued' || '.merge-train/2';
  body text;
  batch record;
  receipt uuid;
  changed bigint;
begin
  body := pg_get_functiondef('whimwren_private.ci_train_key_v2(jsonb)'::regprocedure);
  if strpos(body, old_label) = 0 and strpos(body, new_label) > 0 then return; end if;
  if (length(body) - length(replace(body, old_label, ''))) <> length(old_label) then
    raise exception 'whimwren_train_key_rollback_anchor_mismatch';
  end if;

  lock table whimwren_private.ci_train_batches_v2, whimwren_private.ci_train_work_v2,
    whimwren_private.ci_train_landing_v2, whimwren_private.ci_train_check_effects_v2 in access exclusive mode;

  if exists (select 1 from whimwren_private.ci_train_landing_v2 where state in ('reserved', 'sent', 'unknown'))
      or exists (select 1 from whimwren_private.ci_train_check_effects_v2 where state in ('reserved', 'sent', 'unknown')) then
    raise exception 'whimwren_train_key_rollback_landing_under_way' using errcode = '55006',
      hint = 'A landing or a check effect has not settled. Run this file again once it has.';
  end if;

  -- Main already holds these; only the release of their claims was left, which the closed pull requests do as well.
  update whimwren_private.ci_train_batches_v2 set state = 'completed' where state = 'landed';

  for batch in select * from whimwren_private.ci_train_batches_v2
                where state in ('forming', 'sealed', 'waiting_checks') loop
    receipt := whimwren_private.ci_receipt_v1(batch.user_id, batch.project_id, 'ci_train_batch_cleanup', batch.batch_id,
      jsonb_build_object('generation', batch.generation, 'state', batch.state, 'reason', 'TRAIN_POLICY_CHANGED',
        'testSha', batch.test_sha));
    update whimwren_private.ci_train_batches_v2
       set state = 'invalidated', expires_at = clock_timestamp(), receipt_id = receipt
     where batch_id = batch.batch_id;
  end loop;

  execute replace(body, old_label, new_label);

  -- Check effects point at their work row by its key, so the reference is re-made around the change.
  alter table whimwren_private.ci_train_check_effects_v2 drop constraint ci_train_check_effects_v2_work_key_fkey;
  update whimwren_private.ci_train_check_effects_v2 e
     set work_key = whimwren_private.ci_train_key_v2(jsonb_build_array('head', w.user_id, w.project_id, w.repository_id,
           w.target_branch, w.pr, w.head_sha, w.action))
    from whimwren_private.ci_train_work_v2 w where w.work_key = e.work_key;
  update whimwren_private.ci_train_work_v2 w
     set work_key = whimwren_private.ci_train_key_v2(jsonb_build_array('head', w.user_id, w.project_id, w.repository_id,
           w.target_branch, w.pr, w.head_sha, w.action));
  alter table whimwren_private.ci_train_check_effects_v2 add constraint ci_train_check_effects_v2_work_key_fkey
    foreign key (work_key) references whimwren_private.ci_train_work_v2(work_key);

  update whimwren_private.ci_train_landing_v2 l
     set landing_slot_key = whimwren_private.ci_train_key_v2(jsonb_build_array('landing-slot', b.user_id, b.project_id,
           b.repository_id, b.target_branch))
    from whimwren_private.ci_train_batches_v2 b where b.batch_id = l.batch_id;
  get diagnostics changed = row_count;
  if changed <> (select count(*) from whimwren_private.ci_train_landing_v2) then
    raise exception 'whimwren_train_key_rollback_landing_rows: % re-keyed', changed;
  end if;
end $rollback$;
commit;
