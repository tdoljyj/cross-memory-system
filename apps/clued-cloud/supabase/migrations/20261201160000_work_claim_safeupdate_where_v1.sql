-- PR-E（cd7bb659）：执行开关激活在生产 safeupdate 下不再报 UPDATE requires a WHERE clause。
-- 现场：生产 authenticator 角色 session_preload_libraries=supautils, safeupdate，经 PostgREST 的会话里
-- 不带 WHERE 的 UPDATE/DELETE 直接报 "UPDATE requires a WHERE clause"（列车运行 46597984120，
-- hosted_train_execution_not_started）。测试库不加载 safeupdate，所以由扫描测试
-- （authorization-migration-chain.test.mjs 的 safeupdate 子用例）把 public 与 clued_private 全部
-- plpgsql/sql 函数体里 UPDATE/DELETE 到分号前没有 WHERE 的语句一次报全；命中两条，这里一次修完。
-- 用锚点局部替换（锚不到即抛），照 20261201143000 的写法，不照原文重建函数。
create function pg_temp.safeupdate_where_patch(sig text,anchor text,replacement text,times integer default 1) returns void
language plpgsql as $$
declare body text:=pg_get_functiondef(sig::regprocedure);
begin
  if (length(body)-length(replace(body,anchor,'')))<>length(anchor)*times then
    raise exception 'work_claim_safeupdate_where_anchor_mismatch: % / %',sig,left(anchor,80); end if;
  execute replace(body,anchor,replacement);
end $$;

-- 命中一（现场缺陷）：work_claim_execution_activate_v1 无 WHERE 地更新策略表。
-- 策略表单行（singleton boolean primary key default true check (singleton)，20261011131755），
-- 单行表补 where singleton，语义不变。
select pg_temp.safeupdate_where_patch('clued_private.work_claim_execution_activate_v1(text)',
$a$qualification_commit=p_qualification_commit;$a$,
$r$qualification_commit=p_qualification_commit where singleton;$r$);

-- 命中二：clock_source_ddl_candidate_v1（DDL 观察器）把相关 DDL 之后的全部时钟纪元标为 ddl_tainted。
-- 全表更新确属本意：表上没有在途/终结状态列，任何收窄条件都会改变行为（该函数的语义就是
-- "一次 DDL 让所有纪元不再可信"），补 where true，行为完全不变。
select pg_temp.safeupdate_where_patch('clued_private.clock_source_ddl_candidate_v1()',
$a$set ddl_tainted=true;end if;$a$,
$r$set ddl_tainted=true where true;end if;$r$);

drop function pg_temp.safeupdate_where_patch(text,text,text,integer);
