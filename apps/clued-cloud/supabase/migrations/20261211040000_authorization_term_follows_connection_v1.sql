-- 授权来源期限跟随连接（任务 2b74075a；规划 D:/w/tmp/PLAN-2b74075a-term-follows-20261211.md 第 2 节；框架判定：框架内）。
-- 来源、内部授予与精确限制里“跟连接同寿”的期限，连接换新或延长时一起走，不再停在旧时刻：
--   (a) 普通轮换的包装把旧连接当时的期限传给克隆（原来传 null，12-05 的 >= 比较永不成立，全部被 least 截到旧期限）；
--   (b) 克隆时没有对应授予的精确限制（scope 类等）同样跟随：不早于旧期限的改为新连接期限，CI 续期路径一并受益；
--   (c) 连接期限变长时（托管身份按天顺延，以及今后任何延长连接的路径），不早于旧期限、未撤销的来源、授予与精确限制
--       一起延到新期限，单一来源：期限跟着连接走，各路径不用各自记得；只延长，不缩短，不复活已撤销的；
--   (d) 存量修复：仍有效的来源协议连接上，最晚来源期限早于连接期限的，把恰在该时刻到期的来源、授予与精确限制
--       改成连接期限并重建投影，每个连接一条审计；迁移调用一次，函数保留。
-- 只改函数与加触发器，数据只由 (d) 改；生产经 migrate-on-main 走发布工作流 migrate 模式，先加密备份。

create function pg_temp.term_patch(sig text,anchor text,replacement text,times integer default 1)
returns void language plpgsql as $$
declare def text:=pg_get_functiondef(sig::regprocedure); seen integer;
begin
  seen:=(length(def)-length(replace(def,anchor,'')))/length(anchor);
  if seen<>times then raise exception 'authorization_term_follows_patch_anchor_mismatch: % / %',sig,seen; end if;
  execute replace(def,anchor,replacement);
end $$;

-- (a) 克隆在截短旧授权之前执行（clued_headless_binding_issue_v1 的顺序），此刻读到的就是旧连接完整的原期限。
-- 与 20261119033000 同一写法：测试重放全链时后继迁移稍后才装，原函数不在就不建（否则后继的 create function 报已存在）。
do $wrap$
begin
  if to_regprocedure('clued_private.authorization_clone_sources_v2(uuid,uuid,jsonb,uuid)') is not null then
    execute $wrapper$create or replace function clued_private.authorization_clone_sources_v2(p_old uuid,p_new uuid,p_expected jsonb,p_receipt uuid)
      returns void language sql volatile security definer set search_path='' as $body$
        select clued_private.ci_renew_clone_sources_v1(p_old,p_new,p_expected,p_receipt,
          (select a.expires_at from clued_private.authorizations_v12 a where a.binding_id=p_old))
      $body$ $wrapper$;
  end if;
end $wrap$;

-- (b) 没有对应授予的精确限制：期限不早于旧连接的跟随新连接，已撤销或独立更短的原样照抄。
select pg_temp.term_patch('clued_private.ci_renew_clone_sources_v1(uuid,uuid,jsonb,uuid,timestamptz)',
$a$case when g.id is null then o.limits else$a$,
$r$case when g.id is null then case when o.limits->>'revoked_at' is null
         and (o.limits->>'expires_at')::timestamptz>=previous_expiry
         then o.limits||jsonb_build_object('expires_at',a.expires_at) else o.limits end else$r$);

-- (c) 连接延长时，同寿的来源、授予与精确限制跟着延长。只在期限变长、连接未撤销时触发；轮换宽限、到期清扫都是缩短，不触发。
-- 写锁与调用方同一把（authorization_writer_guard_v2 是会话内可重入的事务级 advisory 锁，托管续期已先持有）。
-- 被延长的行里有已过期的，投影可能在它过期后重建过、少了这部分，才重建；都还有效时投影本就包含它们，不重建。
create function clued_private.authorization_term_follows_connection_v1() returns trigger
language plpgsql security definer set search_path='' as $$
declare stale boolean;
begin
  if new.revoked_at is not null or new.expires_at<=old.expires_at then return null; end if;
  perform clued_private.authorization_writer_guard_v2(new.owner_id);
  stale:=exists(select 1 from clued_private.authorization_sources_v2 s where s.binding_id=new.binding_id and s.revoked_at is null
      and s.expires_at>=old.expires_at and s.expires_at<new.expires_at and s.expires_at<=clock_timestamp())
    or exists(select 1 from clued_private.development_grants_v14 g where g.binding_id=new.binding_id and g.revoked_at is null
      and g.expires_at>=old.expires_at and g.expires_at<new.expires_at and g.expires_at<=clock_timestamp());
  update clued_private.authorization_sources_v2 set expires_at=new.expires_at
    where binding_id=new.binding_id and revoked_at is null and expires_at>=old.expires_at and expires_at<new.expires_at;
  update clued_private.development_grants_v14 set expires_at=new.expires_at
    where binding_id=new.binding_id and revoked_at is null and expires_at>=old.expires_at and expires_at<new.expires_at;
  update clued_private.authorization_resource_overrides_v2 set limits=limits||jsonb_build_object('expires_at',new.expires_at)
    where binding_id=new.binding_id and limits->>'revoked_at' is null and jsonb_typeof(limits->'expires_at')='string'
      and (limits->>'expires_at')::timestamptz>=old.expires_at and (limits->>'expires_at')::timestamptz<new.expires_at;
  if stale and exists(select 1 from clued_private.authorization_source_bindings_v2 where binding_id=new.binding_id) then
    perform clued_private.authorization_rebuild_projection_v2(new.binding_id);
  end if;
  return null;
end $$;

-- (d) 存量修复。来源写入时一律取连接当时的期限，所以“最晚来源期限早于连接期限”只会是轮换截短或延长滞后留下的；
-- 恰在最晚时刻到期的那些就是被截的，改回连接期限；独立更短的不等于该时刻，不动。已因来源过期失效的令牌随之恢复：
-- 连接本身仍有效，跟连接同寿是应有结果。
create function clued_private.authorization_term_follow_repair_v1() returns integer
language plpgsql volatile security definer set search_path='' as $$
declare r record; n integer:=0;
begin
  for r in
    select a.binding_id,a.owner_id,a.expires_at term,a.request_id,a.version,
      (select max(s.expires_at) from clued_private.authorization_sources_v2 s
        where s.binding_id=a.binding_id and s.revoked_at is null) cut
    from clued_private.authorizations_v12 a
    join public.clued_agent_bindings b on b.id=a.binding_id
    where a.revoked_at is null and a.expires_at>clock_timestamp() and b.revoked_at is null
      and exists(select 1 from clued_private.authorization_source_bindings_v2 sb where sb.binding_id=a.binding_id)
      and not exists(select 1 from clued_private.binding_retirements_v1 gone where gone.binding_id=a.binding_id)
    order by a.binding_id
  loop
    continue when r.cut is null or r.cut>=r.term;
    perform clued_private.authorization_writer_guard_v2(r.owner_id);
    update clued_private.authorization_sources_v2 set expires_at=r.term
      where binding_id=r.binding_id and revoked_at is null and expires_at=r.cut;
    update clued_private.development_grants_v14 set expires_at=r.term
      where binding_id=r.binding_id and revoked_at is null and expires_at=r.cut;
    update clued_private.authorization_resource_overrides_v2 set limits=limits||jsonb_build_object('expires_at',r.term)
      where binding_id=r.binding_id and limits->>'revoked_at' is null and jsonb_typeof(limits->'expires_at')='string'
        and (limits->>'expires_at')::timestamptz=r.cut;
    perform clued_private.authorization_rebuild_projection_v2(r.binding_id);
    insert into clued_private.authorization_audit_v12(owner_id,binding_id,request_id,operation,version,selected)
      values(r.owner_id,r.binding_id,r.request_id,'term_follow_repair',r.version,
        jsonb_build_object('from',r.cut,'to',r.term,'task','2b74075a'));
    n:=n+1;
  end loop;
  return n;
end $$;

-- authorization_clone_sources_v2 是替换既有函数，权限沿用原有，这里不重授也不收。
revoke all on function clued_private.ci_renew_clone_sources_v1(uuid,uuid,jsonb,uuid,timestamptz),
  clued_private.authorization_term_follows_connection_v1(),
  clued_private.authorization_term_follow_repair_v1()
  from public,anon,authenticated,service_role;

-- 触发器与存量修复都依赖来源表（20261014044323 建）；测试重放全链时会跳过那批后继迁移，表不在则无可跟随、无可修，两者一起不做。
-- 生产库一定有这些表，行为不变。
do $guard$
begin
  if to_regclass('clued_private.authorization_source_bindings_v2') is not null then
    create trigger authorization_term_follows_connection_v1 after update of expires_at on clued_private.authorizations_v12
      for each row when (new.expires_at>old.expires_at and new.revoked_at is null)
      execute function clued_private.authorization_term_follows_connection_v1();
    perform clued_private.authorization_term_follow_repair_v1();
  end if;
end $guard$;

drop function pg_temp.term_patch(text,text,text,integer);
