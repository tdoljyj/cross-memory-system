-- 重装等 UAC 的告警插入即唤醒（任务 01c80946；设计 D:/w/tmp/PLAN-01c80946-uac-owner-notice-20261211.md 三.1“云端”；
-- 框架判定：框架内，修订 27 §2.2 第 6 条，不加通道）。起因：节点从投递到弹 UAC 约 80 秒（TURING 12-11 18:53 投递、
-- 18:54:22 consent.exe 起来），告警行没有唤醒，只等 Worker 定时拍 */10，Owner 只能撞见弹窗。
-- 契约：
-- 1. 只有 kind='fleet-reinstall' 的告警行插入、事务提交时唤醒一次，做法同确认请求的 owner_notify_wake_v1
--    （20261206100000）：提交时重读本行，依次核唤醒地址、Owner 有设备、net.http_post 在，向那个地址发一个空的 POST。
-- 2. 同一 key 每拍再报走 on conflict do update，不触发 after insert，不再唤醒；推送次数照旧由待通知与送达记录管
--    （首推一次、每天再推一次，最新一拍还带着才推）。
-- 3. 其他 kind 不唤醒：retention 之类可能一闪而过，照旧等定时拍（20261211050000 的判断不变）。
-- 4. 整段包在异常里：唤醒出错只是不唤醒，不挡心跳；pg_net 的请求随事务提交才发，回滚就不发。
-- 不改心跳函数、待通知、送达、清理规则。

create function clued_private.owner_node_alert_wake_v1() returns trigger
language plpgsql security definer set search_path='' as $$
declare v_url text; v_user uuid;
begin
  begin
    -- 提交时重读本行：同一事务里已删掉的行不唤醒。
    select a.user_id into v_user from clued_private.owner_node_alerts_v1 a where a.id=new.id;
    if not found then return null; end if;
    select w.wake_url into v_url from clued_private.owner_notify_wake_url_v1 w where w.id;
    if v_url is null then return null; end if;
    if not exists(select 1 from clued_private.owner_notify_subscriptions_v1 s where s.user_id=v_user) then
      return null; end if;
    if not exists(select 1 from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid=p.pronamespace
        where n.nspname='net' and p.proname='http_post') then return null; end if;
    perform net.http_post(v_url,'{}'::jsonb);
  exception when others then null;
  end;
  return null;
end $$;
revoke all on function clued_private.owner_node_alert_wake_v1() from public,anon,authenticated,service_role,clued_worker_gateway;

create constraint trigger owner_node_alert_wake_v1 after insert on clued_private.owner_node_alerts_v1
  deferrable initially deferred for each row when (new.kind='fleet-reinstall')
  execute function clued_private.owner_node_alert_wake_v1();
