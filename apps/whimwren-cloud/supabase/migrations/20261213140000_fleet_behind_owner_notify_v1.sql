-- 新版本超 12 小时没装齐的告警改由云端写（任务 01c42b11；设计 D:/w/tmp/PLAN-01c42b11-fleet-lag-alert-source-20261213.md 方案甲；
-- 框架判定：框架内，做法与 node-silent 相同，修订 27 不变）。起因：节点侧 fleet-lag 读的 train.nodes 在 PR-A 后无人写，
-- 全队每台装了含 PR-A 的包的节点都在报“核验不可用”的误报。20261210100000、20261210140000、20261211050000 的契约不变，补两条：
-- 7. 落后：云端按自己的节点表判，Worker 每一拍取待通知时写成 kind='fleet-behind' 的告警行。在册节点（不含 retired、revoked）
--    持有的包（fleet_node_package_v1 的 grantId）不是该用户最新封存包（fleet_seals_v1 的 current），而且那一包封存（sealed_at）
--    已满 12 小时（托管执行者占节点表一行但不装包，ci_train_is_executor_v1 的排除，同 20261204234000），就写一行：key=目标版本:节点号，text=新版本超 12 小时未装上 <版本>。是否在线不在这里判，交给 node-silent。
--    这一行只在“这一拍仍落后”时推（last_seen_at 取本次调用里写入或刷新的时刻，不早于 v_now）：节点装上新包、目标版本又变了，
--    旧行不再推；仍落后时每个推送窗口（source_window_hours）再推一次，同 20261210140000 的再推；落后已解除的行由每日清理删。
-- 8. 旧包节点升级前仍会报 kind='fleet-lag'（误报）：只在推送这一步滤掉，心跳入口不拒（坏 alerts 会整拍被拒，不能拖垮旧节点的心跳）。
-- 只改 clued_owner_notify_due_v1；不改表、不改心跳与清理函数。

create function pg_temp.fleet_behind_patch(sig text,anchor text,replacement text) returns void
language plpgsql as $$
declare body text:=pg_get_functiondef(sig::regprocedure);
begin
  if (length(body)-length(replace(body,anchor,'')))<>length(anchor) then
    raise exception 'fleet_behind_owner_notify_patch_anchor_mismatch: %',anchor; end if;
  execute replace(body,anchor,replacement);
end $$;

-- 写者：放在取 vapid 之前，与失联行同一位置。
select pg_temp.fleet_behind_patch('public.clued_owner_notify_due_v1(text,jsonb)',
$a$  select * into v_vapid from clued_private.owner_notify_vapid_v1 where id;$a$,
$r$  -- 落后：最新封存包封存已满 12 小时，在册节点持有的不是它。
  insert into clued_private.owner_node_alerts_v1(user_id,node_id,kind,key,text,reported_at)
    select n.user_id,n.node_id,'fleet-behind',t.version||':'||n.node_id::text,
      '新版本超 12 小时未装上 '||coalesce(clued_private.fleet_package_label_v1(t.version),t.version),v_now
    from clued_private.ci_nodes_v1 n
    cross join lateral (select s.grant_id,s.version,a.sealed_at from clued_private.fleet_seals_v1(n.user_id) s
      join clued_private.fleet_accepted_v1 a on a.grant_id=s.grant_id where s.classification='current') t
    where n.state not in ('retired','revoked') and n.revoked_at is null and not clued_private.ci_train_is_executor_v1(n.node_id)
      and t.sealed_at<=v_now-interval '12 hours'
      and (clued_private.fleet_node_package_v1(n.user_id,n.node_id)->>'grantId') is distinct from t.grant_id::text
    on conflict (node_id,kind,key) do update set last_seen_at=clock_timestamp();
  select * into v_vapid from clued_private.owner_notify_vapid_v1 where id;$r$);

-- 待通知：滤掉旧包节点上报的 fleet-lag；落后行只在这一拍仍落后时推。
select pg_temp.fleet_behind_patch('public.clued_owner_notify_due_v1(text,jsonb)',
$a$        and (a.kind='node-silent' or exists(select 1 from clued_private.ci_node_liveness_v1 l$a$,
$r$        and a.kind<>'fleet-lag'
        and (a.kind='node-silent' or (a.kind='fleet-behind' and a.last_seen_at>=v_now)
          or a.kind<>'fleet-behind' and exists(select 1 from clued_private.ci_node_liveness_v1 l$r$);
