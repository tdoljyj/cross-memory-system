# 减少恢复会话读取量：设计（缺陷 06f340c3 第二步）

状态：A、B 已实现（迁移 `20261231220000_resume_read_scope_reduction_v1.sql`），尚未上线，整条恢复会话的耗时未实测。数据取自生产库只读查询，2026-12-31 约 21:40–22:10（北京时间）。

## 问题

- 恢复会话这条语句（`whimwren_mcp_restore`）在 `pg_stat_statements` 里：440 次，平均 1.57 s，最大 3.0 s（上限 3 s），平均每次读约 5.8 万个缓冲页，磁盘读约 5 页。
- 所以主要开销是热缓存里的重复读取和 CPU，不是冷读磁盘。此前“冷读是主因”的推断不成立。
- 第一步（超时自动重试一次，PR #2199）只缓解，不减少读取量。

## 实测

连接 `9edbae51`（有 v12 授权、来源绑定，15 个可读范围，本项目名下 3 个在手认领任务）。函数单测为同一连接内第二次执行。

| 部分 | 缓冲页 | 耗时 |
|---|---:|---:|
| `binding_read_scopes_v2` 一次 | 10,093 | 83 ms |
| 同样 15 个范围只校验 `read`（对照查询） | 1,942 | 13 ms |
| `decision_notice_live_v1` | 31,294 | 258 ms |
| `authoritative_current_action_v1` | 8,705 | 38 ms |
| `currentness_vector` | 9,053 | 30 ms |
| 待归档事件计数（单条查询，再次执行） | 4,617 | 214 ms |
| 阻塞事件载体（项目 + 全局） | 1,009 | 31 ms |

## 原因

1. `binding_read_scopes_v2` 对每个范围调用 `authorization_effective_actions_v13`，后者把该范围的全部动作（audit、close、read、restore、write）逐个校验一遍。这里只用到 `read`。
2. `decision_notice_live_v1` 在 `cross join lateral` 里直接调用 `binding_read_scopes_v2`，每个认领任务行算一次。3 个任务时读 31,294 页，约为单次的 3 倍。多个会话共用一个连接时，认领越多，恢复越慢。
3. 一次恢复里还有别处再算：常驻约束查询 1 次、决定冲突查询最多 1 次、`decision_notice_push_v1` 的近 3 天决定 1 次。按本连接当前状态合计约 5–6 次（按代码推断，没有逐次计数）。

提醒开关只在本项目打开（`remind`），第 2 点和 push 那一次只影响开了提醒的项目。

## 方案

### A. 决定提醒里只算一次（先做）

`decision_notice_live_v1` 里把 `whimwren_private.binding_read_scopes_v2(p_user,p_binding)` 改为 `(select whimwren_private.binding_read_scopes_v2(p_user,p_binding))`。

- 结果不变：同一语句内同样参数的 STABLE 函数。
- 预计（未实测）：本连接从约 31k 页降到约 11k 页，少约 0.17 s。

### B. 计算可读范围时只校验 `read`

新增一个只回答“这个连接能不能读这个范围”的私有函数，`binding_read_scopes_v2` 改用它。`authorization_effective_actions_v13` 本身不改，其他调用方不受影响。

新函数必须逐条保留现有判断：

- 绑定行 `for share`；不存在、已撤销、已过期 → 否。
- 授权条目存在且 `actions` 含 `read`。
- `context_keys` 含该范围或 `*`。
- 绑定 `scopes` 含 `context:read`。
- 调 `authorization_assert_entry_v12(..., 'read')`，只捕获 `insufficient_privilege`。

已知行为差异：以前校验其他动作时若抛出非 42501 的错误会使整个调用失败，改后不会再校验这些动作。

- 收益：单次约 10k 页 → 约 2k 页。搜索、上下文包、导出等其他调用方同样受益。
- 风险：这是授权判断。需要新旧结果逐连接一致的测试（含撤销、过期、来源绑定、覆盖限制、无 `context:read`、`contexts:*` 与 `:future` 条目），并做独立审查。

### 合起来

本连接每次恢复花在可读范围上的读取，从约 5–6 万页降到约 1 万页以内，预计省 0.35–0.45 s（按单次实测推算，未整条实测）。

## 不做

- 调大 3 秒超时（任务要求不做）。
- 在各层之间传递一次算好的范围列表：A、B 之后剩余收益小，改动面大。

## 以后再看

A、B 上线后重新测，再决定是否处理：`currentness_vector` 与 `authoritative_current_action_v1`（其中 `execution_intent_error_v2` 单次约 5.6k 页且被重复调用）、卡在事件 1040 的旧归档边界。

## 不能保证什么

两项只缩短耗时，不能证明超时归零。发布迁移期间备份、并发排队造成的超时仍可能出现。是否达标仍按任务验收：上线后连续 24 小时，重试后仍失败次数为 0。

## 实现注意

- 线上函数定义经过多次动态改写，与迁移文件里的静态文本不一致。新迁移要以线上 `pg_proc.prosrc` 为准，并校验改写前的内容符合预期。
- 需要数据库迁移，合入即随发布进生产。合入前先告诉 Owner。
- 只改函数，不建表和索引。当前库约 439 MB，容量门 445.6 MB。
- 验证：上线前后对同一连接跑上表的 `explain (analyze, buffers)`；对比 `pg_stat_statements` 里恢复语句的平均缓冲页和耗时。
