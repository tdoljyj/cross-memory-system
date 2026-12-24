-- B4 批三 PR-α（task f8f08b9f，PLAN-f8f08b9f-B4wf-PR3-20261219 §3.2 第 11 项）：列车两条暂存工作流改名窗口的 DB expand 迁移。
--
-- 窗口内新旧文件名都认（expand），不在这一份里删旧名（收缩归 B8；PR-β 才 git mv 工作流文件）。
--
-- 改 clued_private.ci_train_required_run_command_v2（B5b 后新签名为 whimwren_private.…，两套签名由 whimwren_b4_pick 解析）里
-- required_run_register 分支对 run_workflow 的校验（20261126174100_merge_train_control_v2.sql:331-332）：
--   linux   接受 .github/workflows/clued-required-tests.yml 与 .github/workflows/whimwren-required-tests.yml；
--   windows 接受 .github/workflows/clued-required-tests-windows.yml 与 .github/workflows/whimwren-required-tests-windows.yml；
--   别的文件名照旧被拒（ci_effect_unknown）。
--
-- 可重入：pg_temp 锚点替换器（沿用 20261219010000_whimwren_b7_dual_names_v1.sql / 20261205100000:12-22 的写法），
-- 已替换过（替换后的文本恰出现 times 处）即跳过，锚点次数不符即抛。B5b 的 expand 改名（20261217000000）把 clued_private
-- 换成 whimwren_private 并把函数名留在原处，所以这里按“新 schema 存在就用新 schema，否则用旧 schema”解析签名；
-- 锚点里全不带 schema 限定，改名前后同一段文本。

create function pg_temp.whimwren_b4_pick(new_sig text, old_sig text) returns text
language plpgsql as $$
begin
  if to_regprocedure(new_sig) is not null then return new_sig; end if;
  if to_regprocedure(old_sig) is not null then return old_sig; end if;
  raise exception 'whimwren_b4_function_missing: % / %', new_sig, old_sig;
end $$;

create function pg_temp.whimwren_b4_patch(sig text, anchor text, replacement text, times integer default 1) returns void
language plpgsql as $$
declare body text:=pg_get_functiondef(sig::regprocedure);
begin
  -- 已替换过（替换后的文本恰有 times 处）：重入时什么都不做。只看替换文本。
  if (length(body)-length(replace(body,replacement,'')))=length(replacement)*times then return; end if;
  if (length(body)-length(replace(body,anchor,'')))<>length(anchor)*times then
    raise exception 'whimwren_b4_patch_anchor_mismatch: % / %',sig,left(anchor,80); end if;
  body:=replace(body,anchor,replacement);
  execute body;
end $$;

do $b4$
declare
  v_required text:=pg_temp.whimwren_b4_pick(
    'whimwren_private.ci_train_required_run_command_v2(whimwren_private.ci_nodes_v1,whimwren_private.ci_train_batches_v2,jsonb,jsonb)',
    'clued_private.ci_train_required_run_command_v2(clued_private.ci_nodes_v1,clued_private.ci_train_batches_v2,jsonb,jsonb)');
begin
  -- required_run_register 的 run_workflow 校验：linux / windows 各自认新旧两个文件名。
  perform pg_temp.whimwren_b4_patch(v_required,
    $a$      or run_workflow is distinct from (case run_platform when 'linux' then '.github/workflows/clued-required-tests.yml'
        when 'windows' then '.github/workflows/clued-required-tests-windows.yml' end)$a$,
    $r$      or not (case run_platform when 'linux' then run_workflow in ('.github/workflows/clued-required-tests.yml','.github/workflows/whimwren-required-tests.yml')
        when 'windows' then run_workflow in ('.github/workflows/clued-required-tests-windows.yml','.github/workflows/whimwren-required-tests-windows.yml')
        else false end)$r$);
end $b4$;

drop function pg_temp.whimwren_b4_patch(text,text,text,integer);
drop function pg_temp.whimwren_b4_pick(text,text);

notify pgrst,'reload schema';
