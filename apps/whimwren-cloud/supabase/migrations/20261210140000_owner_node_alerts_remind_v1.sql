-- 节点告警：问题还在就每天再推一次（任务 d324c74e；设计 D:/w/tmp/PLAN-d324c74e-alerts-remind-20261210.md 方案丙“云端侧”；
-- 框架修订 27 不变，本迁移只定节奏）。20261210100000_owner_node_alerts_v1 的契约第 1、3、4、5 条不变，第 2、6 条改为：
-- 2. 告警行按 (节点, kind, key) 去重：节点在问题成立期间每拍都报，只写一行；同 key 再报刷新 last_seen_at，正文 text 换成
--    这一拍的（再推时说的是现在的情况；reported_at 仍是第一次报的时刻）。一行告警的推送：
--    首推：建于推送窗口（source_window_hours）之内、还没送达过（失联行另照原判法：这一段失联没结束）；
--    再推：节点还在报（last_seen_at 在沉默线 silence_minutes 之内），且上次送达（last_sent_at，旧行没有就用 first_sent_at；
--    从没送达过就用 created_at）已在推送窗口之外。所以问题还在就每个窗口（每天）最多再推一次；节点不报了就不再推。
--    失联行的 last_seen_at 不刷新（写入即定），过了沉默线就不再满足“还在报”，只推第一次。两值都取自 ci_failover_rules_v1()。
--    送达照记 owner_notify_deliveries_v1：first_sent_at 只写一次，last_sent_at 每次送到（至少一台设备收下）都更新。
-- 6. 保留（retention-classes.json 里 class=rule）：每段失联、每个新 key 各一行，由每日清理 retention_sweep_v1 调
--    retention_rule_owner_node_alerts_v1 删节点最后一次报（last_seen_at）已在推送窗口外的行（清理函数不改）。节点每拍还在报的行
--    不删，它的每日提醒由上面的“再推”给，不靠删掉再插成新行；删掉的行早已不满足首推与再推（建于、最后一次报都在窗口外），
--    节点以后又报是又一次发生，插成新行首推。送达记录随告警行级联删。

-- 1. 送达记录加上次送达时刻 ----------------------------------------------------------------------

alter table clued_private.owner_notify_deliveries_v1 add column last_sent_at timestamptz;

create function pg_temp.remind_patch(sig text,anchor text,replacement text) returns void
language plpgsql as $$
declare body text:=pg_get_functiondef(sig::regprocedure);
begin
  if (length(body)-length(replace(body,anchor,'')))<>length(anchor) then
    raise exception 'owner_node_alerts_remind_patch_anchor_mismatch: %',anchor; end if;
  execute replace(body,anchor,replacement);
end $$;

-- 2. 心跳：同 key 再报，正文换成这一拍的 ------------------------------------------------------------

select pg_temp.remind_patch('clued_private.ci_node_heartbeat_v1(public.clued_agent_bindings,jsonb)',
$a$      on conflict (node_id,kind,key) do update set last_seen_at=v_now;$a$,
$r$      on conflict (node_id,kind,key) do update set last_seen_at=v_now,text=excluded.text;$r$);

-- 3. 回报送达：告警每次送到都记上次送达时刻 ---------------------------------------------------------

select pg_temp.remind_patch('public.clued_owner_notify_report_v1(text,jsonb)',
$a$      insert into clued_private.owner_notify_deliveries_v1 as d(alert_id,first_sent_at,devices,last_error,updated_at)
        values(v_id,case when v_sent>0 then v_at end,v_sent,v_item->>'error',v_at)
        on conflict (alert_id) do update set first_sent_at=coalesce(d.first_sent_at,excluded.first_sent_at),$a$,
$r$      insert into clued_private.owner_notify_deliveries_v1 as d(alert_id,first_sent_at,last_sent_at,devices,last_error,updated_at)
        values(v_id,case when v_sent>0 then v_at end,case when v_sent>0 then v_at end,v_sent,v_item->>'error',v_at)
        on conflict (alert_id) do update set first_sent_at=coalesce(d.first_sent_at,excluded.first_sent_at),
          last_sent_at=case when v_sent>0 then v_at else d.last_sent_at end,$r$);

-- 4. 待通知：首推或再推 ------------------------------------------------------------------------------

select pg_temp.remind_patch('public.clued_owner_notify_due_v1(text,jsonb)',
$a$      where a.created_at>v_now-v_window
        and exists(select 1 from clued_private.owner_notify_subscriptions_v1 s where s.user_id=a.user_id)
        and not exists(select 1 from clued_private.owner_notify_deliveries_v1 d
          where d.alert_id=a.id and d.first_sent_at is not null)$a$,
$r$      where exists(select 1 from clued_private.owner_notify_subscriptions_v1 s where s.user_id=a.user_id)
        -- 首推：建于窗口之内、还没送达过。
        and ((a.created_at>v_now-v_window
            and not exists(select 1 from clued_private.owner_notify_deliveries_v1 d
              where d.alert_id=a.id and d.first_sent_at is not null))
          -- 再推：节点还在报，上次送达（从没送达过就按建行时刻）已在窗口之外。
          or (a.last_seen_at>v_now-v_silence
            and coalesce((select coalesce(d.last_sent_at,d.first_sent_at) from clued_private.owner_notify_deliveries_v1 d
              where d.alert_id=a.id),a.created_at)<v_now-v_window))$r$);
