-- B7-2 (task 489152fa, PLAN 第 2 节): 改名窗口内 DB 新旧名字都认。
-- 迁移 20261219010000_whimwren_b7_dual_names_v1.sql 把两类名字扩成新旧都认（expand）：
--   1. 暂存引用 stagingRef 白名单四条：旧两条 refs/heads/clued-train/staging{,-hosted} 与新两条
--      refs/heads/whimwren-train/staging{,-hosted}；.tmp 不得被接受；缺省仍落旧名。
--   2. 检查名：CHECK 约束与各处名单校验扩成新旧共 9 名（gitleaks/trivy/contract-placement 三个非 kooyumi 名不变，
--      kooyumi-{work-admission,admission-verified,merge-slot} 与新 whimwren-{work-admission,admission-verified,merge-slot}）。
-- 修前红：这份文件在 20261219010000 之前跑，新名都不在函数体/约束里，下面含 whimwren- 的断言全红。
begin;
create extension if not exists pgtap with schema extensions;
select plan(26);

create function pg_temp.b7_body(new_sig text, old_sig text) returns text language sql as $$
  select pg_get_functiondef(coalesce(to_regprocedure(new_sig), to_regprocedure(old_sig))::regprocedure)
$$;

-- 一、CHECK 约束新旧共 9 个名字（20261106150000:78-80 原来的 6 名 + 新 3 名）。
select ok(exists(select 1 from pg_constraint c join pg_class r on r.oid=c.conrelid
    join pg_namespace n on n.oid=r.relnamespace
    where n.nspname='whimwren_private' and r.relname='ci_publish_keys_v1' and c.conname='ci_publish_keys_v1_check_name_check'),
  '约束 ci_publish_keys_v1_check_name_check 仍在（旧名照常放行）');
select ok(position('''gitleaks''' in (select pg_get_constraintdef(c.oid) from pg_constraint c where c.conname='ci_publish_keys_v1_check_name_check' and c.conrelid='whimwren_private.ci_publish_keys_v1'::regclass)) > 0, 'check 名 gitleaks 仍被约束接受');
select ok(position('''trivy''' in (select pg_get_constraintdef(c.oid) from pg_constraint c where c.conname='ci_publish_keys_v1_check_name_check' and c.conrelid='whimwren_private.ci_publish_keys_v1'::regclass)) > 0, 'check 名 trivy 仍被约束接受');
select ok(position('''contract-placement''' in (select pg_get_constraintdef(c.oid) from pg_constraint c where c.conname='ci_publish_keys_v1_check_name_check' and c.conrelid='whimwren_private.ci_publish_keys_v1'::regclass)) > 0, 'check 名 contract-placement 仍被约束接受');
select ok(position('''kooyumi-admission-verified''' in (select pg_get_constraintdef(c.oid) from pg_constraint c where c.conname='ci_publish_keys_v1_check_name_check' and c.conrelid='whimwren_private.ci_publish_keys_v1'::regclass)) > 0, '旧名 kooyumi-admission-verified 仍被约束接受');
select ok(position('''kooyumi-merge-slot''' in (select pg_get_constraintdef(c.oid) from pg_constraint c where c.conname='ci_publish_keys_v1_check_name_check' and c.conrelid='whimwren_private.ci_publish_keys_v1'::regclass)) > 0, '旧名 kooyumi-merge-slot 仍被约束接受');
select ok(position('''kooyumi-work-admission''' in (select pg_get_constraintdef(c.oid) from pg_constraint c where c.conname='ci_publish_keys_v1_check_name_check' and c.conrelid='whimwren_private.ci_publish_keys_v1'::regclass)) > 0, '旧名 kooyumi-work-admission 仍被约束接受');
select ok(position('''whimwren-admission-verified''' in (select pg_get_constraintdef(c.oid) from pg_constraint c where c.conname='ci_publish_keys_v1_check_name_check' and c.conrelid='whimwren_private.ci_publish_keys_v1'::regclass)) > 0, '新名 whimwren-admission-verified 被约束接受');
select ok(position('''whimwren-merge-slot''' in (select pg_get_constraintdef(c.oid) from pg_constraint c where c.conname='ci_publish_keys_v1_check_name_check' and c.conrelid='whimwren_private.ci_publish_keys_v1'::regclass)) > 0, '新名 whimwren-merge-slot 被约束接受');
select ok(position('''whimwren-work-admission''' in (select pg_get_constraintdef(c.oid) from pg_constraint c where c.conname='ci_publish_keys_v1_check_name_check' and c.conrelid='whimwren_private.ci_publish_keys_v1'::regclass)) > 0, '新名 whimwren-work-admission 被约束接受');

-- 二、暂存引用白名单（ci_train_batch_command_v2 的 staging_prepare 入参校验）。
select ok(position('''refs/heads/clued-train/staging'''' in pg_temp.b7_body(
  'whimwren_private.ci_train_batch_command_v2(whimwren_private.ci_nodes_v1,text,bigint,text,jsonb,jsonb)',
  'clued_private.ci_train_batch_command_v2(clued_private.ci_nodes_v1,text,bigint,text,jsonb,jsonb)')) = 0,
  '旧暂存引用 refs/heads/clued-train/staging 已不在白名单（20261231150000 起）');
select ok(position('''refs/heads/clued-train/staging-hosted'''' in pg_temp.b7_body(
  'whimwren_private.ci_train_batch_command_v2(whimwren_private.ci_nodes_v1,text,bigint,text,jsonb,jsonb)',
  'clued_private.ci_train_batch_command_v2(clued_private.ci_nodes_v1,text,bigint,text,jsonb,jsonb)')) = 0,
  '旧暂存引用 refs/heads/clued-train/staging-hosted 已不在白名单（20261231150000 起）');
select ok(position('''refs/heads/whimwren-train/staging'''' in pg_temp.b7_body(
  'whimwren_private.ci_train_batch_command_v2(whimwren_private.ci_nodes_v1,text,bigint,text,jsonb,jsonb)',
  'clued_private.ci_train_batch_command_v2(clued_private.ci_nodes_v1,text,bigint,text,jsonb,jsonb)')) > 0,
  '新暂存引用 refs/heads/whimwren-train/staging 被白名单接受');
select ok(position('''refs/heads/whimwren-train/staging-hosted'''' in pg_temp.b7_body(
  'whimwren_private.ci_train_batch_command_v2(whimwren_private.ci_nodes_v1,text,bigint,text,jsonb,jsonb)',
  'clued_private.ci_train_batch_command_v2(clued_private.ci_nodes_v1,text,bigint,text,jsonb,jsonb)')) > 0,
  '新暂存引用 refs/heads/whimwren-train/staging-hosted 被白名单接受');
select ok(position('''refs/heads/whimwren-train/staging',''refs/heads/whimwren-train/staging-hosted'''' in pg_temp.b7_body(
  'whimwren_private.ci_train_batch_command_v2(whimwren_private.ci_nodes_v1,text,bigint,text,jsonb,jsonb)',
  'clued_private.ci_train_batch_command_v2(clued_private.ci_nodes_v1,text,bigint,text,jsonb,jsonb)')) > 0,
  '两条新暂存引用成对出现在同一条白名单里');
select ok(position('.tmp' in pg_temp.b7_body(
  'whimwren_private.ci_train_batch_command_v2(whimwren_private.ci_nodes_v1,text,bigint,text,jsonb,jsonb)',
  'clued_private.ci_train_batch_command_v2(clued_private.ci_nodes_v1,text,bigint,text,jsonb,jsonb)')) = 0,
  '白名单里没有 .tmp（.tmp 不得被接受为 stagingRef）');
select ok(position('''stagingRef' then subject:=subject||jsonb_build_object(''stagingRef'',payload->>''stagingRef'')' in pg_temp.b7_body(
  'whimwren_private.ci_train_batch_command_v2(whimwren_private.ci_nodes_v1,text,bigint,text,jsonb,jsonb)',
  'clued_private.ci_train_batch_command_v2(clued_private.ci_nodes_v1,text,bigint,text,jsonb,jsonb)')) > 0,
  '带了 stagingRef 仍原样记进暂存意图（新名也按新名记）');

-- 三、运行登记缺省仍落旧名（20261205100000 的守卫按意图走，缺省旧名）。
select ok(position('''coalesce(batch.staging_intent->>''stagingRef'',''refs/heads/clued-train/staging'')''' in pg_temp.b7_body(
  'whimwren_private.ci_train_required_run_command_v2(whimwren_private.ci_nodes_v1,whimwren_private.ci_train_batches_v2,jsonb,jsonb)',
  'clued_private.ci_train_required_run_command_v2(clued_private.ci_nodes_v1,clued_private.ci_train_batches_v2,jsonb,jsonb)')) > 0,
  '运行登记 ref 守卫缺省仍落旧名 refs/heads/clued-train/staging');

-- 四、名单校验新旧双认（ci_publish_prepare_v1）。
select ok(position('''whimwren-work-admission''' in pg_temp.b7_body(
  'whimwren_private.ci_publish_prepare_v1(uuid,uuid,uuid,uuid,bigint,jsonb)',
  'clued_private.ci_publish_prepare_v1(uuid,uuid,uuid,uuid,bigint,jsonb)')) > 0,
  'ci_publish_prepare_v1 的 check_name 白名单收新名 whimwren-work-admission');
select ok(position('''whimwren-admission-verified''' in pg_temp.b7_body(
  'whimwren_private.ci_publish_prepare_v1(uuid,uuid,uuid,uuid,bigint,jsonb)',
  'clued_private.ci_publish_prepare_v1(uuid,uuid,uuid,uuid,bigint,jsonb)')) > 0,
  'ci_publish_prepare_v1 的 check_name 白名单收新名 whimwren-admission-verified');
select ok(position('''whimwren-merge-slot''' in pg_temp.b7_body(
  'whimwren_private.ci_publish_prepare_v1(uuid,uuid,uuid,uuid,bigint,jsonb)',
  'clued_private.ci_publish_prepare_v1(uuid,uuid,uuid,uuid,bigint,jsonb)')) > 0,
  'ci_publish_prepare_v1 的 check_name 白名单收新名 whimwren-merge-slot');
select ok(position('''whimwren-merge-slot'') and'' in pg_temp.b7_body(
  'whimwren_private.ci_publish_prepare_v1(uuid,uuid,uuid,uuid,bigint,jsonb)',
  'clued_private.ci_publish_prepare_v1(uuid,uuid,uuid,uuid,bigint,jsonb)')) > 0,
  '合并槽专属分支（CI_OTHER_GREEN_EXISTS 守卫）新旧 merge-slot 名都认');
select ok(position('''whimwren-merge-slot'' then'' in pg_temp.b7_body(
  'whimwren_private.ci_publish_prepare_v1(uuid,uuid,uuid,uuid,bigint,jsonb)',
  'clued_private.ci_publish_prepare_v1(uuid,uuid,uuid,uuid,bigint,jsonb)')) > 0,
  '绿账行记账分支新旧 merge-slot 名都认');

-- 五、角色→名推导与服务器下发名双认。
select ok(position('''whimwren-work-admission''' in pg_temp.b7_body(
  'whimwren_private.work_claim_independent_identity_valid_v1(jsonb)',
  'clued_private.work_claim_independent_identity_valid_v1(jsonb)')) > 0,
  'work_claim_independent_identity_valid_v1 认新名 whimwren-work-admission');
select ok(position('''whimwren-admission-verified''' in pg_temp.b7_body(
  'whimwren_private.work_claim_independent_identity_valid_v1(jsonb)',
  'clued_private.work_claim_independent_identity_valid_v1(jsonb)')) > 0,
  'work_claim_independent_identity_valid_v1 认新名 whimwren-admission-verified');
select ok(position('''whimwren-merge-slot''' in pg_temp.b7_body(
  'whimwren_private.work_claim_independent_identity_valid_v1(jsonb)',
  'clued_private.work_claim_independent_identity_valid_v1(jsonb)')) > 0,
  'work_claim_independent_identity_valid_v1 认新名 whimwren-merge-slot');

select * from finish();
rollback;
