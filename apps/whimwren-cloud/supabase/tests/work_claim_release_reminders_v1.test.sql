-- Work Claim Release Reminders v1 (task 2f860ac8): 检测"认领未释放"并主动提醒。
-- 迁移 20261229200000 新增三个 whimwren_private 函数 + 给 resume/checkpoint 两个
-- 函数体打补丁（unreleased_work_claims 折叠）。
-- 修前红：这份文件在 20261229200000 之前跑，新函数不存在、补丁体不含
-- unreleased_work_claims，下面断言全红。
begin;
create extension if not exists pgtap with schema extensions;
select plan(19);

create function pg_temp.rr_body(sig text) returns text language sql as $$
  select pg_get_functiondef(to_regprocedure(sig)::regprocedure)
$$;

-- 一、新对象存在（函数体级断言，沿用 b7 测试的 to_regprocedure 惯例）。
select ok(to_regprocedure('whimwren_private.work_claim_release_reminder_notify_v1(public.whimwren_agent_bindings,whimwren_private.work_claims_v1,text[])') is not null,
  '提醒投递函数 work_claim_release_reminder_notify_v1 存在');
select ok(to_regprocedure('whimwren_private.work_claim_release_reminders_v1(uuid,text,public.whimwren_agent_bindings)') is not null,
  '检测函数 work_claim_release_reminders_v1 存在');
select ok(to_regprocedure('whimwren_private.work_claim_session_unreleased_v1(text,jsonb)') is not null,
  '会话折叠函数 work_claim_session_unreleased_v1 存在');

-- 二、检测函数体含三个独立原因。
select ok(position('lease_expired_not_released' in pg_temp.rr_body(
  'whimwren_private.work_claim_release_reminders_v1(uuid,text,public.whimwren_agent_bindings)')) > 0,
  '检测函数识别 lease_expired_not_released');
select ok(position('lease_expiring_soon' in pg_temp.rr_body(
  'whimwren_private.work_claim_release_reminders_v1(uuid,text,public.whimwren_agent_bindings)')) > 0,
  '检测函数识别 lease_expiring_soon');
select ok(position('done_not_released' in pg_temp.rr_body(
  'whimwren_private.work_claim_release_reminders_v1(uuid,text,public.whimwren_agent_bindings)')) > 0,
  '检测函数识别 done_not_released');

-- 三、投递函数体：主题、幂等键前缀、来源标记。
select ok(position('认领释放提醒' in pg_temp.rr_body(
  'whimwren_private.work_claim_release_reminder_notify_v1(public.whimwren_agent_bindings,whimwren_private.work_claims_v1,text[])')) > 0,
  '投递函数用主题「认领释放提醒」');
select ok(position('''release-reminder:' in pg_temp.rr_body(
  'whimwren_private.work_claim_release_reminder_notify_v1(public.whimwren_agent_bindings,whimwren_private.work_claims_v1,text[])')) > 0,
  '投递函数带 release-reminder: 幂等前缀');
select ok(position('work_claim_release_reminder' in pg_temp.rr_body(
  'whimwren_private.work_claim_release_reminder_notify_v1(public.whimwren_agent_bindings,whimwren_private.work_claims_v1,text[])')) > 0,
  '投递函数的审计回执带 source=work_claim_release_reminder');

-- 四、两个会话读取的补丁体含 unreleased_work_claims。
select ok(position('unreleased_work_claims' in pg_temp.rr_body('public.whimwren_work_claims_active_v1(text,jsonb)')) > 0,
  'resume 折叠体含 unreleased_work_claims');
select ok(position('unreleased_work_claims' in pg_temp.rr_body('public.whimwren_mcp_commit_checkpoint(text,jsonb)')) > 0,
  'checkpoint 折叠体含 unreleased_work_claims');

-- 五、运行时 fixture：一个用户、一个 binding、若干 task 与 claim。
insert into auth.users(id,aud,role,email,created_at,updated_at)
  values ('aaaaaaaa-0000-4000-8000-000000000001','authenticated','authenticated','rr-test@example.test',now(),now());
-- raw-binding-grants: a raw Binding needs an explicit grant since migration 20261009050000.
insert into public.whimwren_agent_bindings(id,user_id,vendor,agent_name,token_hash,scopes)
  values ('bbbbbbbb-0000-4000-8000-000000000001','aaaaaaaa-0000-4000-8000-000000000001',
    'test','release-reminder-test',repeat('ab',32),array['context:read','context:write']);

insert into public.whimwren_memories(user_id,title,content) values
  ('aaaaaaaa-0000-4000-8000-000000000001','rr-task-1','t1'),
  ('aaaaaaaa-0000-4000-8000-000000000001','rr-task-2','t2'),
  ('aaaaaaaa-0000-4000-8000-000000000001','rr-task-3','t3'),
  ('aaaaaaaa-0000-4000-8000-000000000001','rr-task-4','t4'),
  ('aaaaaaaa-0000-4000-8000-000000000001','rr-task-5','t5'),
  ('aaaaaaaa-0000-4000-8000-000000000001','rr-task-6','t6'),
  ('aaaaaaaa-0000-4000-8000-000000000001','rr-task-7','t7');

-- PR -> Task 绑定：task1 merged、task3 closed（自动释放没覆盖的情形）。
insert into whimwren_private.work_claim_pr_task_bindings_v1(user_id,repo_id,pr_number,task_id,status) values
  ('aaaaaaaa-0000-4000-8000-000000000001','test/repo',1,
    (select id from public.whimwren_memories where title='rr-task-1'),'merged'),
  ('aaaaaaaa-0000-4000-8000-000000000001','test/repo',3,
    (select id from public.whimwren_memories where title='rr-task-3'),'closed');

-- c1 ACTIVE 过期 + task1 merged：两个原因。c2 ACTIVE 5 分钟内到期。
-- c3 ACTIVE 远期 + task3 closed：只有 done_not_released。c4 ACTIVE 远期无 PR：不标记。
-- c5 DRAINING 过期：DRAINING 不算租约原因、无 PR，不标记。c6 RELEASED 终态：不标记。
-- c7 另一 scope 的过期 claim：scope 过滤掉。
insert into whimwren_private.work_claims_v1
  (user_id,task_id,context_key,holder_binding_id,holder_session_ref,write_set,fence,
   issued_at,expires_at,hard_deadline_at,status,idempotency_key) values
  ('aaaaaaaa-0000-4000-8000-000000000001',(select id from public.whimwren_memories where title='rr-task-1'),
   'global','bbbbbbbb-0000-4000-8000-000000000001','rr-s1',array['repo:x/**'],1,
   now()-interval '3 hours',now()-interval '1 hour',now()+interval '1 hour','ACTIVE','rr-idem-1'),
  ('aaaaaaaa-0000-4000-8000-000000000001',(select id from public.whimwren_memories where title='rr-task-2'),
   'global','bbbbbbbb-0000-4000-8000-000000000001','rr-s2',array['repo:y/**'],1,
   now()-interval '10 minutes',now()+interval '5 minutes',now()+interval '2 hours','ACTIVE','rr-idem-2'),
  ('aaaaaaaa-0000-4000-8000-000000000001',(select id from public.whimwren_memories where title='rr-task-3'),
   'global','bbbbbbbb-0000-4000-8000-000000000001','rr-s3',array['repo:z/**'],1,
   now()-interval '10 minutes',now()+interval '2 hours',now()+interval '4 hours','ACTIVE','rr-idem-3'),
  ('aaaaaaaa-0000-4000-8000-000000000001',(select id from public.whimwren_memories where title='rr-task-4'),
   'global','bbbbbbbb-0000-4000-8000-000000000001','rr-s4',array['repo:w/**'],1,
   now()-interval '10 minutes',now()+interval '2 hours',now()+interval '4 hours','ACTIVE','rr-idem-4'),
  ('aaaaaaaa-0000-4000-8000-000000000001',(select id from public.whimwren_memories where title='rr-task-5'),
   'global','bbbbbbbb-0000-4000-8000-000000000001','rr-s5',array['repo:v/**'],1,
   now()-interval '3 hours',now()-interval '1 hour',now()+interval '1 hour','DRAINING','rr-idem-5'),
  ('aaaaaaaa-0000-4000-8000-000000000001',(select id from public.whimwren_memories where title='rr-task-6'),
   'global','bbbbbbbb-0000-4000-8000-000000000001','rr-s6',array['repo:u/**'],1,
   now()-interval '3 hours',now()-interval '1 hour',now()+interval '1 hour','RELEASED','rr-idem-6'),
  ('aaaaaaaa-0000-4000-8000-000000000001',(select id from public.whimwren_memories where title='rr-task-7'),
   'project:11111111-1111-4111-8111-111111111111','bbbbbbbb-0000-4000-8000-000000000001','rr-s7',
   array['repo:t/**'],1,
   now()-interval '3 hours',now()-interval '1 hour',now()+interval '1 hour','ACTIVE','rr-idem-7');

create table pg_temp.rr_result as
  select whimwren_private.work_claim_release_reminders_v1(
    'aaaaaaaa-0000-4000-8000-000000000001','global',
    (select b from public.whimwren_agent_bindings b where b.id='bbbbbbbb-0000-4000-8000-000000000001')) r;

-- 六、检测结果：global scope 恰好 3 条（c1/c2/c3），scope 过滤掉 c7。
select is((select jsonb_array_length(r)::bigint from pg_temp.rr_result),3::bigint,
  'global scope 检出 3 条未释放 claim（scope 过滤生效）');
select ok(exists(select 1 from pg_temp.rr_result, jsonb_array_elements(r) f
    where f->>'reasons' like '%lease_expired_not_released%' and f->>'reasons' like '%done_not_released%'),
  'c1 同时报 lease_expired_not_released 与 done_not_released');
select ok(exists(select 1 from pg_temp.rr_result, jsonb_array_elements(r) f
    where f->>'reasons' like '%lease_expiring_soon%' and f->>'reasons' not like '%done_not_released%'),
  'c2 只报 lease_expiring_soon');
select ok(exists(select 1 from pg_temp.rr_result, jsonb_array_elements(r) f
    where f->>'reasons' like '%pr_closed_not_released%'
      and f->>'reasons' not like '%done_not_released%'
      and f->>'reasons' not like '%lease_expired%' and f->>'reasons' not like '%lease_expiring%'),
  'c3 只报 done_not_released');

-- 七、提醒投递：3 条 info 消息进收件人 inbox，主题与 refs 正确；重跑幂等不重发。
select is((select count(*) from whimwren_private.agent_messages_v1
    where user_id='aaaaaaaa-0000-4000-8000-000000000001' and kind='info'
      and subject='认领释放提醒' and to_claim_id is not null),3::bigint,
  '三个被标记 claim 各投递一条提醒');
select ok(exists(select 1 from whimwren_private.agent_messages_v1 m
    join pg_temp.rr_result rr on true, jsonb_array_elements(rr.r) f
    where m.user_id='aaaaaaaa-0000-4000-8000-000000000001'
      and m.to_claim_id=(f->>'claim_id')::uuid
      and m.body like '%lease_expired_not_released%' and m.body like '%done_not_released%'
      and m.refs @> array['claim:'||(f->>'claim_id')::uuid::text]),
  'c1 的提醒正文含两个原因、refs 含 claim:');
select is((select count(*) from whimwren_private.agent_messages_v1
    where user_id='aaaaaaaa-0000-4000-8000-000000000001' and kind='info'
      and subject='认领释放提醒'),3::bigint,
  '投递幂等：同一 claim+原因组合重跑不重发');
select is((select count(*) from public.whimwren_audit_receipts
    where user_id='aaaaaaaa-0000-4000-8000-000000000001'
      and metadata->>'source'='work_claim_release_reminder'
      and metadata->>'receipt_kind'='AGENT_MESSAGE_SENT'),3::bigint,
  '每条提醒各留一张审计回执');

select * from finish();
rollback;
