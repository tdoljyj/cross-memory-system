-- clued-release: shrink 只建一个小索引，替代 work_claims_v1 的反复全表扫描
set local lock_timeout = '5s';
create index work_claims_v1_task_fence_idx on whimwren_private.work_claims_v1 (user_id, task_id, fence);
