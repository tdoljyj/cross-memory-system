-- 块 C2 待办行留痕（PLAN-train-v3-converged-20261202 第 1 节第 5 条第一小点、第 8 节块 C 行）：
-- 受保护文件漂移退回成员时，待办行写处置、原因、main 提交、文件名。
-- ci_train_work_v2 加 release_note（jsonb）；batch_cleanup 的入参白名单加 changedFiles（漂移的受保护文件名，客户端截 50 个，
-- ci_input_v1 的入参上限 32768 字节）；托管执行者退回成员时那句 update（M/20261202120000 的 S4 插入）同时写 release_note。
-- 不加读取接口，不改 work_pending 的返回。
-- 可重入：列 add column if not exists，替换器遇锚点次数不符即抛。

-- 本迁移自己用的锚点替换器（pg_temp 的旧名随会话走，不依赖前一份迁移是否同会话）。
create function pg_temp.release_note_patch(sig text, anchor text, replacement text, times integer default 1) returns void
language plpgsql as $$
declare body text:=pg_get_functiondef(sig::regprocedure);
begin
  if (length(body)-length(replace(body,anchor,'')))<>length(anchor)*times then
    raise exception 'train_release_note_patch_anchor_mismatch: % / %',sig,left(anchor,80); end if;
  body:=replace(body,anchor,replacement);
  execute body;
end $$;

-- 待办行的退回留痕列（只写不读：读取接口不在本块）。
alter table clued_private.ci_train_work_v2 add column if not exists release_note jsonb;

-- batch_cleanup 的入参白名单加 changedFiles。这段白名单最后一次定义在 M/20261126174100:630-631
-- （ci_train_batch_command_v2 的 create function），此后各迁移（20261127210000、20261130150000、20261201170000、
-- 20261202120000）只做锚点替换，没有再改这一段；锚点即那段原文，次数 1。
select pg_temp.release_note_patch('clued_private.ci_train_batch_command_v2(clued_private.ci_nodes_v1,text,bigint,text,jsonb,jsonb)',
$a$    ||case when op='batch_cleanup' then array['reason','observedBaseSha','blockedMember','testSha','evidence_digest','hard_cap_minutes',
      'requiredRunsSha256','terminal']$a$,
$r$    ||case when op='batch_cleanup' then array['reason','observedBaseSha','blockedMember','testSha','evidence_digest','hard_cap_minutes',
      'requiredRunsSha256','terminal','changedFiles']$r$);

-- S4 那句 update 同时写 release_note：处置、原因、main 提交（入参 observedBaseSha）、文件名（入参 changedFiles，
-- 不是数组就当空数组：合并冲突那条退回路不带文件名）、时刻（函数里的 t）。锚点是那句 update 的前半，次数 1。
select pg_temp.release_note_patch('clued_private.ci_train_batch_command_v2(clued_private.ci_nodes_v1,text,bigint,text,jsonb,jsonb)',
$a$set state='released',expires_at=least(t,q.deadline_at),queue_settlement=null$a$,
$r$set state='released',expires_at=least(t,q.deadline_at),queue_settlement=null,
        release_note=jsonb_build_object('disposition','released','reason',reason,'mainSha',payload->>'observedBaseSha',
          'files',case when jsonb_typeof(payload->'changedFiles')='array' then payload->'changedFiles' else '[]'::jsonb end,'at',t)$r$);
