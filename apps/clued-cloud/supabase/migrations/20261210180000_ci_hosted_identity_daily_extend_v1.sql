-- 托管身份：锚定连接按天顺延（任务 73ec65dd；简报 D:/w/tmp/BRIEF-73ec65dd-renew-now-20261210.md；框架修订 23 不变）。
-- 20261206090000_ci_hosted_identity_v1 第 5 条的续期门槛从“剩余不足 15 天”改为“剩余不足 29 天”：带证明的调用
-- 只要距上次顺延满一天，就把锚定连接的到期推到现在＋30 天。所以下一次调用即续上，此后剩余始终在 29～30 天。
-- 按天而不是每次调用：每次都写会让授权写锁（到期清扫与连接页共用）每次被取、version 每次加一（连接页按
-- base_version 改授权会撞 authorization_version_conflict）、只增的审计账本 authorization_audit_v12 每天多出上千行。
-- 其余不变：条件仍写在 UPDATE 里，并发两次只延一次；内层 RPC 出错整笔回滚，下一次成功的调用再延。

create function pg_temp.daily_extend_patch(anchor text,replacement text) returns void
language plpgsql as $$
declare body text:=pg_get_functiondef('public.clued_ci_hosted_rpc_v1(jsonb,text,jsonb)'::regprocedure);
begin
  if (length(body)-length(replace(body,anchor,'')))<>length(anchor) then
    raise exception 'ci_hosted_identity_daily_extend_patch_anchor_mismatch: %',anchor; end if;
  execute replace(body,anchor,replacement);
end $$;

select pg_temp.daily_extend_patch(
$a$  -- Registered. Extend the anchor's headless authorization when less than half of 30 days is left. The writer$a$,
$r$  -- Registered. Extend the anchor's headless authorization to 30 days from now once a day (less than 29 days left). The writer$r$);
select pg_temp.daily_extend_patch(
$a$  if found and v_old<v_now+interval '15 days' then$a$,
$r$  if found and v_old<v_now+interval '29 days' then$r$);
select pg_temp.daily_extend_patch(
$a$        and a.expires_at<clock_timestamp()+interval '15 days'$a$,
$r$        and a.expires_at<clock_timestamp()+interval '29 days'$r$);

notify pgrst,'reload schema';
