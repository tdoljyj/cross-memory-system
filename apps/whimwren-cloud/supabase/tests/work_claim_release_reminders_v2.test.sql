-- Work Claim Release Reminders v2 (task 2f860ac8), migration
-- 20261231080000. Runtime fixtures following the v1 file's style:
--   task completed/cancelled + live claim -> task_closed_not_released
--   PR closed unmerged                    -> pr_closed_not_released only
--   PR merged                             -> done_not_released (hard)
--   another Binding's flagged claim       -> inbox to holder, absent
--                                            from caller's folded list
--   two different senders resume          -> one inbox message per
--                                            claim/reasons/day
--   unconfirmed hold (20261230100000)     -> never flagged
begin;
create extension if not exists pgtap with schema extensions;
select plan(11);

insert into auth.users(id,aud,role,email,created_at,updated_at)
  values ('aaaaaaaa-0000-4000-8000-000000000002','authenticated','authenticated','rr2-test@example.test',now(),now());
-- raw-binding-grants: a raw Binding needs an explicit grant since migration 20261009050000.
insert into public.whimwren_agent_bindings(id,user_id,vendor,agent_name,token_hash,scopes) values
  ('bbbbbbbb-0000-4000-8000-000000000002','aaaaaaaa-0000-4000-8000-000000000002',
    'test','release-reminder-v2-a',repeat('cd',32),array['context:read','context:write']),
  ('bbbbbbbb-0000-4000-8000-000000000003','aaaaaaaa-0000-4000-8000-000000000002',
    'test','release-reminder-v2-b',repeat('ef',32),array['context:read','context:write']);

insert into public.whimwren_memories(user_id,title,content,record_type,lifecycle_status) values
  ('aaaaaaaa-0000-4000-8000-000000000002','rr2-task-done','t','task','completed'),
  ('aaaaaaaa-0000-4000-8000-000000000002','rr2-task-cancelled','t','task','cancelled'),
  ('aaaaaaaa-0000-4000-8000-000000000002','rr2-task-pr-closed','t','task','active'),
  ('aaaaaaaa-0000-4000-8000-000000000002','rr2-task-pr-merged','t','task','active'),
  ('aaaaaaaa-0000-4000-8000-000000000002','rr2-task-other','t','task','completed'),
  ('aaaaaaaa-0000-4000-8000-000000000002','rr2-task-hold','t','task','completed');

insert into whimwren_private.work_claim_pr_task_bindings_v1(user_id,repo_id,pr_number,task_id,status) values
  ('aaaaaaaa-0000-4000-8000-000000000002','test/repo',21,
    (select id from public.whimwren_memories where title='rr2-task-pr-closed'),'closed'),
  ('aaaaaaaa-0000-4000-8000-000000000002','test/repo',22,
    (select id from public.whimwren_memories where title='rr2-task-pr-merged'),'merged');

-- All leases far from expiry, so only the v2 reasons can fire. The
-- 'other' claim belongs to binding B; the hold claim is unconfirmed.
insert into whimwren_private.work_claims_v1
  (user_id,task_id,context_key,holder_binding_id,holder_session_ref,holder_label,write_set,fence,
   issued_at,expires_at,hard_deadline_at,status,idempotency_key,confirm_by) values
  ('aaaaaaaa-0000-4000-8000-000000000002',(select id from public.whimwren_memories where title='rr2-task-done'),
   'global','bbbbbbbb-0000-4000-8000-000000000002','rr2-s1','holder-a',array['repo:x/**'],1,
   now()-interval '10 minutes',now()+interval '2 hours',now()+interval '4 hours','ACTIVE','rr2-idem-1',null),
  ('aaaaaaaa-0000-4000-8000-000000000002',(select id from public.whimwren_memories where title='rr2-task-cancelled'),
   'global','bbbbbbbb-0000-4000-8000-000000000002','rr2-s2','holder-a',array['repo:x/**'],1,
   now()-interval '10 minutes',now()+interval '2 hours',now()+interval '4 hours','ACTIVE','rr2-idem-2',null),
  ('aaaaaaaa-0000-4000-8000-000000000002',(select id from public.whimwren_memories where title='rr2-task-pr-closed'),
   'global','bbbbbbbb-0000-4000-8000-000000000002','rr2-s3','holder-a',array['repo:x/**'],1,
   now()-interval '10 minutes',now()+interval '2 hours',now()+interval '4 hours','ACTIVE','rr2-idem-3',null),
  ('aaaaaaaa-0000-4000-8000-000000000002',(select id from public.whimwren_memories where title='rr2-task-pr-merged'),
   'global','bbbbbbbb-0000-4000-8000-000000000002','rr2-s4','holder-a',array['repo:x/**'],1,
   now()-interval '10 minutes',now()+interval '2 hours',now()+interval '4 hours','ACTIVE','rr2-idem-4',null),
  ('aaaaaaaa-0000-4000-8000-000000000002',(select id from public.whimwren_memories where title='rr2-task-other'),
   'global','bbbbbbbb-0000-4000-8000-000000000003','rr2-s5','holder-b',array['repo:x/**'],1,
   now()-interval '10 minutes',now()+interval '2 hours',now()+interval '4 hours','ACTIVE','rr2-idem-5',null),
  ('aaaaaaaa-0000-4000-8000-000000000002',(select id from public.whimwren_memories where title='rr2-task-hold'),
   'global','bbbbbbbb-0000-4000-8000-000000000002','rr2-s6','holder-a',array['repo:x/**'],1,
   now()-interval '10 minutes',now()+interval '2 hours',now()+interval '4 hours','ACTIVE','rr2-idem-6',
   now()+interval '5 minutes');

create table pg_temp.rr2_result as
  select whimwren_private.work_claim_release_reminders_v1(
    'aaaaaaaa-0000-4000-8000-000000000002','global',
    (select b from public.whimwren_agent_bindings b where b.id='bbbbbbbb-0000-4000-8000-000000000002')) r;

select is((select jsonb_array_length(r)::bigint from pg_temp.rr2_result),4::bigint,
  'caller list has only own 4 flagged claims (other Binding and hold excluded)');
select is((select count(*) from pg_temp.rr2_result, jsonb_array_elements(r) f
    where f->>'reasons' like '%task_closed_not_released%'),2::bigint,
  'completed and cancelled tasks both report task_closed_not_released');
select ok(exists(select 1 from pg_temp.rr2_result, jsonb_array_elements(r) f
    where f->>'task_title'='rr2-task-pr-closed' and f->>'reasons' like '%pr_closed_not_released%'
      and f->>'reasons' not like '%done_not_released%' and f->>'severity'='soft'),
  'closed-unmerged PR is soft pr_closed_not_released, not done');
select ok(exists(select 1 from pg_temp.rr2_result, jsonb_array_elements(r) f
    where f->>'task_title'='rr2-task-pr-merged' and f->>'reasons' like '%done_not_released%'
      and f->>'severity'='hard' and f->>'holder_label'='holder-a'),
  'merged PR is hard done_not_released with title and holder label');
select ok(not exists(select 1 from pg_temp.rr2_result, jsonb_array_elements(r) f
    where f->>'task_title' in ('rr2-task-other','rr2-task-hold')),
  'other Binding claim and unconfirmed hold stay out of the caller list');
select is((select count(*) from whimwren_private.agent_messages_v1
    where user_id='aaaaaaaa-0000-4000-8000-000000000002' and kind='info'
      and subject='认领释放提醒'),5::bigint,
  'five flagged claims get inbox reminders, hold gets none');
select ok(exists(select 1 from whimwren_private.agent_messages_v1 m
    join whimwren_private.work_claims_v1 c on c.claim_id=m.to_claim_id
    join public.whimwren_memories t on t.id=c.task_id
    where m.user_id='aaaaaaaa-0000-4000-8000-000000000002'
      and t.title='rr2-task-other'
      and m.to_binding_id='bbbbbbbb-0000-4000-8000-000000000003'),
  'other holder is reminded in their own inbox');

-- A second sender resuming the same day must not re-send anything.
select whimwren_private.work_claim_release_reminders_v1(
  'aaaaaaaa-0000-4000-8000-000000000002','global',
  (select b from public.whimwren_agent_bindings b where b.id='bbbbbbbb-0000-4000-8000-000000000003'));
select is((select count(*) from whimwren_private.agent_messages_v1
    where user_id='aaaaaaaa-0000-4000-8000-000000000002' and kind='info'
      and subject='认领释放提醒'),5::bigint,
  'sender-independent dedupe: second sender sends nothing new');
select ok(position('work_claim_hold_v1' in pg_get_functiondef(
  'whimwren_private.work_claim_release_reminders_v1(uuid,text,public.whimwren_agent_bindings)'::regprocedure)) > 0,
  'key-confirmation hold exclusion from 20261230100000 is preserved');
select ok(position('confirm_lease_seconds<1800' in pg_get_functiondef(
  'whimwren_private.work_claim_release_reminders_v1(uuid,text,public.whimwren_agent_bindings)'::regprocedure)) > 0,
  'just-confirmed short lease suppression is preserved');
select ok(position('sender_binding_id=b.id' in pg_get_functiondef(
  'whimwren_private.work_claim_release_reminder_notify_v1(public.whimwren_agent_bindings,whimwren_private.work_claims_v1,text[])'::regprocedure)) = 0,
  'inbox dedupe no longer keys on the sender');

select * from finish();
rollback;
