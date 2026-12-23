-- 节点告警：节点最新一拍已不带的告警不推（任务 e1d617af；设计 D:/w/tmp/PLAN-e1d617af-retention-false-alarm-20261211.md
-- 二.B、三“云端侧”；框架判定：框架内，修订 27 不变）。起因：升级途中节点报了一条 retention 告警（09:44:09 建行），
-- 09:45:09 最后一次报，告警只等 Worker 定时拍，09:50 照样推给 Owner。把沉默线搬到首推也挡不住（差 4 分 56 秒），
-- 所以不按阈值判，按“节点最新一拍还带不带它”判。
-- 20261210140000_owner_node_alerts_remind_v1 的契约第 2 条改为（其余各条不变）：
-- 2. 还在报 = 节点最新一拍带着它：心跳与告警行写在同一次调用里，liveness.last_heartbeat_at 与告警行 last_seen_at 取同一个
--    v_now（首次插入取 clock_timestamp()，不小于 v_now），所以写成 a.last_seen_at>=l.last_heartbeat_at；最新一拍还得在沉默线
--    silence_minutes 之内（节点已失联时普通告警不推，由失联行统一告知）。首推、再推都要求还在报；再推原条件（last_seen_at
--    在沉默线之内、上次送达已在窗口之外）保留。失联行（kind='node-silent'）照原判法，不受本条约束。
--    副作用：某一拍被拒而重发的裸拍会让其他告警短暂不满足，下一拍带上即恢复，只推迟不漏推。
-- 不改清理规则、心跳函数，不加唤醒。

create function pg_temp.current_patch(sig text,anchor text,replacement text) returns void
language plpgsql as $$
declare body text:=pg_get_functiondef(sig::regprocedure);
begin
  if (length(body)-length(replace(body,anchor,'')))<>length(anchor) then
    raise exception 'owner_node_alerts_current_patch_anchor_mismatch: %',anchor; end if;
  execute replace(body,anchor,replacement);
end $$;

-- 待通知：首推、再推前都要求节点最新一拍还带着这条 ----------------------------------------------------

select pg_temp.current_patch('public.clued_owner_notify_due_v1(text,jsonb)',
$a$      where exists(select 1 from clued_private.owner_notify_subscriptions_v1 s where s.user_id=a.user_id)
        -- 首推：建于窗口之内、还没送达过。$a$,
$r$      where exists(select 1 from clued_private.owner_notify_subscriptions_v1 s where s.user_id=a.user_id)
        -- 推送前节点最新一拍还带着这条（心跳与告警行同一 v_now）；失联行另有判法。
        and (a.kind='node-silent' or exists(select 1 from clued_private.ci_node_liveness_v1 l
          where l.node_id=a.node_id and a.last_seen_at>=l.last_heartbeat_at
            and l.last_heartbeat_at>v_now-v_silence))
        -- 首推：建于窗口之内、还没送达过。$r$);
