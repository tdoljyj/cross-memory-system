-- 任务 5a93b325：列车托管路的数据库命令撞 3 秒语句超时（57014）返回 500。
-- 原因：settled 的 exception when others 接不住 query_canceled，整条 work_pending 抛错；队列候选查询对每条候选
-- 都做一次 head_claim（认领行、连接行各加一次 for share），命令末尾又对队列行判一遍。
-- 改法（只替换函数体，不建表、不建索引、不加列；不依赖 20261225011000，也不改它改过的两个函数）：
--   1. ci_train_queue_entries_v1 托管分支：先物化有效认领、已落地批，再连候选，最后只对候选做 head_claim。
--      非托管分支原样。
--   2. ci_train_command_v2 的 work_pending：主答复先算；settled 挪到最后算，并单独捕获 query_canceled 与其他错误，
--      没取到答 null（不是没有）。托管路去掉末尾的第二遍 head_claim；节点路保留。
-- 锚点每个必须恰好出现 1 次，否则报错停下；替换全部完成后只 execute 一次。

do $migration$
declare
  body text := replace(pg_catalog.pg_get_functiondef('whimwren_private.ci_train_queue_entries_v1(boolean,uuid,uuid,bigint,text,text)'::regprocedure),E'\r\n',E'\n');
  item record;
  found_count integer;
begin
  for item in
    select * from (values
      ($o$  return coalesce((
    select jsonb_agg(jsonb_build_object('work_key',r.work_key,'claim_id',r.claim_id,
      'state',case when r.n=1 then 'head' else 'waiting' end) order by r.n)
    from (
      select q.work_key,q.claim_id,row_number() over (order by coalesce(q.queued_at,q.expires_at),q.pr) n
      from whimwren_private.ci_train_work_v2 q
      join whimwren_private.work_claims_v1 c on c.user_id=q.user_id and c.claim_id=q.claim_id
      where q.user_id=u and q.project_id=p and q.repository_id=repo_id and q.target_branch=branch
        and q.action='merge_queue_join' and q.state='completed'
        and q.queue_settlement->>'admitted_by'='hosted'
        and q.queue_settlement->>'disposition' is distinct from 'discard'
        and c.status='ACTIVE' and c.expires_at>clock_timestamp()
        and c.hard_deadline_at>clock_timestamp()+interval '120 minutes'
        and whimwren_private.ci_train_head_claim_v2(q,repo) is not null
        and not exists(select 1 from whimwren_private.ci_train_batches_v2 b
          where b.user_id=q.user_id and b.project_id=q.project_id and b.repository_id=q.repository_id
            and b.target_branch=q.target_branch and b.state in ('landed','completed')
            and b.members @> jsonb_build_array(jsonb_build_object('pr',q.pr,'headSha',q.head_sha,
              'claimId',q.claim_id,'fence',q.claim_fence,'epoch',q.execution_epoch)))
    ) r),'[]'::jsonb);$o$,
       $n$  return coalesce((
    with live as materialized (
      select c.claim_id from whimwren_private.work_claims_v1 c
      where c.user_id=u and c.status='ACTIVE' and c.expires_at>clock_timestamp()
        and c.hard_deadline_at>clock_timestamp()+interval '120 minutes'
    ), landed as materialized (
      select m.v from whimwren_private.ci_train_batches_v2 b
      cross join lateral jsonb_array_elements(b.members) m(v)
      where b.user_id=u and b.project_id=p and b.repository_id=repo_id
        and b.target_branch=branch and b.state in ('landed','completed')
    ), candidate as materialized (
      select q as w from whimwren_private.ci_train_work_v2 q
      join live l on l.claim_id=q.claim_id
      where q.user_id=u and q.project_id=p and q.repository_id=repo_id and q.target_branch=branch
        and q.action='merge_queue_join' and q.state='completed'
        and q.queue_settlement->>'admitted_by'='hosted'
        and q.queue_settlement->>'disposition' is distinct from 'discard'
        and not exists(select 1 from landed x where x.v @> jsonb_build_object('pr',q.pr,
          'headSha',q.head_sha,'claimId',q.claim_id,'fence',q.claim_fence,'epoch',q.execution_epoch))
    )
    select jsonb_agg(jsonb_build_object('work_key',r.work_key,'claim_id',r.claim_id,
      'state',case when r.n=1 then 'head' else 'waiting' end) order by r.n)
    from (
      select (k.w).work_key,(k.w).claim_id,
        row_number() over (order by coalesce((k.w).queued_at,(k.w).expires_at),(k.w).pr) n
      from candidate k where whimwren_private.ci_train_head_claim_v2(k.w,repo) is not null
    ) r),'[]'::jsonb);$n$)
    ) as t(old_text, new_text)
  loop
    found_count := (length(body) - length(replace(body, item.old_text, ''))) / length(item.old_text);
    if found_count <> 1 then
      raise exception 'ci_train_queue_entries_v1_definition_mismatch: % occurrence(s), expected 1 of %', found_count, left(item.old_text, 80);
    end if;
    body := replace(body, item.old_text, item.new_text);
  end loop;
  execute body;
end $migration$;

revoke all on function whimwren_private.ci_train_queue_entries_v1(boolean,uuid,uuid,bigint,text,text)
  from public,anon,authenticated,service_role,clued_worker_gateway;

do $migration$
declare
  body text := replace(pg_catalog.pg_get_functiondef('whimwren_private.ci_train_command_v2(whimwren_private.ci_nodes_v1,text,jsonb)'::regprocedure),E'\r\n',E'\n');
  item record;
  found_count integer;
begin
  for item in
    select * from (values
      -- a. 主答复改为赋值；settled 不再在这里算。
      ($o$    if hosted then
      begin
        settled_rows:=whimwren_private.ci_train_settled_v1(n.user_id,n.project_id,repo_id,branch);
      exception when others then
        settled_rows:='[]'::jsonb;
      end;
    end if;
    return projection||jsonb_build_object('status','ok','policy_version',cfg->>'policy_version',$o$,
       $n$    projection:=projection||jsonb_build_object('status','ok','policy_version',cfg->>'policy_version',$n$),
      -- b. 删掉原 settled 键（改在末尾返回）。
      ($o$      'settled',coalesce(settled_rows,'[]'::jsonb),
$o$,
       $n$$n$),
      -- c. 末尾：settled 最后算，单独捕获；没取到答 null（不是没有）。
      ($o$    ),'[]'::jsonb));
  end if;

  if op in ('head_acquire','queue_acquire','queue_action_acquire') then$o$,
       $n$    ),'[]'::jsonb));
    if hosted then
      begin
        settled_rows:=whimwren_private.ci_train_settled_v1(n.user_id,n.project_id,repo_id,branch);
      exception when query_canceled or others then
        settled_rows:=null; -- 没取到，不是没有
      end;
    end if;
    return projection||jsonb_build_object('settled',settled_rows);
  end if;

  if op in ('head_acquire','queue_acquire','queue_action_acquire') then$n$),
      -- d. 托管路不再做第二遍 head_claim（同一条语句里刚判过、认领行和连接行已锁住）；节点路保留。
      ($o$and whimwren_private.ci_train_head_claim_v2(q,repo) is not null
          order by rank,q.pr limit 10$o$,
       $n$and case when hosted then true else whimwren_private.ci_train_head_claim_v2(q,repo) is not null end
          order by rank,q.pr limit 10$n$)
    ) as t(old_text, new_text)
  loop
    found_count := (length(body) - length(replace(body, item.old_text, ''))) / length(item.old_text);
    if found_count <> 1 then
      raise exception 'ci_train_command_v2_definition_mismatch: % occurrence(s), expected 1 of %', found_count, left(item.old_text, 80);
    end if;
    body := replace(body, item.old_text, item.new_text);
  end loop;
  execute body;
end $migration$;
