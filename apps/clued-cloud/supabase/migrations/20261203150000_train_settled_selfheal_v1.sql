-- clued-release: breaking 删批上限自增减（ci_train_batch_limit_v1 表与 limited/step/read 三个函数）：只有库内的 ci_train_command_v2 调它们，本迁移先把调用改掉再删；Worker 与任何 API 角色都不调（三函数与表对 API 角色全部 revoke）
-- 列车 V2 自愈（PLAN-train-verdict-on-pr-20261203 §2.7、§4 V2）＋批上限固定 5（PLAN-train-f-leftovers-20261203 D 项）。
-- V2：work_pending 对托管执行者另答 settled：近 24 小时结清的成员（退队的待办行连同 release_note；随批落地的成员连同落地的 S），
--   列车拍末据此对账，补写成员 head 上的 kooyumi-train-status（退队那一拍写检查失败、成员已离队离批时，下一拍从这里补）。
--   退队留痕 release_note 补上批号、S 与失败运行证据（入参 terminal：runId、attempt、checkName、checkRunId 等）。
-- D：批上限固定 5。ci_train_command_v2 里配置的 batch_max 改为常量 5（work_pending 仍答 batch_max=5），批命令直接走
--   ci_train_batch_command_v2；删 ci_train_batch_limit_v1 表与 limited/step/read 三个函数。
-- R1′：托管入队的 on conflict 换代时 deadline_at 照首次插入重置为 t，同一 head 退回后能重新入队。
-- 手法同前几份迁移：按锚点局部替换函数体（pg_get_functiondef 出的就是 create or replace），锚点次数不符即抛。

create function pg_temp.settled_patch(sig text, anchor text, replacement text, times integer default 1) returns void
language plpgsql as $$
declare body text:=pg_get_functiondef(sig::regprocedure);
begin
  if (length(body)-length(replace(body,anchor,'')))<>length(anchor)*times then
    raise exception 'train_settled_selfheal_patch_anchor_mismatch: % / %',sig,left(anchor,80); end if;
  body:=replace(body,anchor,replacement);
  execute body;
end $$;

-- D 1：配置里的批上限固定为 5（原来从批上限行读，没有行即 1）。
select pg_temp.settled_patch('clued_private.ci_train_command_v2(clued_private.ci_nodes_v1,text,jsonb)',
$a$  cfg:=cfg||jsonb_build_object('batch_max',clued_private.ci_train_batch_limit_read_v1(n.user_id,n.project_id,repo_id,branch));$a$,
$r$  cfg:=cfg||jsonb_build_object('batch_max',5);$r$);

-- D 2：批命令不再包一层调批上限，直接走批命令。
select pg_temp.settled_patch('clued_private.ci_train_command_v2(clued_private.ci_nodes_v1,text,jsonb)',
$a$    return clued_private.ci_train_batch_limited_v1(n,proof,repo_id,repo,cfg,payload);$a$,
$r$    return clued_private.ci_train_batch_command_v2(n,proof,repo_id,repo,cfg,payload);$r$);

-- D 3：删批上限的三个函数与表（调用方已在上面改掉）。
drop function clued_private.ci_train_batch_limited_v1(clued_private.ci_nodes_v1,text,bigint,text,jsonb,jsonb);
drop function clued_private.ci_train_batch_limit_step_v1(clued_private.ci_train_batches_v2,text);
drop function clued_private.ci_train_batch_limit_read_v1(uuid,uuid,bigint,text);
drop table clued_private.ci_train_batch_limit_v1;

-- V2 1：退队留痕补批号、S、失败运行证据与待办行代次（generation：重新入队会加一，settled 只认本代写的留痕）。
--   锚点是 M/20261203090000 写入的那句 release_note 的后半，次数 1。
select pg_temp.settled_patch('clued_private.ci_train_batch_command_v2(clued_private.ci_nodes_v1,text,bigint,text,jsonb,jsonb)',
$a$'files',case when jsonb_typeof(payload->'changedFiles')='array' then payload->'changedFiles' else '[]'::jsonb end,'at',t)$a$,
$r$'files',case when jsonb_typeof(payload->'changedFiles')='array' then payload->'changedFiles' else '[]'::jsonb end,'at',t,
          'batchId',k,'testSha',batch.test_sha,'generation',q.generation,
          'terminal',case when jsonb_typeof(payload->'terminal')='object' then payload->'terminal' end)$r$);

-- V2 2：近 24 小时结清的成员。
--   released：托管入队、已退回、带本代 release_note（批清理退回的那三种原因才写它；留痕的 generation 须等于待办行现在的
--     generation——重新入队后又经别的路退回时旧留痕不算，没有 generation 的旧留痕也不算）的待办行；带原因、受保护文件、留痕原文，
--     以及留痕里那一批的精简视图（列车渲染检查用到的几项：批号、base、S、父批、成员、登记的必需运行）。
--   landed：随批落地（落地对账已结清）的成员；mainSha 是该批的 S（推送落地即 main 指向 S）。
--   按时刻、PR 号排序；时刻取退回时刻或落地对账回执时刻。
create function clued_private.ci_train_settled_v1(u uuid,p uuid,repo_id bigint,branch text) returns jsonb
language sql volatile set search_path='' as $$
  select coalesce(jsonb_agg(row_value order by settled_at,pr),'[]'::jsonb) from (
    select jsonb_build_object('pr',q.pr,'headSha',q.head_sha,'state','released','reason',q.release_note->>'reason',
        'files',case when jsonb_typeof(q.release_note->'files')='array' then q.release_note->'files' else '[]'::jsonb end,
        'at',q.release_note->'at','releaseNote',q.release_note,
        'batch',(select jsonb_build_object('batchId',b.batch_id,'baseSha',b.base_sha,'testSha',b.test_sha,
            'parentBatchId',b.parent_batch_id,'members',b.members,
            'requiredRuns',clued_private.ci_train_required_runs_view_v2(b))
          from clued_private.ci_train_batches_v2 b where b.batch_id=q.release_note->>'batchId'
            and b.user_id=q.user_id and b.project_id=q.project_id)) row_value,
      (q.release_note->>'at')::timestamptz settled_at,q.pr
    from clued_private.ci_train_work_v2 q
    where q.user_id=u and q.project_id=p and q.repository_id=repo_id and q.target_branch=branch
      and q.action='merge_queue_join' and q.state='released' and jsonb_typeof(q.release_note)='object'
      and jsonb_typeof(q.release_note->'at')='string' and q.release_note->>'generation'=q.generation::text
      and (q.release_note->>'at')::timestamptz>clock_timestamp()-interval '24 hours'
    union all
    select jsonb_build_object('pr',(m.member_value->>'pr')::bigint,'headSha',m.member_value->>'headSha','state','landed',
        'mainSha',b.test_sha,'at',a.created_at,'batchId',b.batch_id),
      a.created_at,(m.member_value->>'pr')::bigint
    from clued_private.ci_train_batches_v2 b
    join clued_private.ci_train_landing_v2 l on l.batch_id=b.batch_id and l.state='settled'
    join public.clued_audit_receipts a on a.id=l.receipt_id
    cross join jsonb_array_elements(b.members) m(member_value)
    where b.user_id=u and b.project_id=p and b.repository_id=repo_id and b.target_branch=branch
      and b.state in ('landed','completed') and a.created_at>clock_timestamp()-interval '24 hours'
  ) settled
$$;
revoke all on function clued_private.ci_train_settled_v1(uuid,uuid,bigint,text)
  from public,anon,authenticated,service_role,clued_worker_gateway;

-- V2 3：work_pending 对托管执行者答 settled（节点答空数组）。settled 是辅助对账，出错只能“不做”：子块兜住任何异常答空数组，
--   不让整拍 work_pending 失败。
--   锚点一：M/20261130150000 声明 hosted 的那行，次数 1；锚点二：M/20261202120000 S7 1 留下的 work_pending 返回句开头，次数 1；
--   锚点三：M/20261202120000 S8 2 插入的 held 段开头，次数 1。
select pg_temp.settled_patch('clued_private.ci_train_command_v2(clued_private.ci_nodes_v1,text,jsonb)',
$a$  hosted boolean:=clued_private.ci_train_is_executor_v1(n.node_id);$a$,
$r$  hosted boolean:=clued_private.ci_train_is_executor_v1(n.node_id);
  settled_rows jsonb:='[]'::jsonb;$r$);
select pg_temp.settled_patch('clued_private.ci_train_command_v2(clued_private.ci_nodes_v1,text,jsonb)',
$a$    return projection||jsonb_build_object('status','ok','policy_version',cfg->>'policy_version',$a$,
$r$    if hosted then
      begin
        settled_rows:=clued_private.ci_train_settled_v1(n.user_id,n.project_id,repo_id,branch);
      exception when others then
        settled_rows:='[]'::jsonb;
      end;
    end if;
    return projection||jsonb_build_object('status','ok','policy_version',cfg->>'policy_version',$r$);
select pg_temp.settled_patch('clued_private.ci_train_command_v2(clued_private.ci_nodes_v1,text,jsonb)',
$a$'held',case when hosted then coalesce(($a$,
$r$'settled',coalesce(settled_rows,'[]'::jsonb),
      'held',case when hosted then coalesce(($r$);

-- R1′：同一 head 退回后可重新入队。托管入队（ci_train_executor_enqueue_v1）的 on conflict 只改 expires_at=t、不动 deadline_at，
--   deadline_at 仍是首次入队时刻，撞 ci_train_work_v2 的 check (expires_at<=deadline_at)，异常被函数兜住、答 not_queued，
--   退队的 PR 只能推新 head 才回得来。deadline_at 是这一代租约的期限：首次插入取 t（与 expires_at 同），节点路的 acquire
--   换代时也写 deadline_at=excluded.deadline_at；硬期限另在认领上（hard_deadline_at），不读它。这里照首次插入，换代即重置。
--   锚点是 M/20261130150000 那句 on conflict 的换代段，次数 1。
select pg_temp.settled_patch('clued_private.ci_train_executor_enqueue_v1(text,jsonb,jsonb)',
$a$generation=clued_private.ci_train_work_v2.generation+1,expires_at=t,state='completed',$a$,
$r$generation=clued_private.ci_train_work_v2.generation+1,expires_at=t,deadline_at=excluded.deadline_at,state='completed',$r$);

drop function pg_temp.settled_patch(text,text,text,integer);
