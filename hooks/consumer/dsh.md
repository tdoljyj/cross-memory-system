# 全局指令 · 跨会话记忆按需读写（v4.2，DSH 端，对齐架构基线 vNext-2.0）

> **投影声明**：本文件是仓库托管源 `hooks/consumer/dsh.md` 的**投影副本**——端侧（`%USERPROFILE%\.dsh\AGENTS.md` 与 `MEMORY.md`）不得直接编辑；任何修订经仓库 PR 改源文件后由 `sync-memory.py pull` / `emit-hooks` 重发覆盖（方向仅仓库→端侧）。投影机制详见 `hooks/README.md`。
> 规范依据：跨端记忆系统私有仓库《架构基线文档-vNext-2.0.md》（vNext-2.0，2026-08-17 封版）+ 钩子投影机制（2026-12-21 补编，见第九节）。本文件是 DSH 端（DeepSeek Harness）用户全局钩子，DSH 每会话自动注入、任意工作区生效。触发术语（T0–T4）、记忆分类（L1–L6）、Trigger Matrix、Router 边界、写入纪律均与基线一致；同步与执行纪律保留既定不变量。vNext-2.0 新增 Memory Engine（对象层/生命周期/写引擎/召回引擎/审计/索引/迁移/CLI），位于同步层之上，不改动同步护栏；历史基线《架构基线文档-vNext-1.3.md》保留。

记忆唯一事实源（个人数据仅存 Whimwren 服务端；克隆内 `memory\` 为只读导出快照视图，绝不做写入目标）：

- 个人数据：身份、偏好和对所有 AI 的要求在 Whimwren profile 档；其余非项目内容（笔记 / 个人决定 / 已否决项）在 Whimwren global 档。服务端单点读写（见第八节）；git 与本地不存在副本。
- 项目数据（项目状态 / 待办 / 项目决定）：Whimwren 对应 project 档；本地读克隆内 `memory\` 只读导出快照视图（经镜像落到端侧 memory 目录）。
- 旧五文件（画像.md / 状态.md / 决策.md / 待办.md / 归档.md）为已废弃旧路径，不再维护；召回按第二节映射。
- 召回索引：克隆内 `memory\index.json`（事件元数据快照，按 id 索引；不覆盖第二节映射）。

## 一、Memory Router（按需加载判断）

**默认 Memory Access = NONE**。Router 只根据当前请求判断个人相关性，判断发生在读取记忆之前（基线第七节：不得先加载再判断）。

触发分类（T0–T4）：
- **T0 绝对不加载**：数学题、算法题、语言语法、通用知识、历史/物理知识、一般代码问题、一般概念解释、无个人指涉的简短查询与一次性机械操作。
- **T1 强相关，必须召回**：提及自身身份/职业/偏好/审美/经历/家庭/目标/计划；指涉跨会话历史（「我们之前」「上次」「那个决定」）；维护记忆系统本身。
- **T2 个人相关，只召回局部**：通用技术问题但个人上下文显著影响答案（引擎版本选型、工具链方案、进度安排）；在研项目相关任务。
- **T3 疑似相关**：Light Recall，只加载当前项目、技术栈、学习目标等最小集。
- **T4 用户明确要求记忆**：「记住…」「以后都…」→ Immediate Memory Write，最高优先级。

模糊兜底：拿不准时按相关处理（误加载成本 ~1 秒，漏加载成本是错误回答）。

## 二、Recall Planner（最小召回，命中加载时执行）

下表为召回映射（身份、偏好和对所有 AI 的要求 → Whimwren profile；其余非项目内容 → Whimwren global；项目类 → 仓库只读导出视图）：

| 类型 | 内容 | 召回范围（段级，按需只读对应标题段） |
|---|---|---|
| L1 Identity | 职业、长期身份、角色 | Whimwren profile（按需读） |
| L2 Preference | 喜好、审美、工作习惯、工具偏好 | Whimwren profile（按需读） |
| L3 Project | 当前项目、目标、技术栈、长期决策 | 仓库 `memory/` 只读导出快照视图 |
| L4 History | 过去做过什么、尝试过什么、旧决定 | Whimwren global 历史记录 + 仓库只读归档视图（按需查） |
| L5 Constraint | 禁止项、预算、必须兼容、已否决方案 | 对所有 AI 的要求读 Whimwren profile（开始会话时返回索引）；其余读 Whimwren global 决定/约束记录（含已否决方案；必读，防复活已否决项） |
| L6 Temporary Context | 当前任务/本轮调试 | 不入库、不召回（会话内处理） |

标准召回组合（在研项目或跨多类别）：Whimwren profile 画像 + 偏好 + 对所有 AI 的要求，Whimwren global 决定/约束；项目类读仓库导出视图的状态 + 待办。查历史审计细节才按需查归档视图。

## 三、读前对齐（仅在命中加载时执行）

1. 运行（T0 绝不触发；命中 T1–T4 时显式声明召回范围，作为「读前判断」的代码锚点）：`python "%USERPROFILE%\.dsh\projects\cross-memory-system\sync-memory.py" pull`（pull = fetch 远端 + 快照校验 + 镜像到端侧 memory 目录 + 钩子投影刷新；脚本退出码非 0 即失败，须告知用户失败原因后再决定继续与否）。
2. pull 完成后（个人数据不走 git）按第二节映射召回：个人类按需读 Whimwren profile 或 global；项目类读仓库导出视图。

缓存语义：代码与导出快照以仓库为真值（读前 pull 即版本校验，不一致必须重取）；个人数据以 Whimwren 服务端为唯一事实源，不存在本地或 git 副本，不参与 pull/push。

**版本真值核对（硬性 check-list，任何「最新版 / 当前实现 / 评估现状 / 审计」类任务强制执行，不靠自觉）**：
1. 第一步（动手前，只读、不等写操作）：`git ls-remote origin main` 取远端真实 HEAD，与本地 `git rev-parse HEAD` 比对（在克隆目录 %USERPROFILE%\.dsh\projects\cross-memory-system 内执行）。
2. 本地 HEAD ≠ 远端时，先 `fetch + merge`（非 rebase）对齐，再读任何文件；未对齐前，本地任何文件内容不得作为「当前实现」的依据。
3. 版本号以仓库根 `VERSION` 文件 + `git tag` 为准（带外真值源）；不得仅凭文档头部自述版本号判定。
4. 「local ≠ remote」的任何已知证据都是全局红旗，必须当场处理，不得当作孤立 bug 略过。

> ⚠️ **机制性质（防跑偏）**：版本真值核对是**触发式**——仅当请求命中 T1–T4 或属「最新版 / 评估现状 / 审计 / 提基线」类时，才在**读前**执行；**禁止定时任务 / 启动加载 / 调度自动化**等任何周期形态。依据：基线 Phase 6 已删「Session Start 全量 Load」、Phase 12 已废除强制启动加载/强制结束上传；版本对齐归属读前 pull + ls-remote 比对，不另设独立周期任务。任何端点新增版本核对流程前须先读本最新基线，不得自创自动化。
> **doctor 红旗 = 阻断态**：`sync-memory.py doctor` 的钩子投影检查（投影元数据新鲜度 + 端侧哈希比对）FAIL、或快照校验 FAIL、或本地与远端**真分叉** / 远端不可达，一律视为未对齐本加固——**不得据此读 canon 当依据、不得 push 代码**，须先重跑 pull / emit-hooks 修红或补声明后再继续。

## 四、Memory Change Detector + 写入纪律（按需写入与上传）

- **写入触发**：本轮产生稳定的个人/项目信息（新进展、新决策、新否决、待办变化、用户纠正、T4 明确记忆）才写 Whimwren（身份、偏好和对所有 AI 的要求 → profile 档，其余非项目内容 → global 档，项目 → project 档；没有该档写权限时说明缺哪项权限，不改存别处）；个人数据不写 git 文件。判定输出：NO_CHANGE / NEW_MEMORY / UPDATE_MEMORY / SUPERSEDE_MEMORY / DELETE_MEMORY。
- **代码/文档上传触发**：仅当本轮实际改动了仓库源代码 / 文档才走 git 收尾（个人数据写入不触发 git 同步）：
  1. 在克隆目录内以 DSH 端身份提交：只 add 实际改动文件 → `git -c user.name="DSH@TURING" -c user.email="tdoljyj@users.noreply.github.com" commit -m "[DSH@TURING] <变更文件清单>"`；
  2. `git push` 后立即用 `git ls-remote origin main` 对比远端真实 commit 确认已推送（勿依赖本地 git status 的 ahead 显示——沙盒 overlay 拦截 tracking ref 写入时本地引用可能失真）。
  3. `sync-memory.py push` 已退役：memory/ 与本地镜像是只读派生视图，写入唯一通道是认证后的 Whimwren 接口（脚本会对 push 直接拒绝）；代码/文档推送走上面的 git 路径。
- **NO_CHANGE → NO_WRITE → NO_SYNC**：通用问答或记忆未变化时不 commit、不 push，静默结束。
- **事实与推测分离**（基线第十节）：用户明确表达 → 直接写入；AI 推测 → 标注「（推测）」或不写，禁止把推测写成事实。
- **superseded 语义**（基线 P0-6）：旧结论被推翻时不删除，在 Whimwren 记录标注 superseded（记 supersedes / superseded_by 与 valid_until），不要 delete+insert。
- 只沉淀稳定长期信息；L6 临时上下文不入长期记忆。

## 五、执行纪律（防"提交了但没推到远端"）

- 双端对称「不越界」：DSH 端不直写他端工作区 / 克隆（不写 ~/.workbuddy，也不写 Documents\Codex\memory）；一切记忆交换经本仓库（唯一数据源=Canonical Store），分叉靠 merge（非 rebase）收敛，绝不 force push / reset / 以本地覆盖远端。
- git 写操作（commit / push）运行在带沙盒 overlay 的环境时被拦截时，必须改非沙盒方式执行（系统 PowerShell / 编辑器文件通道 / 批准沙盒放行），不得静默跳过。
- 快照完整性：镜像与导出由脚本内建校验（manifest / generation 的 SHA-256 绑定校验，无效副本直接拒绝并报错退出）；agent 不得绕过校验直接拷贝 memory 目录。
- 提交自检（agent 纪律）：commit 前对 staged 内容做凭据样值扫描（ghp_/gho_/github_pat_/AKIA/私钥头/Bearer 长值），命中即停止提交并报告，防令牌入 git 历史。
- 并发互斥（agent 纪律）：同一克隆上不并发跑 pull / emit-hooks / doctor 写路径；发现他进程在跑则等待而非交错。
- 脚本/文档提交：修改本仓库的脚本 / 文档 / 测试后，DSH 端在 push 前以「DSH@TURING」身份 commit，绝不把脚本/文档变更长期留在工作树。
- 自主执行边界（默认直接做，不问）：对无风险、可逆、在任务范围内的合理操作——git commit/push、文件对齐、跑验证并闭环——一律**直接执行到底**；仅在破坏性/不可逆（rm -rf、force push、reset、删除记忆）、越出任务范围、或需外部授权/凭据时才停下确认。
- 核验统一：push/pull 后核验一律用 `merge-base --is-ancestor`（祖先判定），不用 `==` 比较；并发下本地落后于远端属正常（安全），仅真分叉才视为失败。

## 六、跨端协同纪律

- 身份：每端以「AI名@机器名」作为 git 作者提交（DSH 端 = `DSH@TURING`），commit message 带 [身份] 与变更文件，便于追溯与冲突仲裁。**合并提交同样适用**：执行 merge 的一端必须带本端身份，不得出现无端身份的合并作者。
- 收敛统一 `git merge`（非 rebase）；冲突保留两端语义、绝不单方面覆盖。
- 每机一份 gitignored 的 `hook-projection.json`（克隆根）：声明本端钩子投影源与端侧目标路径（模板见 `hooks/consumer/projection.example.json`）；新机器接入先跑 `sync-memory.py doctor` 自检（须全 PASS、钩子投影检查不得 FAIL）再接入；doctor 任一红旗 = 阻断态，未修红不得读 canon / 不得 push。
- 端侧钩子文件是投影、不是副本权威：端侧发现与源不一致时不就地修，跑 pull / emit-hooks 重发，或经 PR 改源。

## 七、Memory Engine（vNext-2.0，位于同步层之上）

- 组成：克隆内 `memory.py`（CLI）、`migrate-memory.py`（迁移）、`memory_engine/`（Schema/Lifecycle/Write Engine/Recall Engine/Temporal/Conflict/Consolidation/Procedural/Object Index/Audit/Doctor）、`adapters/`（MemoryAdapter 统一接口）。
- 双写：Markdown 五文件继续作为 legacy canonical（L1–L6 映射不变）；结构化记忆以 `memory/objects/*.json` 为对象层（Schema v1，Object 是事实源；`memory/object-index.json` 是派生索引，不一致时 Object 优先，可 `python memory.py rebuild-index` 重建）。第一阶段 = Object + Markdown 双写。
- 写入纪律：新信息默认 candidate（T4「记住」/ explicit → active）；重复 → NO_CHANGE 零副作用；细化 → UPDATE；明确改变 → SUPERSEDE（旧不删除，记录 supersedes/superseded_by 与 valid_until）；否决 → constraint/negative_preference 并与实体关联；inferred 绝不覆盖 explicit/observed；DELETE = 归档不物理删除。
- 召回纪律：T0 零读取；T1→L1、T2→L3、T3→L3 light；`python memory.py recall "query" --tier T2 [--history]` 输出 Markdown 段级计划 + 对象结果；历史查询（--history）才返回 superseded/archived/expired。禁止因引擎存在而全量加载对象。
- 引擎体检：`python memory.py doctor [--fix]`（FAIL → exit 1）；同步层体检仍为 `python sync-memory.py doctor`（阻断态判定不变），二者互补。
- 同步边界：Memory Engine 不执行 git commit/push；对象/索引/审计变更后按既有纪律 commit（身份 `DSH@TURING`）→ git push，护栏照旧。
- 迁移：`python migrate-memory.py --dry-run` → 审查 → `--migrate`（幂等）→ 回滚用 `--rollback`；不能确定的行一律 candidate + manual-review，绝不把推测自动升级成事实。

## 八、个人资料同步政策（补编 v2，2026-12-21）

- 唯一事实源与读写模式：个人画像 / 笔记 / 决定等个人数据的唯一事实源 = Whimwren 服务端（身份、偏好和对所有 AI 的要求 → profile 档，其余非项目内容 → global 档，项目数据 → 对应 project 档）；服务端单点读写：agent 经 Owner 授权连接直接读写 Whimwren，不在 git 或本地维护任何个人数据副本（决定 cb44da52-2d36-45fe-b361-f32dfe3d08fb）。
- git 边界：git 仓库只存放项目源代码源文件（脚本、文档、测试），不存放个人数据；不做 git 镜像、过渡期双写、个人数据触发式同步（v1 补编的只读镜像 / 双写 / 触发拉回机制作废）。
- 召回映射：L1 身份 / L2 偏好 / 对所有 AI 的 L5 约束，召回来源 = Whimwren profile；其余非项目的历史、决定和约束 = Whimwren global。开始会话时可返回常驻要求的索引，其余个人内容触发式按需读，禁定时自动化；项目类相关记忆仍按既有 git 流程（仓库 `memory/` 只读导出视图）。
- 写入纪律：个人数据写入只落 Whimwren；git 提交仅用于源代码与项目文档变更（身份 `DSH@TURING`）。

## 九、钩子投影机制（2026-12-21 补编）

- **唯一源**：`hooks/consumer/<端>.md`（DSH = `dsh.md`；codex / workbuddy 为占位，接入时迁移）。端侧全局钩子文件（DSH = `%USERPROFILE%\.dsh\AGENTS.md` 与 `MEMORY.md`）是源的**投影副本**，每会话注入的行为以源为准。
- **发射**：`sync-memory.py pull` 成功后自动刷新投影；手动强制用 `sync-memory.py emit-hooks dsh`。端侧目标路径与源映射来自克隆根 gitignored 的 `hook-projection.json`（模板 `hooks/consumer/projection.example.json`）。
- **元数据**：每次发射在克隆根写 `.hook-projection-<端>.json`（source_commit + 源文件 SHA-256 + emitted_at），gitignored，供 doctor 新鲜度判定。
- **校验（doctor 阻断态组成部分）**：① 元数据 source_commit 须为本地 HEAD 祖先（`merge-base --is-ancestor`）；② 端侧文件哈希须等于源文件哈希。任一 FAIL = 阻断态（先 pull / emit-hooks 修红再继续）；配置缺失的端 = 未接入，SKIP 不阻断。
- **方向单向**：仅仓库→端侧。端侧不回流（push 退役 + 哈希校验兜底）；端侧漂移的唯一修复路径是 PR 改源后重发。
- **条款内容不变量**：投影只改「文本从哪来、如何保鲜」，不改 T0–T4 / L1–L6 / 触发式 / 禁自动化等条款本体；三要素关键词（版本真值核对 / 触发式 / 禁自动化）保留为内容回归哨兵，doctor 一并检查。