# hooks/ —— 端侧全局钩子的仓库托管与投影

端侧 AI 客户端（DSH / Codex / WorkBuddy …）的全局钩子文件（每会话自动注入的协议文本）不再由人工
摘编维护副本，而是**仓库托管、单向投影**：

- `hooks/consumer/<端>.md` 是协议文本的**唯一源**（source of truth）。修订只能经 PR 改源文件。
- 端侧文件（如 DSH 的 `%USERPROFILE%\.dsh\AGENTS.md`、`MEMORY.md`）是源的**投影副本**，由同步机制
  重发覆盖；端侧不回流（`sync-memory.py push` 已退役为只读拒绝，投影哈希校验兜底方向）。

## 机制组成

| 部件 | 位置 | 作用 |
|---|---|---|
| 源 | `hooks/consumer/dsh.md`（codex / workbuddy 占位） | 协议文本唯一源 |
| 配置 | 克隆根 `hook-projection.json`（gitignored，模板 `hooks/consumer/projection.example.json`） | 每克隆声明本端（`local: true`）的源与端侧目标 |
| 发射 | `scripts/sync-memory.py emit-hooks <端>`；`pull` 成功后自动刷新 local 端 | 源字节写端侧目标 + 写元数据 |
| 元数据 | 克隆根 `.hook-projection-<端>.json`（gitignored） | source_commit + 源 SHA-256 + emitted_at，供新鲜度判定 |
| 校验 | `sync-memory.py doctor` 钩子投影检查 | 元数据 source_commit 须为本地 HEAD 祖先；端侧哈希须等于源哈希；三要素关键词哨兵（版本真值核对 / 触发式 / 禁自动化） |

## 三态语义（doctor）

- **PASS**：元数据新鲜（source_commit 为 HEAD 祖先）且所有端侧目标哈希等于源哈希。
- **FAIL（阻断态）**：源已变而端侧漂移、端侧目标缺失、source_commit 非 HEAD 祖先、或关键词哨兵
  缺失。未修红不得读 canon 当依据、不得 push 代码；修复路径 = `pull`（自动重发）或 `emit-hooks <端>`。
- **NOT_CONFIGURED / SKIP**：`hooks/consumer/` 有源但本克隆配置未声明该端（未接入），不阻断；
  接入新机器 = 复制模板到克隆根 `hook-projection.json` 并跑 doctor 自检。

## 方向不变量

1. 仅仓库 → 端侧。端侧漂移的唯一修复是 PR 改源后重发；不得就地编辑端侧文件。
2. 条款内容不变量：投影只改「文本从哪来、如何保鲜」，不改 T0–T4 / L1–L6 / 触发式 / 禁自动化等
   条款本体（基线《架构基线文档-vNext-2.0.md》封版内容）。
3. 个人数据不入本轨：钩子源只含协议与纪律文本，个人数据仍只存 Whimwren（补编 v2）。

## 新端接入步骤

1. 在 `hooks/consumer/` 新增 `<端>.md`（从该端现行钩子迁移，修正过时引用）。
2. 各机器克隆根 `hook-projection.json` 增加该端条目（`local: true` 于负责发射的克隆）。
3. 跑 `python scripts/sync-memory.py emit-hooks <端>` 首次发射，再跑 `doctor` 须 PASS。
4. PR 合入后所有机器跑 `pull` 刷新投影；doctor 对未接入端保持 SKIP 不阻断。