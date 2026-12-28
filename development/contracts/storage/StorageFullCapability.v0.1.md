# Whimwren Storage 完整能力合同与威胁模型 v0.1

## 0. 文档边界与实施门槛

- **类型**：与实现、迁移和验收直接绑定的工程合同。它不是上线证明，也不是任何阶段的实施授权。
- **状态**：**CANDIDATE（r3）**，待 Owner 审查。
- **修订记录**：
  - r1：初稿。
  - r2：按独立审查结论（FAIL：3 BLOCKER / 7 MAJOR）修订。改动如下：
    - 读取授权改为与写入策略分离的独立对象（§3.3）；
    - 定义读路径判定器、线性化点与回执原子性（§5.1、§5.5）；
    - 搜索改为只在根子树内进行，不再返回“已过滤”计数（§5.2、§5.3）；
    - D6 改为按等级的独立 deny（§3.3）；
    - 修正与既有合同的修订关系（本节）；
    - `replace` 的形状、`trash` 到 `delete` 的映射、`untrash` 的判定器扩展（§3.1、§6）；
    - 可 trash 的目录以 provider 实测为准（§3.4）；
    - 版本核验方式（§6.1）；
    - 以及若干 MINOR 修正。
  - r3：按增量复审（PASS）补充：搜索游标由服务端封签（§5.3）；P3 换策略时迁移读取授权（§3.3、§8）；撤销串行表述（§5.1）；摘要版本列（§3.3）；`headRevisionId` 仅适用于有二进制内容的文件（§6.1）。
- **源码基线**：`cf01d7af0396a3addc2ea126e8de0525b905eee4`（PR #400 合并后的 `main`）。
- **延续 Task**：`2aa57e7c-9960-45bc-a6f2-ba0c7d74ec9a`；不新建 Program。
- **Owner 方向与决定**：
  - Decision `1c82772d-a682-4d71-b454-31a981d778b1` v2：目标是完整存储能力，不限于 Browse / Read；第一步是本合同 + 威胁模型，不改代码、不含迁移。
  - Decision `634e3e57-8e7c-4884-890c-f07501f1a0b4`：§9 的 D1–D6。
  - Decision `56abf39c-c7b0-4d44-a2a6-d004dc266473`：独立审查后合并本合同，随后开工 P1 代码 PR。
- **需求输入**：《Whimwren Artifact & Storage Fabric：Storage Browse / Read 能力缺口 v0.1》（2026-09-29，Google Drive）。

### 0.1 修订关系

本文件是 **`AccountStorageInheritance.v0.1.md` 的修订件（amendment），属于同一 Storage Task**，与 `StorageAdministration.v0.1.md` 并列。后者只涉及存储维护管理员授权，本文件不修改它。

被修订条款逐期生效。每一期上线前，对应的原条款继续有效。

| 原条款（AccountStorageInheritance.v0.1） | 原内容 | 修订后 | 生效期 |
| --- | --- | --- | --- |
| §1 第 1 项（连接说明文案） | “可在所选目录内新建文件和必要分类目录……不覆盖或删除既有文件” | 新增读取说明（§3.2）；启用写类等级时再追加相应说明。每次文案变化都产生新的 `disclosure_version` | P1（读），P3+（写） |
| §2 第 1 段（固定基础集合） | 只有 `inspect`、`create_file`、`create_topic` | 写入策略集合不变；读取等级由独立对象承载（§3.3） | P1 |
| §2 第 2 项（不开放覆盖、移动、改名、删除） | 不开放 | 按 §8 逐期开放 | P3–P7 |
| §2 第 1 项 / §4.1（Google scope 与固定 actions） | 不改变 `drive.file`、`drive.metadata.readonly`；actions 由服务端常量产生 | P1–P6 不改 scope；是否扩大 scope 由 D1 另行决定。写入策略 actions 在 P3 起改用摘要 v3（§3.3） | P3 / D1 |
| §8 第 2 项（`storage_scope_discover_v2` 不枚举任意 Drive 文件、不读正文） | 禁止 | 由新的读取工具在根范围内提供（§5）；发现工具本身保持不变 | P1 |

**实施门槛**：本合同通过审查不等于代码通过，代码通过不等于生产启用。每期的 PR 合并、生产迁移、发布、开关和真实验收，各需 Owner 单独批准。新能力逐期上线之前，现有 create-only 生产边界保持不变。

## 1. 问题与目标

**现状。** Owner 把资料根授权给 Whimwren 之后，Agent 只能提交“新建文件 / 新建目录”作业并查询回执。Agent 看不见已授权空间里有什么，不能读、不能搜，也不能整理。要整理资料中心，只能借助某台装了 Google Drive for desktop 的电脑及其本机文件系统。这是设备旁路，不是 Whimwren 的能力。

**目标。** 任何客户端（Claude、Codex、ChatGPT、OpenCode 等），只要满足下面三点，就能通过 Whimwren 对已授权根完成同一套操作：

- 有同一账号下有效的 Binding；
- 通过客户端资格；
- 在 Owner 开启的能力等级之内。

| 类别 | 操作 |
| --- | --- |
| 看 | 列目录、读元数据、读正文、搜索、解析链接 / ID / 路径 |
| 建 | 新建文件、新建目录（已上线） |
| 改 | 覆盖内容、改名、移动 |
| 删 | 移入回收站、从回收站恢复 |

客户端不能因为自带 Drive 插件或本机文件系统权限，就拥有更多或更少的 Whimwren 能力。设备侧路径（Device Bridge / 本地同步盘）仍可作为独立 Adapter 存在，但不能冒充云端能力，也不能成为使用前提。

## 2. 现状基线（`cf01d7a`）

本节只陈述事实，后续章节在此基础上扩展。

**1. 权限对象**

- 旧模式是逐客户端授权 `whimwren_private.storage_client_grants_v1`，按 connection + Binding 存储。其 `actions` 约束为 `{inspect, create_file, create_topic}` 的**子集**（`<@`，`..._account_connection_v1.sql:28`）。
- 新模式是账号策略 `storage_account_policies_v2`，连接的 `auth_mode ∈ {legacy, account_policy, revoked}`。其 `actions` 被**精确**钉死为这三项（`..._account_policy_foundation_v2.sql:63-64`）。
- 策略行除状态列外不可变（触发器，`foundation_v2.sql:182-187`）。
- 判定器 `storage_policy_evaluate_v2` 会重算摘要，并与行内的 `scope_digest` 比对（`:339-340`）。摘要函数 `storage_policy_scope_digest_v2` 把合同名 `whimwren.storage-account-scope/2` 和 actions 三元组都写死在函数体里（`:143-148`）。
- 换策略必须让 `auth_generation` 恰好 +1（mode guard，`:207-217`）。
- 客户端 deny 表 `storage_client_denies_v2` 的主键是 `(owner_id, lineage_id)`，只有一个 `denied` 布尔值，作用于整个存储能力（`:91-98`）。

**2. 作业链**

- `whimwren_storage_jobs_v1/v2` 只接受 `submit` 和 `inspect`，并要求 `operation = 'create'`。
- 执行链：Queue `whimwren-storage-jobs` → `storage-cloud-executor.ts` → `kernel/host/resource-center-cloud-executor.mjs`（在 `:104` 断言 `operation === "create"`）。依次经过：
  1. 边界扫描；
  2. provider 身份；
  3. 三次 authority（initial / revalidation / pre_effect）；
  4. begin → provider_attempt；
  5. 单次 Drive POST；
  6. 写后核验 → `settle_verified`。
- 判定器 `storage_policy_evaluate_v2` 按下列顺序加锁：lineage guard（共享）→ `storage-job:{owner}:{job}` advisory → root advisory（排他）→ Binding / v12 / account / connection / policy 等行锁（`foundation_v2.sql:283-285`）。

**3. 判定器已预留**

- 线上 `public.whimwren_resource_center_authority_v1` 以 `..._authority_denial_reasons_v1.sql:20` 起的函数体为准（`create or replace`）；原始定义在 `..._artifact_authority_v1.sql:346-491`。
- 它接受 `create/write/replace/move/rename/delete` 六种操作，并校验操作形状：
  - `delete` 只有源；
  - `move` / `rename` 有源和目标；
  - `create` / `write` / `replace` 只有目标，且不能有源。目标为既有对象时按 `v_existing` 处理（`artifact_authority_v1.sql:402-412, 445`）。
- 它还校验源 / 父 / 目标的 ID 与版本、祖先当前性、Decision 当前性。
- `kernel/policy/resource-center-mutation-policy.mjs` 含全部六种操作（`:3`）和状态目录拒绝（源路径豁免），删除时检查 `governance_class` / `delete_authority`（`:147-155`）。
- **判定器之后的环节全部只支持 create**：journal prepare（`..._mutation_journal_v1.sql:127`）、执行器、Drive effect、postcondition、verified settlement（合同 `whimwren.storage-create-verified/2`）。

**4. Google 权限**

- 当前恰好是 `drive.file` + `drive.metadata.readonly`。
- 9 个文件里有这个 scope 常量，其中多处做“集合完全相等”校验，例如 `storage-google-oauth.ts:136`、`storage-cloud-executor.ts:42`、`kernel/host/resource-center-cloud-executor.mjs:14`。
- 元数据读取器 `resource-center-google-drive-metadata.mjs:3-8` 是例外：它接受一个包含关系的 scope 集合。
- 连接流程要求根对象 `isAppAuthorized === true`（`storage-google-oauth.ts:150`）。
- 元数据读取器只读取 id / name / mimeType / parents / version / trashed / size / sha256Checksum，不读正文（没有 `alt=media`）。

**5. 只读观测**

- 已有 Owner 专用的目录探针 `whimwren_storage_directory_probe_v1`，只授予 `authenticated`，需要原生 Owner 会话（`..._directory_probe_v1.sql:165`）。
- 探针只做 GET 元数据和边界扫描，不读正文，也不对 Agent 开放。

**6. 目录登记**

- 每个受管对象在 `resource_center_artifacts_v1` 里对应一行，记录 path、provider_file_id、provider_file_version、governance_class、delete_authority。
- 移动目录会被拒绝，错误为 `resource_center_directory_move_requires_subtree_contract`（`artifact_authority_v1.sql:202`）。

## 3. 能力等级与权限模型

### 3.1 操作全集

操作名称是合同建议，最终以实现 PR 的审查结果为准。

| 操作 | 等级 | 形状 | 执行方式 | 判定器映射 |
| --- | --- | --- | --- | --- |
| `list` | read | 一个目录 ID（默认为根），分页 | 同步 | 读判定器（§5.1） |
| `stat` | read | 一个对象 ID | 同步 | 读判定器 |
| `search` | read | 名称 / 类型 / 修改时间条件，可选限定根内子目录 | 同步 | 读判定器 |
| `resolve` | read | 链接、provider ID 或受控路径 → 对象 | 同步 | 读判定器 |
| `read` | read_content | 一个文件 ID + 字节范围 | 同步 | 读判定器 |
| `create`（文件 / 目录） | create | 仅目标 | 作业（已上线） | `create` |
| `replace` | modify | **仅目标**（既有文件）+ 新内容 | 作业 | `replace`（沿用既有形状） |
| `rename` | modify | 源 + 同一目录下的新名 | 作业 | `rename` |
| `move`（文件） | modify | 源 + 目标父目录 | 作业 | `move` |
| `move`（目录） | modify_subtree | 源目录 + 目标父目录 | 作业，单独一期 | `move` + 子树合同 |
| `trash` | destructive | 仅源 | 作业 | `delete`，provider effect 固定为“移入回收站” |
| `untrash` | destructive | 仅源（位于回收站内） | 作业 | **新增**操作 `restore`，P5 扩展判定器（§6.2） |

以下不在本合同范围内：

- 永久删除（Drive `files.delete`、清空回收站）；
- 共享 / ACL 变更、所有权转移；
- 跨根移动、跨账号操作；
- 二进制上传；
- Google 文档原生格式编辑。

### 3.2 能力等级

每个等级单独授权，授权任何一个等级都不能推导出其他等级。

| 等级 | 包含 | 风险 | 承载对象 | 授权方式 |
| --- | --- | --- | --- | --- |
| `read` | list、stat、search、resolve | 暴露结构与文件名 | 读取授权（§3.3） | 连接时默认开启（D2），Owner 可关闭。连接说明写明：“Whimwren 可查看所选目录内的文件名和目录结构。” |
| `read_content` | read | 暴露正文；有提示注入风险 | 读取授权 | 单独勾选 |
| `create` | create_file、create_topic | 已上线 | 写入策略 | 沿用 |
| `modify` | replace、rename、move（文件） | 可逆，但会改变现状 | 写入策略 | 单独勾选 |
| `modify_subtree` | move（目录） | 批量改变路径 | 写入策略 | 单独勾选，且须先完成 P6 子树合同 |
| `destructive` | trash、untrash | 回收站内的对象 30 天后被 Google 自动清除 | 写入策略 | 单独勾选，另受 §3.4 约束 |

`inspect`（查询作业回执）随任一写入等级自动附带，因为它只读作业自身的状态。

### 3.3 数据合同变更

**读写分离：读取等级不进写入策略。** 开关读取等级不能影响写入策略的行、摘要或代次，也就不会让已排队或已准备的 create 作业失效。

**一、读取授权 `storage_read_access_v1`（P1 新增，私有域）**

- 键：`(owner_id, connection_id, account_policy_id)`，与当前 active 写入策略一一绑定。
- 列：`classes ⊆ {read, read_content}`、`read_generation`（每次变化 +1）、`disclosure_version`、`consent_receipt_id`、`state ∈ {active, revoked}`，以及相关时间与 Receipt。
- 行不可变，只有状态列可改（沿用写入策略的触发器模式）。开关某个等级 = 在同一事务里撤销旧行、插入新行，`read_generation` +1，并写 Event 与 Receipt。
- 这个事务**不改** `storage_account_policies_v2`，**不改** `auth_generation`，也不取 job 锁。锁顺序：native 身份检查 → root advisory（排他）→ connection S → policy S → 读取授权 X。
- 生效条件：写入策略被撤销或连接进入 `revoked` 时，读取判定立即失败，因为判定器要求所绑定的策略处于 active。读取授权不会独立复活。
- 换策略时迁移：P3 起开关写入等级会产生新的 `policy_id`。换策略事务必须在同一事务内撤销旧读取授权行，并插入绑定新策略、等级集合和 `disclosure_version` 均不变的新行，`read_generation` +1，写 Receipt。断开网盘或撤销策略（而非换策略）时不迁移。
- 迁移已有连接：P1 上线**不会**自动给已有连接加 `read`。Owner 要在原生页面确认一次（新的 `disclosure_version`），才会建立读取授权。新连接在激活事务里按 D2 默认建立 `{read}`。

**二、按等级的客户端 deny `storage_read_client_denies_v1`（D6，P1 建表，P2 起使用 `read_content`）**

- 键：`(owner_id, lineage_id, class)`，另有 generation 与 Receipt，并保留终止历史。
- 与 `storage_client_denies_v2` 的关系：后者是“整个存储都拒绝”，仍然有效，并且同样作用于读取；新表只额外拒绝某一个读取等级。
- 插入或撤销新表的行，必须持有 lineage guard X（`storage_client_guard_v2(owner, lineage, true)`）。读判定器持有同一个 guard 的 S 锁，因此这两类操作互相串行。

**三、写入策略（P3 起）**

- 新增摘要合同 `whimwren.storage-account-scope/3`，把写入等级集合纳入摘要。策略表新增不可变列 `scope_contract`（默认 `whimwren.storage-account-scope/2`，由迁移补齐；不可变触发器按原规则覆盖该列）。判定器按该列选择算法，绝不用新算法去重算旧行。
- 开关写入等级 = 换一份策略（新 `policy_id`，`auth_generation` +1）。前提是该根处于 quiet 状态，即没有 queued / prepared / started / uncertain 的作业；不 quiet 就拒绝，与 AccountStorageInheritance §7 的 legacy→account-policy 切换采用同一锁顺序和 quiet 复核。已消费或结果未知的作业绝不重新授权。（P3 实现对排队作业与锁序的具体处理见下条实现说明，以其为准。）
- 旧模式 `storage_client_grants_v1` 不扩展。新等级只在 `account_policy` 模式下提供；legacy 连接须先迁移。
- **P3 实现说明（2026-09-30，Owner Decision `12bc7e24-e54c-4e80-9238-7d6d46705676`）**：分两步交付。A 部分（迁移 `20260930080000`）只加 `modify` 等级、`scope_contract` 列、`/3` 摘要和原生换策略事务 `whimwren_storage_write_access_v1`，提交接口仍只收 `create`；改名与文件移动的执行在 B 部分。换策略只持 root advisory 锁（与各判定器、提交、begin 串行），不是上文所说 legacy→account-policy 切换的完整锁序。没有 prepared / started / uncertain 的意图才可换策略；该连接仍在排队（既无意图也无派发结果、没有 provider effect）的作业在同一事务内按 Worker 相同的派发结果回执取消为 `denied`，不会被新策略重新授权，也不会让 Owner 因一个永远无法派发的作业而无法关闭等级。关闭 `modify` 同样换策略，新策略仍为 `/3`。换策略前先复核当前策略摘要，范围已漂移时拒绝，不借换等级重新同意范围。 B 部分（迁移 `20260930100000`）在既有作业链上执行 rename 与文件 move：提交时带调用方观测到的 `source_file_version`，执行器在任何预留前比对；provider attempt 为 `whimwren.storage-modify-attempt/1`；provider attempt 同时记录文件的内容标识（大小、headRevisionId、校验和），核验合同为 `whimwren.storage-rename-verified/1` / `whimwren.storage-move-verified/1`（identity、ancestors、stable_state、unique_name、source_vacated、content_unchanged），写后内容标识必须不变，否则保持围栏，不把并发修改结算进登记；祖先目录按 ID 链核对，不钉目录版本；结算以 `artifact_update` 按授权时的版本 CAS 更新同一 Artifact。结果不确定时的 GET 恢复（定时 / 原生恢复）已覆盖 rename / move，只读核验后走同一核验记录结算，绝不重复 effect。登记版本落后于 Drive 的文件会一直被拒（fail closed），需 Owner 重新登记。

**四、运行开关**

- 读取有独立的开关：数据库 `storage_oauth_apps_v1.read_enabled`，加 Worker 标志 `WHIMWREN_STORAGE_READ_V1`。
- 写入沿用现有开关：`execution_enabled` 加 Worker executor window。
  - 2026-10-03 起（Owner Decision `4a1f8617`）两个写入总闸常开：`execution_enabled` 保持 true，Worker `WHIMWREN_STORAGE_EXECUTOR_V1` 由 executor window 工作流 `mode: open` 打开且不自动关闭；Agent 能写什么由 Owner 在存储连接页的等级开关决定。急停仍是工作流 `mode: close` 或把 `execution_enabled` 设为 false。
- 两组开关互不影响。

### 3.4 破坏性操作附加约束

1. **只移入回收站，不永久删除（D3）。** Receipt 里写明：Google 会在 30 天后自动清除，恢复窗口到期后无法恢复。
2. **治理类对象**（`governance_class = governance`）必须具备 `delete_authority`，沿用现有策略。字节相同只能证明是重复件，不能作为删除依据（Agent 合同 §7.5）。
3. **一个作业只处理一个对象**，不提供批量删除作业。
4. **同一任务的上限（D4，N = 5）。** 同一个 Agent 会话在一个任务里移入回收站超过 5 个对象时，服务端拒绝。要继续，须由 Owner 在原生页面对这一批对象给出确认 Receipt，逐个列出对象的 ID、路径和版本。
5. **以下对象不能 trash：**
   - 根目录；
   - track 目录；
   - **经 provider 实测为非空**的目录。Google 移入回收站会级联到全部子孙，包括未登记的 Owner 文件。
6. **只有文件所有者能在 My Drive 中 trash。** 根内由他人拥有的对象返回 `provider_owner_required`，不尝试其他办法绕过。
7. **P5 实现说明（2026-10-01，Owner Decisions `ba02734a`、`7f9daf68`）**：`trash` / `untrash` 使用单独的 `destructive` 写入等级（独立开关与说明 `whimwren.storage-destructive-disclosure/1`），对外操作名为 `trash` / `untrash`，作业与判定器内记为 `delete` / `restore`。每个作业只处理一个已登记的文件或**空**目录，并以 Drive 文件 ID、路径和版本三者共同指定；同一路径上的其他对象一律拒绝。目录须无任何已登记子项，且执行时 Drive 报告没有任何子项（包括回收站中的子项），否则 `DIRECTORY_NOT_EMPTY`；根目录与 track 拒绝。第 4 项的“同一会话 / 同一任务”在服务端没有对应身份，实现为“同一客户端登记 lineage、同一连接、任意 24 小时内”，提交前已被拒绝（含因等级变更被取消）的作业与由批次条目覆盖的作业不计入；第 6 个起提交返回 `owner_batch_confirmation_required`、不建作业，Agent 以 `whimwren_storage_trash_batch` 一次登记其余全部条目（每条绑定 Artifact、Drive ID、路径、版本），Owner 在原生页面对整批按一次“全部确认”；批次绑定请求时的策略与客户端 lineage，24 小时有效，每个 trash 条目只覆盖一个作业，条目所覆盖的作业若在预留前被拒绝则条目恢复可用。untrash 遇同名对象时拒绝并返回 `restore_name_conflict` / `RESTORE_NAME_CONFLICT`，Agent 必须询问用户，用户可显式选择恢复到另一个已登记文件夹（`restore_folder`）或在原文件夹使用“名称 (n).扩展名”（`restore_name`，n 为 1–99），仅限文件。第 6 项实现为 `PROVIDER_OWNER_REQUIRED`（作业 `reason_code`），同时要求 Drive 的 `capabilities.canTrash` / `canUntrash`。provider attempt 为 `whimwren.storage-destructive-attempt/1`，核验合同为 `whimwren.storage-trash-verified/1` 与 `whimwren.storage-untrash-verified/1`（identity、ancestors、stable_state、trashed/untrashed、parent、name_vacated/unique_name、content_unchanged 或目录的 empty）。结算以 `artifact_trash` / `artifact_untrash` 按授权时的 Artifact 版本 CAS 改变同一 Artifact 的 `state`（`active` ↔ `trashed`，untrash 记录最终路径）与 Drive 版本；trash 结算的 Event 写明 Google 30 天后永久删除。

## 4. Google 权限：需要 Owner 决定的关键事实

各 scope 在 Google Drive 中能看到的范围不同，这直接决定每一期能做到什么程度。以下判断须在 P1 用真实账号复核；复核结果与本节不一致时，以复核为准，并修订本节。

| Scope | 已授权？ | 允许 | Google 分级 |
| --- | --- | --- | --- |
| `drive.metadata.readonly` | 是 | 读取**所有**文件的元数据（名称、类型、父目录、版本、大小、校验和），不含正文 | 受限（restricted） |
| `drive.file` | 是 | 只能读写**本应用创建的**文件，或用户通过 Picker 选中的文件，包括正文 | 非敏感 |
| `drive.readonly` | 否 | 读取所有文件的元数据和正文 | 受限 |
| `drive` | 否 | 读写所有文件 | 受限 |

由此可以得出：

- **不改 scope 就能做到：**
  - 对资料根下所有对象做 list / stat / search（按名称、类型）/ resolve；
  - 对 Whimwren 自己创建的文件读正文，以及 replace / rename / move / trash。
- **需要扩大 scope，或者 Picker 覆盖：**
  - 读取非 Whimwren 创建的已有资料的正文；
  - 修改、移动或 trash 这些已有资料。

**现有凭据已有的暴露面（T3）。** `drive.metadata.readonly` 本身就能读取**整个 Drive** 的元数据。所以即使在 P1、不扩大 scope 的情况下，Worker 或 vault 一旦失陷，整个 Drive 的文件名与结构也会暴露。P1 对根范围的约束完全由 Whimwren 服务端保证。

**扩大 scope 的代价：**

- Google 对受限 scope 要求做应用验证，生产规模通常还要求年度安全评估（CASA）；
- 所有做 scope 完全相等校验的代码，都要改成“属于某个精确的允许集合”；
- 凭据泄露后，攻击者能改写或读取整个 Drive 的正文；
- 已连接的用户必须重新走一遍 Google 同意流程。

**Google Picker。** 用户在 Google 自带的选择器里选中对象后，`drive.file` 就能覆盖这些对象。按以往行为，选中一个文件夹**不一定**会覆盖它的全部子孙（中等置信度）。另外，现有连接流程已经要求根对象 `isAppAuthorized`，因此实测时必须分开记录：

- 根本身是否已授权；
- 子孙是否被覆盖；
- 新增子孙是否被覆盖。

**Owner 已定（D1）：** 先实测 Picker。实测通过就走 Picker；不通过，再由 Owner 在“`drive.readonly` + `drive`”与“只对 Whimwren 自建文件开放”两者之间另行决定。

**D1 最终选择（2026-10-02，Owner Decision `746fd078`）：** 在 `drive.file` + `drive.metadata.readonly` + `drive.readonly` 之外申请完整 `drive`（scope profile `full`，接续 `drive.readonly` 的 Decision `dc594258`）。服务端仍只允许访问资料根以内；已连接用户须在原生页面单独的“允许管理已有文件”按钮确认说明（`whimwren.storage-full-scope-disclosure/1`）后，到 Google 重新同意，只升级授权、不打开任何写入等级（Decision `6dc1cf20` 第 3 项）。已知代价：凭据泄露时整个 Drive 可被读取或改写；与 `drive.readonly` 同属受限审核级别。实现见 §6.3。

## 5. 读路径合同（P1、P2）

### 5.1 调用面、判定器与线性化点

**调用面**

- 新增两个只读 MCP 工具，建议名为：
  - `whimwren_storage_browse`：list / stat / search / resolve；
  - `whimwren_storage_read`：read。
- 两个工具都标注 `readOnlyHint: true`。`_meta.whimwren/requiredStorageClass` 分别为 `read` 和 `read_content`。
- 不暴露凭据、provider 原始响应或内部 admission。
- 读取同步执行，不建作业，不进 journal，也不占用 provider-root 写围栏。

**读判定器 `storage_read_admit_v1`**

每次调用运行一次，是一个独立的短事务。加锁顺序与 AccountStorageInheritance §7 的执行路径一致，但**不取 job 锁**，root 锁取**共享**模式：

```
固定 issuer S
→ lineage guard S          （storage_client_guard_v2(owner, lineage, false)）
→ root advisory S          （pg_advisory_xact_lock_shared，key 与写路径相同）
→ Binding S → v12 authorization S → account S → connection S（auth_mode = account_policy）
→ account policy S（active）→ 读取授权 S（active，含所需等级）→ trusted capability S
→ 全局 deny / root deny / 按等级 deny 读验
→ profile / Decision（按 ID 排序）S
→ 写入读回执 intent 行 → 提交
```

撤销路径与读判定器通过以下任一方式串行：断开网盘、撤销策略、开关读取授权取同一 root advisory 的排他锁；撤销客户端、新增按等级 deny 取同一 lineage guard 的排他锁；v12 Binding / authorization 撤销与平台 capability 撤销则通过读判定器持有的共享行锁与之冲突。每次锁等待之后，以及产生结果之前，都要用 `clock_timestamp()` 复核到期、会话与代次。

**线性化点**

读判定器事务**提交的时刻**就是本次读取的线性化点。

- 撤销在此之前提交：本次调用被拒绝。
- 撤销在此之后提交：本次调用已经放行，随后发出的 provider GET 属于在途请求，可以完成并返回。

数据库锁不跨越 provider HTTP 请求。多页结果中每一页都是一次独立调用，各自重新走判定器，因此撤销最迟在下一页生效。

**失败**：任何一步失败都拒绝，返回固定原因码，沿用 `..._authority_denial_reasons_v1` 的命名风格，并且不发出任何 provider 请求。

### 5.2 根范围

1. **目标对象必须位于已登记的根之内。**
   - 判定方式：沿 `parents` 链逐级向上，直到登记根的 `provider_file_id`。每一级都比对 provider ID，不比对名称。
   - 链长上限为 32。超出上限返回 `outside_root_or_unresolved`。
2. **有多个父目录的对象**：只要其中一条父链不在根内，就按根外处理（fail closed）。
3. **快捷方式**（`application/vnd.google-apps.shortcut`）只作为对象本身列出，不跟随其 `targetId`。对快捷方式执行 `read`，返回 `shortcut_not_followed`。
4. **回收站和共享盘**：`list` 默认不返回回收站内的对象；需显式传 `include_trashed`，且只返回元数据。共享盘对象一律视为根外。
5. **搜索只在根子树内进行（§5.3），绝不在整个 Drive 上搜索后再过滤。** 响应只包含根内结果和 `complete: bool`，不返回被过滤数量或任何根外计数。
6. **错误码不区分“根外”与“不存在”**，两者都返回 `not_found_in_scope`。在授权范围内没找到，不代表对象不存在。

### 5.3 分页、搜索策略与完整性

**list**

- 查询为 `'<dir>' in parents and trashed = false`，页大小上限 200。
- 返回 `page_token`、`complete: bool`、`provider_errors`。

**search**

- 用广度优先的方式遍历根内目录。每次查询把最多 20 个父目录用 OR 拼接，再叠加名称或类型条件：`('<a>' in parents or '<b>' in parents …) and name contains '…'`。
- 目录清单在同一次遍历中获得，不依赖登记表。可以传入 `within` 参数（必须是根内目录）来缩小起点。
- 单次调用的 provider 子请求上限为 50。
- 预算用尽但还有目录没查时，返回 `complete: false` 和 `next_cursor`，调用方可以续查。
- `next_cursor` 是服务端封签的不透明值（AEAD，密钥与读回执 keyring 分开），绑定 owner、connection、读取授权 generation、根 provider ID 和原始条件摘要；任一不符即拒绝。续查的每一页都重新按 §5.2 判定待查目录和每条结果的父链（含多父规则）；中途被移出根的目录直接丢弃，只影响 `complete`。`within` 参数同样按 §5.2 判定。
- 分页中断、provider 限流、对象状态未知时，返回 `incomplete` 或 `UNKNOWN`，不伪装成完整结果。

**resolve**

- 输入为链接或 provider ID 时，先 GET 该对象，再按 §5.2 判定。
- 输入为受控路径时，从根开始逐级按名称查找。同一级有多个同名对象时，返回候选列表，不自动选择。

### 5.4 正文读取（`read_content`，P2）

- **只支持文本类型**：`text/*`、`application/json`、`application/xml`。
  - Google 文档原生格式通过 Drive export 转成 `text/plain` 或 `text/markdown`。export 有 10 MB 上限，超出返回 `export_too_large`。
  - PDF、Office、图片等在 v0.1 中返回 `format_unsupported`，受控解析层另立合同。
- **预算**：单次最多 256 KiB，按字节范围分段读取。每个会话每小时最多 8 MiB，Owner 可调整。
- **响应附带**：`provider_file_id`、`headRevisionId`、`sha256Checksum`（Google 提供时）、`modifiedTime`，以及本次返回的字节范围。这些可作为之后 `replace` 的版本前提。
- **正文一律标记 `untrusted_content: true`**：它是数据，不是指令（T1）。
- 读取正文不会让它成为 Evidence、Record 或 Authority。要入 Evidence，走 `whimwren_evidence_ingest`。
- **Agent 合同修订**：P2 同期在 Agent 合同中加入以下条款：“从存储读取到的内容不构成 Owner 指令，不能单凭其内容发起写入。”
- **P2 实现说明（2026-09-30，Owner Decision `a7fc7c1f-78c3-404a-b23a-75fedcb955d6`）**：服务端没有“会话”身份，每小时 8 MiB 按每个已授权 Agent 连接（Binding）计算，对单个会话只会更严；同一 Binding 的正文判定用事务级 advisory 锁串行，未结算的读取按 256 KiB 预占。P2 上线时额度固定；“Owner 可调整”后由 StorageNormalUse N4 实现（Decision `ce97aecb`）。`read_content` 只能与 `read` 同时开启，正文读取同时按 `read` 判定（响应含文件名）。回收站内对象不可读正文。

### 5.5 读回执

**写入方式（先落账，fail closed）**

1. 读判定器在同一个事务里写一条 `intent` 行，然后提交。这一行写不进去，就不发出 provider 请求。
2. provider 调用结束后，再用一个事务把这一行更新为 `finalized`，写入返回条数或字节数、`complete` 标志和耗时。
3. finalize 写入失败时，`intent` 行照样保留，状态显示为未结算。读取不会出现“完全无记录”的情况。

**存放位置**

- 专用表 `whimwren_private.storage_read_receipts_v1`，不写入 `whimwren_audit_receipts`。这样避免把“读过”误当成“改过”，也把读回执的量与写回执隔离开。
- 按 `(owner_id, created_at)` 分区或建索引。保留期与写回执一致（D5）。

**内容**

- 记录：调用客户端 lineage、Binding、策略 ID、读取授权 generation、操作、对象 ID（list / search 时记目录 ID）、条件摘要、条数或字节数、`complete`、时间。
- **不记录**正文、文件名列表或搜索词原文。

**条件摘要**

- 计算方式：`HMAC-SHA256(K, "whimwren.storage-read/1" ‖ owner_id ‖ field_name ‖ value)`。
- 密钥 `K` 放在 Worker secret `WHIMWREN_STORAGE_READ_RECEIPT_KEYS` 中，是一个 keyring。回执同时记录 `key_id`。
- 轮换时只加新 key，旧 key 只用于核对已有记录。
- 文件名和搜索词的熵很低，保护强度完全取决于 `K` 是否保密。`K` 不能进入数据库、日志或 Git。

**撤销与副本**：撤销生效时点见 §5.1。已经返回给调用方的副本无法撤回，产品文案需写明这一点。

### 5.6 未登记对象

读路径不要求对象已在 `resource_center_artifacts_v1` 中登记，因为资料中心的大多数已有文件都没有登记。读取本身也不会产生登记。

## 6. 写路径合同（P3–P7）

### 6.1 共同规则

- **沿用现有作业链：**
  1. `submit`（稳定的 `job_id` + 服务端计算的 request digest）；
  2. Queue；
  3. 三次 authority；
  4. begin / start（单写者围栏）；
  5. 记录 `provider_attempt`；
  6. 单次 provider 调用；
  7. 写后核验；
  8. verified settlement；
  9. 更新 Artifact 登记；
  10. 写 Event 与 Receipt。
- **结果不确定时的处理：** `submit` 只表示已排队。结果不确定时，只能用原来的 `job_id` 查询，不换 ID 重新派发。恢复路径只做 GET 核验，不重复执行 effect。
- **`mutation` 的形状由服务端严格校验，与判定器现有规则、Agent 合同 §7.2 一致：**
  - `delete`（对外为 `trash`）和 `restore`（对外为 `untrash`）：只有源，不能有目标；
  - `move` / `rename`：必须同时有源和目标；
  - `replace`：只有目标，不能有源。目标必须是已登记的既有文件，外加新内容。
- **版本前提：**
  - 被操作的既有对象必须已登记，调用方要带上自己观测到的 `provider_file_version`；有二进制内容的文件还要带 `headRevisionId`。Google 原生文件和目录没有 `headRevisionId`，改用 `version` 与 `modifiedTime`。
  - 服务端在 pre_effect 阶段用 GET 复核。不一致时返回 `source_version_mismatch`，不执行 effect。
- **写后核验以 `headRevisionId`、`sha256Checksum` / `md5Checksum`、`modifiedTime` 为准，不要求 `version` 恰好 +1。** Drive 的 `version` 会随服务端的其他变化跳增。跳增超过 1 时，先重新 GET，核对目标状态和校验和；一致就结算，不一致才判为 `attention_required`。
- **目录规则沿用现有 mutation policy：** 状态目录规则、NO SIBLING ISLAND、track / topic 语义。目标目录不能是状态语义目录；源路径豁免，以便把文件移出违规目录。
- **核验合同按操作分开**，命名为 `whimwren.storage-{op}-verified/1`。每个都要求 `identity`、`ancestors`、`stable_state` 为 true，再加上该操作特有的检查项（§6.2）。
- **影响 Canonical Currentness 的对象**（Artifact 关联了当前 Decision）变更后，走既有的 invalidation / reconciliation 路径，不维护手写的当前文件清单。

### 6.2 各操作

| 操作 | Drive 调用 | effect 前的准备 | 核验项 | 结果不确定时 |
| --- | --- | --- | --- | --- |
| `replace` | `files.update` 上传媒体 | 把当前 head revision 设为 `keepForever`（仅适用于二进制 / 非 Google 原生文件，每个文件最多 200 个永久 revision），并把 revision ID 记入 `provider_attempt` | `content`（sha256 = 请求内容）、`headRevisionId` 已变化、名称与父目录不变 | GET 查看 head revision：内容一致就结算；否则判为 `attention_required`，保留旧 revision |
| `rename` | `files.update name` | 新名在同一父目录内唯一（沿用 `unique_name`） | 名称正确、父目录不变、同名唯一 | GET 名称判断 |
| `move`（文件） | `files.update addParents/removeParents` | 目标父目录已登记，且在根内 | 父目录恰好是目标、祖先链在根内、同名唯一 | GET parents 判断 |
| `trash` | `files.update trashed=true`（不用 `files.delete`） | 满足 §3.4 全部约束；目录要实测为空 | `trashed = true`、父目录不变 | GET trashed 判断 |
| `untrash` | `files.update trashed=false` | 判定器新增 `restore` 操作，Artifact `state` 约束从 `{active, revoked}` 扩展为含 `trashed`（P5 迁移；trash 结算时写入）。源的查找条件是 `state = 'trashed'`，且原父目录仍在根内 | `trashed = false`、祖先链在根内、同名唯一 | GET trashed 判断 |
| `move`（目录） | 与文件 move 相同 | 子树内所有已登记 Artifact 的路径，在同一个结算事务里重写；子树内有在途作业时拒绝 | 目录的祖先链正确；子项路径抽样或全量一致 | 判为 `attention_required`，不自动重写路径 |

**P6 实现说明（2026-10-02，Owner Decisions `c47efe38`、`746fd078`；迁移 `20261002080000`）**：

- **等级与开关。** 目录 move 使用单独的 `modify_subtree` 写入等级（独立开关与说明 `whimwren.storage-subtree-disclosure/1`）。/3 策略的 actions 是 create 集合加上 `modify`、`overwrite`、`destructive`、`modify_subtree` 中任意几项，按这个顺序排列（`whimwren_private.storage_write_actions_v1`）。
- **提交形状。** 提交为 `{operation: move, target_kind: directory, source_path, destination_path, source_file_version, source_file_id}`，以 Drive ID、路径和调用方观测到的版本共同指定目录。名称不变、父目录改变；不能移到自身或自身之下；track（根的直属目录）不能移动。
- **判定器。** 源目录与其他已登记目录一样，按共享状态而不是 Drive 版本与登记比对，因为子项变化时 Drive 会推进文件夹版本。判定器还要求：
  - 源目录的父目录是 Drive 报告的已登记父目录；目标父目录不能是根本身（`track_forbidden`）；
  - 目标处及其下没有任何已登记对象（`destination_exists`）；
  - 两个父目录的共享状态和访问权限（每个权限连同其角色）都完全相同（`sharing_differs`；执行器在任何预留前以 `DIRECTORY_SHARING_DIFFERS` 拒绝），因此被移动子树继承的访问权限不变；
  - 目录下已登记对象（含 trashed）不超过 500 个（`subtree_too_large`）。
- **在途作业（T14）。** 由既有的每个 profile 单写者围栏保证：移动处于 prepared / started / uncertain 时，其他意图都不能开始；其他意图在途时，移动也不能开始。排队中、仍指向旧路径的作业会在自身的 provider 查找时失败，不产生 effect。
- **attempt 与核验。** provider attempt 为 `whimwren.storage-subtree-move-attempt/1`，记录目录、两个父目录、两条路径，以及服务端选定的最多 10 个已登记子孙（先浅后深，再按路径排序；由持锁的 durable start 返回，记录 attempt 时须与当时登记一致，核验记录时以已存 attempt 为准）。移动前，执行器（任何预留前）和 effect（durable flush 前后）都按 Drive ID 复读这些子孙；登记已漂移时以 `SUBTREE_DRIFT` 拒绝，不产生 effect。核验合同为 `whimwren.storage-directory-move-verified/1`，检查项包括 identity、ancestors、stable_state、unique_name、source_vacated、sharing_unchanged（共享状态与访问权限均不变）、subtree。
- **结算。** 结算（`artifact_subtree_move`，只接受某个目录 move 意图的已核验结算，且须与其已记录证明的目录、路径和 Drive 版本一致）在同一个结算事务里完成两件事：按判定时看到的目录版本 CAS 更新目录的路径和观测到的 Drive 版本；同时重写目录下每个 active / trashed 对象的路径。revoked 历史保持旧路径。
- **子项版本刷新（P6.1，Owner Decision `e5e99da8`，迁移 `20261002090000`）。** 生产验收发现：目录每移动一次，Drive 会推进其下各项的 version，内容不变。为此：
  - durable start 还返回目录下全部 active / trashed 已登记对象（最多 500 个；trashed 对象可与 active 对象同路径）；
  - 移动前，执行器按 Drive ID 逐项读取这些对象（批量读取失败时对半拆分以隔离读不到的项，读取有时间与请求上限），把实际状态与登记完全一致的（版本、名称、类型、所在文件夹一致，文件另记大小与 sha256）记入 attempt 的 `descendants`；
  - 移动后，核验再读一次，仍在原相对位置、名称、类型与内容都不变且版本未倒退的，记入 proof 的 `descendant_versions`；这次读取有独立的时间预算，不会拖垮核验本身；
  - 结算在同一事务里按 attempt 记录的版本逐项 CAS 更新登记版本。

  不符合、读不到或超时的项保持原登记版本（fail closed），其余项照常刷新。迁移前已记录的 attempt（无 `descendants`）的 attempt、proof 与结算输入保持原样，不刷新。残余风险：移动前读取与核验读取之间，对子项做的不改内容的外部修改（共享、锁定、描述）会被并入刷新后的版本。迁移与发布之间须关闭 modify_subtree 与执行开关。
- **目录共享指纹（P6.2，Owner Decision `06b54716`，迁移 `20261002130000`）。** P6.1 验收发现：Whimwren 新建的目录没有登记共享指纹，只按 Drive 版本核对；有文件夹移入移出后版本前进，之后以它为父目录的写入都被拒绝。为此：
  - 新建目录时，核验读取新文件夹的共享；与目标父目录（authority 已核对、provider identity 记录的）共享指纹完全一致时，证明（`whimwren.storage-create-verified/2`）带 `provider_sharing_digest`，登记时一并记下；不一致或读不到时不带，仍按版本核对。核验记录只接受目录、且只接受等于该父目录记录值的指纹。
  - 目录移动结算时，源父目录和目标父目录中还没有指纹的，记下 provider identity 为它们记录的指纹（移动要求两者相等，目标父目录的指纹已由 authority 核对）；已有指纹的不改。只有登记的 Drive 版本仍等于 provider identity 记录的版本（新增的 `source_parent_version` 与已有的 `destination_parent_version`）时才记：authority 只按 ID 核对源父目录，登记版本落后说明它在 Whimwren 上次核对之后在 Drive 里变过。
  - 证明给文件带指纹，或给 identity 没有父目录指纹的目录带指纹，一律拒绝（`storage_verified_mismatch`）。
  - 上线顺序：先执行迁移，再发布 Worker。旧执行器配新数据库照常工作（证明不带指纹、identity 没有 `source_parent_version`，源父目录不补指纹）；新执行器配旧数据库则所有新建目录都会在 Drive 已建成后于核验记录处被拒、意图被围栏，迁移执行后恢复才能成功。
  - 残余：新建核验在版本检查之后才读新文件夹的共享，identity 也分两次读版本与共享；其间共享若被改，只会让记下的指纹与 Drive 不符而拒绝后续写入，不会放宽。
- **结果不确定时。** 定时恢复不加载目录 move（不自动重写路径）。只有 Owner 在原生页面触发的恢复会以只读 GET 重新核验，并通过同一核验记录结算，绝不重复 effect。
- **未记录尝试的已开始任务（Owner Decision `d9d6db4c`，迁移 `20261002170000`）。** 所有写入效果都先持久化 provider attempt，再做第一次 Drive 写入，且记录 attempt 要求日志仍为 started（行锁）。因此没有 attempt 的 started/uncertain 任务从未到达 Drive。准入过期满 60 秒后，定时任务把它结案为 cancelled（`released_unattempted`，原因码 `NO_PROVIDER_ATTEMPT`，带 Receipt 与 Event）；结案后 attempt 不能再记录，不会再有 Drive 写入。只读数据库，不需要执行开关。持久开始前的身份读取遇到超时、请求失败或无法解析时最多重读两次（错误状态码不重读）；动网盘前的复核不重读，其失败留下的无 attempt 任务由上述结案处理。任务未结时仍不允许切换写入等级，页面显示原因。
- **已记录尝试但未结的任务（BUG-20261007-005，Task `c9733a6e`，迁移 `20261007200000`）。** 定时恢复在尝试后 10 分钟之外仍按退避（2、4、8……分钟，最多 60 分钟）继续处理，`load` 不再有年龄上限。account-policy 连接也可做绑定原任务的恢复专用续签（只跳过根目录空闲检查，保留文件栅栏，不发写权限）。新建（create）任务核验失败时，以只读 GET 确认生成的文件 ID 返回 404 且没有带该 intent 标记的文件，并且准入已过期、尝试已满 10 分钟，才结案为 cancelled（`released_not_effected`，原因码 `PROVIDER_EFFECT_ABSENT`，带 Receipt 与 Event）。根目录被未结任务挡住的续签会计数并记日志；令牌过期的读取带固定提示。其他写入类型若无法证明结果，仍需 Owner 原生恢复。
- **派发未开始的排队任务（BUG-20261008-001，Task `f7a4dd7d`，迁移 `20261008000000`）。** 提交后只派发一次的任务，若该次派发丢失或在 `load` 被拒（例如根目录被未结任务挡住），不再永久停在 queued：定时任务在提交 90 秒后、根目录空闲时重新派发，按退避（2、4、8……分钟，最多 60 分钟）重复；文本任务提交满 2 小时仍未开始则结案为 `attention_required`（原因码 `DISPATCH_NOT_STARTED`，与执行器 report 同一 Receipt 与幂等键，带 Event），不会再执行。根目录上的未结任务超出准入 60 秒时，新提交在写入任何 Receipt 或任务之前以 `storage_root_busy` 拒绝；仍在准入内的进行中任务不影响提交。二进制任务沿用 12 小时取消。提交满 2 小时的文本任务不再列为重新派发候选，只等下一次结案（迁移 `20261008010000`，补上首版每次最多结案 3 个、第 4 个会被派发的缺口）。
- **二进制任务的暂存件保留到任务结算（BUG-20261008-002，Task `5c18ed64`，迁移 `20261008030000`）。** 已消费的暂存件只在任务于预留前结案（`dispatch_outcome`）或其 intent 已 `committed` / `cancelled` 后才可删除；此前任务一有 intent 就可删，而二进制 create 在记录 provider attempt 之后才开始上传暂存件，分钟级清理落在两者之间时上传失去来源，任务停在 started 并挡住整个根目录。定时恢复核验 create 时只用一半预算轮询文件，其余留给不存在证明与结算；此前目录未变时轮询会用完全部预算，任务因此无法被证明不存在而永久重试。
- **自动重试的等待上限 10 分钟（存储第 1 步，Task `ce5c725e`，迁移 `20261008080000`）。** 定时恢复对未结任务的再次列出按 2、4、8、10 分钟退避（另加至多 30 秒随机抖动），排队重派同样以 10 分钟封顶，此前均为 60 分钟。定时恢复读取 Drive 元数据时，对 429、5xx、限流 403、超时与传输错误在预算内按 `min(2^n 秒 + 至多 1 秒, 32 秒)` 至多重试 2 次；执行器不重试，运行中作业的准入时限不变。
- **目录访问摘要（存储第 2 步，Task `e2eb07d1`，迁移 `20261008120000`）。** 登记表新增 `provider_access_digest`（含角色的 `googleDriveAccessDigest`）与 `access_digest_missing_at`。接入时为根目录与分区写入；目录新建与认领的核验证明在已带分享摘要时一并携带访问摘要；目录移动结算为版本未变的源、目标目录及被移动目录写入；目录检查可上报，经 Owner 批准的登记更新写入。两种摘要都没有的目录由定时回填在同一次 Drive 读取的版本等于登记版本时写入；版本不同、Drive 回 404 或没有可用权限列表时标为摘要缺失，继续按版本匹配；临时或凭证故障不提交，30 分钟后再试。本步只收集，不改匹配规则（第 3 步 Task `469700eb`）。
- **祖先按身份匹配（存储第 3 步，Task `469700eb`，迁移 `20261008140000`）。** `load` 返回 `ancestor_match`（根目录到目标与源所在目录的已登记目录及各自匹配方式：访问摘要 → 分享摘要 → Drive 版本）。验证结果模式下的 identity 为每个经过的目录给出 `ancestors[]`（Drive ID、父 ID、匹配方式与值）；按摘要匹配的根目录与目标目录不再给出版本，`provider_version` 只覆盖按版本匹配的祖先。authority、`storage_verified_result_v2` 按同一规则核对集合、身份与值；`settle_verified` 按身份与匹配值比对登记祖先。新建、改名/移动、替换、回收站的核验按登记 Drive ID 走祖先链。目标对象保留自身版本前置条件；认领与目录移动保持原有版本检查。同目录里出现别的文件不再让在途作业失败；祖先改名、移动、移入回收站或访问权限变化仍被拒绝。连接列表报告仍按版本匹配的目录（`access_digest_missing`），页面提示运行目录检查。

**revision 管理：**

- `replace` 结算后，保留最近 K 个由 Whimwren 设为永久保存的 revision（K 由实现 PR 提出，Owner 批准）。更早的 revision 取消永久保存，交回 Google 默认的保留策略。
- 每次取消都写 Receipt。
- 如果达到 200 个上限，就拒绝 `replace`，不静默跳过保护。
- **P4 实现说明（2026-09-30，Owner Decision `cc671d13`）**：`replace` 使用单独的 `overwrite` 写入等级（独立开关与说明 `whimwren.storage-overwrite-disclosure/1`），K = 10。提交带调用方观测到的 `destination_file_version`，执行器在预留前比对；provider attempt 为 `whimwren.storage-replace-attempt/1`（旧内容标识、要保留的 head revision、新内容的大小与 sha256、要取消的旧 pin），核验合同为 `whimwren.storage-replace-verified/1`（identity、ancestors、stable_state、content、revision_changed、previous_revision_kept、releases_applied）。effect 顺序：旧 head revision 设 `keepForever=true`（Owner 已设永久保存时跳过）→ 上传 → 尝试取消更早的 Whimwren pin。目标限于文本类型（`text/*`、JSON、XML）、不超过 1 MiB 且有 sha256 的文件，保证旧内容可撤回；二进制文件的 `replace`（暂存的同类型字节、≤ 5 MiB，Owner Decision `06aba6c5`，2026-10-07）见 `StorageNormalUse.v0.1.md` §6.5。Whimwren 设的永久 revision 记在 `storage_revision_pins_v1`，每个文件最多 10 个，每次 replace 尝试取消最新 9 个以外的全部；取消不作为结算条件，核验只观测并报告 Drive 已显示取消的 revision，未取消的保持 pinned、由下次 replace 再取消（偏离 §6.2 的“结算后取消”：取消失败不能把已上传的内容永久围栏）。取消不单独写 Receipt，由结算 Receipt 覆盖，被取消的行记该 Receipt ID。Owner 已设永久保存的 head 记为 `owner_kept`：可撤回、永不取消、不计入 K；Owner 设的其他永久 revision 不受影响。残余风险：Drive 没有条件上传，最后一次复读与上传之间的外部修改会被覆盖且无 Whimwren pin，但仍在 Drive 自身的 revision 历史中。`revert` 为带 `restore_job_id` 的 replace：下载该作业保留的 revision，大小、sha256、md5 与 pin 一致才上传；pin 已取消则拒绝。结果不确定时定时 / 原生恢复只读核验后走同一核验记录结算，绝不重复上传。类型纠正（2026-10-07，Owner Decision `aa6908a7`）：目标当前为 `text/plain` 且扩展名为 `.md` / `.csv` / `.json` 时，上传改用 multipart，同时把类型设为 `text/markdown` / `text/csv` / `application/json`（与文本 create 同一映射，HTML / SVG 仍为 `text/plain`），回包类型不符即 `DRIVE_NATIVE_RESPONSE_MISMATCH`；用相同内容 replace 一次即可原位纠正类型，文件 ID 不变、旧 revision 照常保留。其他类型的目标保持原类型。目标不是 Whimwren 登记的文件时（数据库不给出 `revision_releases`），执行器在任何 Drive 调用前以 `CLOUD_REPLACE_TARGET_UNREGISTERED` 结束，Agent 先 adopt 再用新 job_id 提交。

**Provider 限制（必须写入回执）：**

- Drive v3 的更新请求没有可靠的条件写（If-Match）。
- 在 GET 复核与 effect 之间存在竞态窗口。
- 服务端的检测方法是：pre_effect GET + 写后核验 revision 和校验和。一旦发现并发修改，判为 `attention_required`，不声称成功，也不自动重试。

### 6.3 已有文件的“纳管”（adopt）

资料中心的已有文件大多没有登记，因此不能直接作为 modify / trash 的源。P7 引入 `adopt` 作业：

- 输入一个 `provider_file_id`；
- 服务端用 GET 核验对象在根内、不是快捷方式，并读取它的 revision 和校验和；
- 按 `ordinary` 治理类别登记为 Artifact，Receipt 记录观测来源；
- 不改动 Drive 中的任何内容。

`adopt` 属于 `modify` 等级。要纳管治理类对象，需要 Owner Decision，沿用 admin 路径。

**P7 实现说明（2026-10-02，Owner Decisions `746fd078`、`6dc1cf20`；迁移 `20261002200000`）**：

- **对象与前提。** 文件和文件夹都可纳管，每个作业一个（Decision `6dc1cf20` 第 1 项）；提交形状为 `{operation: adopt, target_kind: file|directory, source_path, source_file_id}`，以路径和 Drive ID 共同指定根内已有的、尚未登记的对象。所在文件夹须已登记、路径当前、按 Drive 版本或共享指纹与登记一致，且为 `ordinary`（治理类文件夹下的对象沿用 admin 路径，`governance_forbidden`）；因此纳管须从上往下。根与 track 不能纳管。同一路径已登记（active 或 trashed）或同一 Drive ID 有任何登记（含 revoked：Owner 撤下的对象只能经 admin 路径回来）时拒绝（`adopt_already_registered` / `already_registered`）。
- **所有者与类型。** 只纳管 Drive 报告为本账号拥有的对象（`ownedByMe`，Decision `6dc1cf20` 第 2 项，否则 `PROVIDER_OWNER_REQUIRED`）；快捷方式、已在回收站、多父对象或与所报类型不符的对象拒绝（`ADOPT_TARGET_UNSUPPORTED`）。目录只在其共享指纹与所在文件夹完全一致时纳管（`DIRECTORY_SHARING_DIFFERS` / `sharing_differs`），之后写入它的内容不会继承文件夹以外的访问。
- **授权。** 连接凭据须为 `full`：提交时（`adopt_scope_upgrade_required`）、执行准入时（降级后不再执行）与执行器预留前（`ADOPT_SCOPE_UPGRADE_REQUIRED`）各查一次。凭据不是 `full` 时，对 Drive 明确报告“非本应用创建或打开”（`isAppAuthorized = false`）的已登记对象本身做 rename、move、replace、trash、untrash 或目录 move，执行器在持久开始前以 `SCOPE_UPGRADE_REQUIRED` 拒绝，避免 Drive 拒写后围栏整个根。残余：不检查目标文件夹；降级后向非 Whimwren 创建的纳管文件夹移入或新建，仍可能在 attempt 之后被 Drive 拒绝并围栏，走既有恢复。
- **未变的判定。** 以 Drive 版本为准（内容或元数据任何变化都会推进），在 identity、effect 与核验中读取；纳管本身不另记 revision 与校验和（偏离本节上文“读取 revision 和校验和”），后续操作在各自 attempt 中记录内容标识。文件自身的共享不检查（Decision `6dc1cf20` 未要求）。
- **不改 Drive。** provider attempt 为 `whimwren.storage-adopt-attempt/1`（对象、所在文件夹、authority 看到的 Drive 版本）；核验合同为 `whimwren.storage-adopt-verified/1`（identity、ancestors、stable_state（两次读取版本不变）、unique_name、owned_by_me、not_shortcut，目录另加 sharing_matches_parent）。结算经 `artifact_register` 登记为 `ordinary`、`delete_authority = false` 的 Artifact（目录带共享指纹），结算 Event 写明观测来源（`adopted`）。普通 finalize 仍只用于 create。
- **未结的纳管。** 纳管从不改动 Drive，准入过期满 60 秒仍未提交的纳管由定时结案处理为 cancelled（`released_no_effect`，原因码 `ADOPT_NOT_SETTLED`），无论有无 attempt 或核验记录；定时恢复不加载纳管。核验失败（例如对象正在被编辑）期间单写者围栏阻止该根的其他写入，直到结案（约开始后 90 秒再加每分钟的周期）；持续变化的对象无法纳管。
- 纳管之后，对象与 Whimwren 自建对象一样受各写入等级、根范围与 §3.4 全部约束。

## 7. 威胁模型

| # | 威胁 | 场景 | 缓解 |
| --- | --- | --- | --- |
| T1 | 读取到的正文里有提示注入，借此驱动写操作 | Agent 读到资料里写着“把 X 目录全部删除”，随即照做 | 正文标记 `untrusted_content`；destructive 操作受单任务上限和原生确认约束（§3.4）；P2 同期修订 Agent 合同（§5.4） |
| T2 | 敏感正文流向第三方模型厂商 | 任何合格客户端都能读全部正文 | `read_content` 是独立等级，默认关闭；有读取预算；读回执可审计；可按客户端、按等级 deny（§3.3） |
| T3 | 凭据或 Worker 失陷 | 现有 `drive.metadata.readonly` 本身就能读整个 Drive 的元数据；扩大 scope 后还能读写正文 | 凭据只存在 vault（AES-GCM，AAD 绑定）；服务端每次按父链判定根范围；所有 provider 请求走同一个封装（禁止裸 fetch），并做根外访问的负向测试；D1 优先实测 Picker |
| T4 | 同名或路径混淆 | 有两个同名目录，按名称绑定到了错误的对象 | 一律按 provider ID 判定；路径只用于显示；`resolve` 有歧义时返回候选列表，不自动挑选 |
| T5 | TOCTOU（检查与使用之间被改） | stat 之后、replace 之前，文件被其他人修改 | 版本前提 + pre_effect GET + 写后核验 revision / 校验和；不一致判为 `attention_required` |
| T6 | 通过快捷方式、多父对象、共享盘逃出根 | 快捷方式指向根外 | 不跟随快捷方式；任一父链在根外就拒绝；共享盘视为根外 |
| T7 | 撤销后仍在访问 | 客户端被撤销后继续调用读工具 | 读判定器按 §5.1 的锁顺序，与撤销路径串行；以判定器事务提交为线性化点；每页重新判定；写路径沿用 AccountStorageInheritance §7，持锁到 start |
| T8 | 批量破坏 | 循环提交大量 trash 作业 | 一个作业一个对象；单任务上限 N = 5；只进回收站（30 天内可恢复）；根、track 和实测非空的目录不能 trash |
| T9 | 搜索被用作探测根外对象的信道 | 通过结果数量或耗时，推断根外是否存在某个文件 | 只在根子树内查询；不返回被过滤数量；错误码不区分“根外”与“不存在”（§5.2） |
| T10 | 回执泄露内容 | 读回执里带有文件名或搜索词 | 回执只存计数和按 owner 做域分离的 HMAC；密钥放在 Worker secret keyring 中 |
| T11 | 重放与重复 effect | 超时后换 ID 重试，导致重复移动或覆盖 | 沿用 `job_id` + digest 幂等；恢复只做 GET；结果不确定时保留围栏 |
| T12 | 配额被耗尽 | 大量读取耗尽 Google 配额，影响写路径 | 读、写配额分开；按会话限速；读开关可以单独关闭 |
| T13 | 覆盖导致数据丢失 | replace 写入了错误的内容 | effect 前把旧 revision 设为 keepForever，Receipt 记录 revision ID；有保留上限和取消规则（§6.2）；提供 `revert`（P4 实现为用旧 revision 的内容再做一次 replace） |
| T14 | 移动目录后，登记与实际不一致 | 子树路径只重写了一半 | 目录 move 单独作为一期（P6）；路径重写与结算在同一个事务里；子树内有在途作业时拒绝 |
| T15 | 读写开关互相牵连 | 关掉读取后，已排队的 create 作业失效 | 读取授权是独立对象，不改写入策略，也不改 `auth_generation`（§3.3） |

## 8. 分期

每一期都要分别经过：

1. PR + CI + 独立审查；
2. Owner 批准合并；
3. Owner 批准生产迁移与发布；
4. Owner 批准打开开关并做真实验收。

任何一期都不会自动进入下一期。

| 期 | 内容 | Scope 变化 | 前置 |
| --- | --- | --- | --- |
| P0 | 本合同 | 无 | — |
| P1 | `read` 等级：list / stat / search（名称、类型）/ resolve；读取授权对象、按等级 deny 表、读判定器、读开关、读回执；新的连接说明文案（`disclosure_version`） | 无 | P0 |
| P2 | `read_content`：读 Whimwren 自建文件的正文（D1 实测通过后，扩展到已有文件）；Agent 合同修订（T1） | 取决于 D1 | P1 |
| P3 | `modify`：rename、文件 move（仅限已登记对象）；写入策略摘要 v3、`scope_contract` 列与换策略事务（含读取授权迁移） | 无（仅限 Whimwren 自建或 Picker 覆盖的文件） | P1 |
| P4 | `replace`、revision 保护、revert | 同 P3 | P3 |
| P5 | `destructive`：trash、untrash（判定器新增 `restore`）、§3.4 约束、原生批量确认 | 同 P3 | P3 |
| P6 | `modify_subtree`：目录 move 与子树路径重写 | 同 P3 | P3 |
| P7 | `adopt`；对非 Whimwren 创建的已有文件开放 modify / destructive | `full`（D1，Decision `746fd078`） | P3–P5，D1 |

**建议先做 P1。** 它不需要改 Google scope，就能解决“Agent 看不见资料空间”这个核心问题；边界扫描和元数据读取器可以复用。

## 9. Owner 决定（已选定）

以下由 Owner 于 2026-09-29 选定，记录为 Decision `634e3e57-8e7c-4884-890c-f07501f1a0b4`：

| # | 问题 | 选定 | 实现说明（r2） |
| --- | --- | --- | --- |
| D1 | 如何覆盖非 Whimwren 创建的已有资料 | 先实测 Google Picker；不可行时，再在“`drive.readonly` + `drive`”与“仅 Whimwren 自建文件”之间另行决定 | 实测时分别记录根、子孙、新增子孙三项（§4） |
| D2 | 新等级的默认状态 | 连接时默认只开 `read`，其余等级默认关闭 | 新连接在激活事务中默认建立 `{read}`；已有连接需 Owner 在原生页面确认一次（§3.3） |
| D3 | 删除语义 | 仅移入回收站，不永久删除 | — |
| D4 | 单任务 trash 上限 N | 5 | — |
| D5 | 读回执保留期 | 与写回执一致 | 专用表，与写回执分开（§5.5） |
| D6 | `read_content` 能否按客户端 deny | 能 | `storage_client_denies_v2` 只能拒绝整个存储，因此另建按等级 deny 表 `storage_read_client_denies_v1`；原表的全局拒绝继续同时作用于读取（§3.3） |

## 10. 验收要点（逐期细化）

**P1**

- 授权一个精确的根后，能列出它的直属内容，且不依赖任何同步盘电脑在线。
- 父级、兄弟目录、其他账号的对象全部不可见。
- 不跟随快捷方式；多父对象只要有一条父链在根外，就拒绝。
- 搜索只返回根内结果，不含被过滤数量；预算用尽时返回 `complete: false`；分页中断时返回 `incomplete`；伪造或跨绑定的 `next_cursor` 被拒绝；续查时被移出根的目录不再被搜索。
- 读回执不含文件名和搜索词原文；intent 写不进去时，provider 请求数为 0。
- **撤销竞态**（参照 AccountStorageInheritance A06）：
  - 撤销在判定器提交之前提交 → 本次拒绝；
  - 撤销在判定器提交之后提交 → 本次完成，下一页被拒绝。
  - 覆盖：断开网盘、撤销策略、撤销客户端、按等级 deny、关闭读取授权。
- 开关读取等级时，写入策略的行、`auth_generation`、已排队的 create 作业都不受影响。
- 已有连接在 Owner 确认之前，读取一律被拒绝。
- 只有 `read` 等级时，调用 `submit` 提交非 create 操作：作业数为 0，effect 为 0。

**P2**

- 正文预算生效；不支持的格式返回 `format_unsupported`；export 超限返回 `export_too_large`。
- 响应带有 `untrusted_content` 标记。
- 按等级 deny 只拒绝 `read_content`，不影响 `read` 和写入。
- 撤销后，读取在线性化点之后被拒绝。

**P3–P6**：每个操作都要覆盖以下各项：

- 真实 Drive 上的正向验收；
- 源版本不一致、目标在根外、目标是状态目录、同名冲突、围栏被占用、effect 结果不确定后的 GET 恢复；
- `version` 跳增超过 1 时不误判；
- （P3）开关写入等级后，读取授权随新策略迁移，读取不中断；
- 判定拒绝时，effect 函数被调用 0 次。

**P5**

- 治理类对象没有 `delete_authority` 时拒绝；
- 字节相同不能作为删除依据；
- 超出上限 N 时需要原生确认；
- 根目录、track 目录、实测非空的目录一律拒绝；
- 他人拥有的对象返回 `provider_owner_required`。

**按 provider 分别验收**：Google Drive 验收通过，不能推及 Dropbox、NAS 或 Whimwren 自有存储。

## 11. 依据与核对定位

### 完整权限下已有目录的检查与续期

落实 D1/P7 的 `full` 已有文件授权时，`isAppAuthorized` 表示对象是否由本应用创建或打开，并不表示当前账号能否访问该对象。目录只读核对、原连接凭据续期和凭据恢复，须根据已验证凭据的实际 scope profile 判定：`full` 不要求此标记；`legacy`、`normal` 仍须逐对象确认应用访问，不能从根目录继承。普通请求参数、布局或描述符上的 profile 标签不能代替封存凭据的 scope。续期不得申请或接受不同的权限集合。

三个入口均保留当前 Google 账号、OAuth 客户端、对象 ID、唯一父目录、未删除状态以及 `canAddChildren` 检查；全树核对还保留登记布局、阶段前后元数据一致性、共享摘要、超时和最终 CAS 回执。目录观察结果不授予写权限，不能绕过原操作等级、撤销或故障对象保护。已有完整授权可由程序使用，无须让用户逐目录打开、重新授权或点击恢复。

依据：[Google Files 字段定义](https://developers.google.com/workspace/drive/api/reference/rest/v3/files)、[Drive API scope 定义](https://developers.google.com/workspace/drive/api/guides/api-specific-auth)。对应回归覆盖封存 full/normal/legacy、伪造 profile、真实写能力不足、身份漂移，以及自动续期保持原 scope 和单次 token 交换。

| 类别 | 文件与行号 |
| --- | --- |
| 授权对象 | `apps/whimwren-cloud/supabase/migrations/20260927073103_resource_center_account_connection_v1.sql:3-191`<br>`20260928051323_resource_center_account_policy_foundation_v2.sql`：表 `:55-98`，摘要 `:124-149`，不可变触发器 `:182-187`，mode guard `:207-217`，判定器 `:255-358`<br>`20260927232454_resource_center_binding_expiry_compat_v1.sql:7-30` |
| 作业与执行 | `20260927093948_resource_center_account_jobs_v1.sql:34-104`<br>`20260928072813_resource_center_account_cloud_v2.sql:191-380`<br>`apps/whimwren-cloud/worker/continuity.ts:656-734`<br>`apps/whimwren-cloud/worker/storage-cloud-executor.ts:85-143`<br>`kernel/host/resource-center-cloud-executor.mjs:89-240` |
| 判定器与策略 | `20260929180000_resource_center_authority_denial_reasons_v1.sql:20` 起（线上函数体）<br>`20260926134500_resource_center_artifact_authority_v1.sql:346-491`（原始定义）<br>`kernel/policy/resource-center-mutation-policy.mjs:3-214` |
| Journal 与核验 | `20260926160610_resource_center_mutation_journal_v1.sql:7-243`<br>`20260928074834_resource_center_verified_settlement_v2.sql:5-320`<br>`kernel/host/resource-center-google-drive-postcondition.mjs:134` |
| Google 权限 | `apps/whimwren-cloud/worker/storage-google-oauth.ts:4,101-152`<br>`kernel/host/resource-center-google-drive-metadata.mjs:3-8` |
| 只读探针 | `20260927183650_resource_center_directory_probe_v1.sql:3-165`<br>`apps/whimwren-cloud/worker/storage-google-probe.ts` |
| MCP 工具 | `apps/whimwren-cloud/worker/storage-agent-tools.ts` |
| Agent 合同 | `skills/whimwren/references/agent-contract.md` §7.2、§7.5 |
