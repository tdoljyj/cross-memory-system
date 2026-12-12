-- clued-release: breaking 删 clued_merge_queue_v1/clued_merge_queue_ordering_set_v1：/merge-queue 页同 PR 改为只读列车视图
-- Task 53326f79 PR-C 迁移 3：合并排队页只读列车视图（clued_merge_train_view_v1），
-- 页面不再调 public.clued_merge_queue_v1 / public.clued_merge_queue_ordering_set_v1（app/merge-queue/page.tsx 同迁移删调用），
-- 这两个页用 RPC 随之删除。merge_queue_ordering_v1 与 D3-D6 全部保留（含 merge_queue_setting_view_v1：
-- 它只被这两个被删函数读，但按任务清单保留）。work_claim_merge_*、merge_slot_*、work_claim_ci_queue_join_v1 不动。
drop function if exists public.clued_merge_queue_ordering_set_v1(jsonb);
drop function if exists public.clued_merge_queue_v1(jsonb);
notify pgrst,'reload schema';
