# 计数器的逐 PR 正面证明

本脚本通过已认证的 `gh` 读取 GitHub。需要 Node.js 24 以上版本和仓库的 Contents、Pull requests、Issues、Actions、Checks、Deployments、Environments 读权限。GitHub 只向有权修改规则集的调用者返回 `bypass_actors`。经典分支保护接口对细粒度凭据要求仓库的 Administration 读权限。旁路名单或经典保护不可读时退出。 [规则集接口](https://docs.github.com/en/rest/repos/rules#get-a-repository-ruleset) · [经典分支保护接口](https://docs.github.com/en/rest/branches/branch-protection#get-branch-protection)

~~~powershell
node scripts/ci/retrigger-counter.mjs --since 2026-11-18T00:00:00+08:00 --until 2026-11-19T00:00:00+08:00 --exclude 123 --exclude 456
~~~

窗口按 main 活动时间取左闭右开区间。`--cache <目录>` 指定断点目录，默认 `%LOCALAPPDATA%`（没有时 `~/.cache`）下的 `retrigger-counter/<owner>/<repo>`。`--exclude` 可重复传入 PR 编号，供 DESK 排除 Dependabot、测试用空 PR 等对象。JSON 会回显排除项，被排除的 PR 仍出现在逐条结果中。排除只影响连续数：排除项不计入也不归零连续数，不跳过任何读取——落地链必须读 `/commits/<X>/pulls`、`/pulls/N` 才知道是 N，节点状态也会套到别的样本。

## 样本和证明

1. **落地。** 从 main 的仓库活动取样，同一批按第一父链从旧到新排列。各条活动必须相接，最新记录须匹配 main 端点。列车落地同时核对四项。
   - 列车 App ID 取自 main 生效规则中 `kooyumi-train-landed` 的唯一 App 钉。
   - Bot 登录取自该 PR 落地 head 上 `app.id` 等于列车 App ID 的检查。取唯一非空 `app.slug`，再加 `[bot]`。检查的名字、状态和结论均不限。此步只用于识别 Bot 登录，准入由流水线校验。slug 缺失或有多个不同值时，仅对应 PR 记 `train-app-unverified`。同批证据给出的登录不一致时，须以各成员自己的检查对上 main 推送者。
   - main 活动须为 `push`，发起者须为上述 Bot，`after` 为 S。沿 S 的第一父链回到 `before`，每个成员对应的合并提交的第二父须等于该 PR 的落地 head。
   - 暂存分支活动须显示同一 Bot 在 main 落地之前将暂存分支指到 S。

   页面合并以活动的 `after` 精确查找 PR，记未证实。`kooyumi-train-landed` 是限制页面合并的规则项，列车不会在 S 上发布它。能在节点上驱动 `clued-control` 的人理论上可以让列车代推。
2. **推送历史。** 逐页检查 PR 分支活动，须从该次 `branch_creation` 连到落地 head。推送数含分支创建与后续每次变更。当分支已删除、来自 fork 或活动保留期不足时，仍须以实际返回的记录核实。
3. **每次推送。** PR 分支上的 Bot 推送均记未证实。User 内容推送分别检查树发生变化、分支前进且活动不是强推、完整新增提交范围不包含合并提交。创建没有旧分支端点，取本次落地前的 main 对象与第一个 head 的共同祖先作为初始比较基点，缺基点则记未证实。
4. **规则和 PR 运行。** 读取出数时生效的规则和旁路名单。main 有落地检查钉时逐条核旁路，不符项收集后一次报全并退出：任何非 App 旁路（User、Team、OrganizationAdmin、RepositoryRole、DeployKey）均不符；带落地检查的规则集旁路须恰为列车 App 且为 `always`；暂存分支创建、更新和删除规则所在规则集须含列车 App 的 `always` 旁路，其余 App 旁路允许并写进 `config.staging_extra_bypass`（证明落在推送记录的发起者上，多一个 App 只让结果更严）；其他规则集旁路须为空或恰为列车 App。经典分支保护接口必须明确返回分支未受保护的 `404`。规则不可读时退出。main 缺少落地检查项时输出 `train_landing: "not-enabled"`，照常报告样本，已证实及连续数均为 0。此时 User 的 `pr_merge` 记 `user-action`，`push` 落地记 `train-app-unverified`。按每次推送的 `after` 读取检查和 Actions 运行，包含后来被强推移除的 head。按检查名称、应用 ID 和检查套件 ID 找到承载必需检查的工作流。核对所有额外尝试和 `workflow_dispatch` 的初次发起，分别读取额外尝试的 `triggering_actor` 和首次运行的发起者。必需工作流上的 User 与 Bot 发起都记未证实。非必需工作流（如上车门）只记开始早于落地、发起者不是 Bot 的那些；disposable 工作流第 1 次失败后由 `github-actions[bot]` 自动重跑是正常路径，不记。
5. **暂存运行。** 从样本的首次推送起读取 `clued-train/staging` 与 `whimwren-train/staging`（Whimwren 改名前后两个名字，改名期间两边都可能出现；暂存规则、分支端点和活动都两套各读一遍，两套记录合并计数，B8 删旧名后只留新名）的活动，校验活动相接和最新分支端点。沿每个 S 的第一父链走到当时 main 的祖先，按每步第二父关联样本。把暂存分支指到 S 的发起者必须是列车 App。直接按 S 的 SHA 读取运行，包含额外尝试与 dispatch。`batches` 给出关联的必需工作流 push 运行号、暂存 SHA 和样本成员。
6. **执行者运行。** 列车 App 私钥在环境 `clued-admission`（历史时段）与 `whimwren-admission`（Whimwren B4-2 起；B8 删旧环境后只留新名）这两个环境里，可被手动派发或重跑的工作流持有，身份本身不算证明。两个环境都须存在且部署分支策略恰为 main，否则与旁路不符项一起报错退出。两个环境的 main 部署各读一遍、持有时段合并，读取的是创建于样本最早推送前 1 小时到最后一次落地之间的部署：部署连同状态用 GraphQL（`repository.deployments`，按创建时刻倒序，每页 100 条）按游标分页读取，非 main 的部署在本地筛掉，分支已删、`ref` 为空的按 REST 部署详情取 ref；某条部署的状态多于本页条数时对该条改读 REST 状态列表，读到的少于 `totalCount` 报错；重复部署内容不一致判读取期间变化。运行详情按工作流预取：先单取一个未缓存的持有作业运行得到 `workflow_id`，再从新到旧翻 `/actions/workflows/<id>/runs`（不带筛选，不受“带筛选最多 1000 条”限制），读到早于该区间再往前 1 小时的那页即停；每个工作流只翻一次，读不全的工作流照旧逐个单取。从部署状态 `log_url` 取运行号和作业号，`in_progress` 到首个终态为持有身份时段。运行为 `workflow_dispatch` 且发起者是 User，或该作业所在的第 2 次起尝试由 User 发起，即为人工；`schedule`、`workflow_run` 的 `triggering_actor` 继承仓库 Owner，只看 actor 会误判。每次列车推送（main 落地和暂存推送）须落在至少一个持有身份时段内且覆盖它的作业全为自动发起，否则记 `train-app-unverified`。人工发起的持有身份运行与 PR 在途时段（首次推送到落地）相交即记 `user-action`，发起者为仓库 Owner 时进入 `desk_reconciliation`。认不出发起方式的持有身份作业（`log_url` 只到运行层、或发起者既不是 User 也不是 Bot），覆盖列车推送或与在途时段相交，都记 `train-app-unverified`，不当人工干预销账。
7. **停机与重开。** 读取这些 head 上由仓库 Owner 发布的节点状态，按时间和状态 ID 分段。与 PR 从建立到落地的在途区间相交的 HALT 和时间线里的重开均登记为人工干预。状态 ID 区分同秒、同节点、同码的停机段。

## DESK 对账

- `prs` 给出 `proven`、首次推送和落地时刻、推送次数及逐条未证实项。推送历史无法核实时，时刻和次数为 `null`。可直接用这些字段对账“每 PR ≤2 个 head”和“3 个 PR ≤3 小时”。
- `executor_runs` 列出窗口内持有列车身份的作业：运行号、作业号、事件、尝试号、是否人工（`null` 为认不出）及北京时间时段。`config.staging_extra_bypass` 列出暂存规则集里列车 App 之外的 App 旁路。
- 汇总 `unverified` 每项带 PR 编号、原因和证据链接。`workflow-bot-action` 表示落地与暂存证明之外的 Bot 动作，`user-action` 表示 User 发起的落地、暂存变更、额外尝试或 dispatch，`train-app-unverified` 表示缺少列车 App 身份或落地所需的 S 证据。`read-unverified` 表示该样本相关的读取没有读全（stage 给出是分支活动、推送、时间线、节点状态、检查、运行还是尝试），按未证实处理：连续数归零，不跳过。`current_streak` 为窗口末尾连续已证实 PR 的数量，未证实会归零，显式排除项跳过。
- `desk_reconciliation` 列出以仓库 Owner 身份发起的额外尝试及 dispatch，每项带 PR、运行号、尝试号和 head。带号提示上线前，DESK 可用节点上对应运行号与尝试号的补跑或补发记录逐条销账。这些条目在脚本输出里仍判未证实。未来带号提示由 Owner 登录发布，拥有同一登录的人也能手写同样的状态。
- 进度写 stderr，stdout 只出一行 JSON。首行带脚本版本（sha256 前 12 位）和时段；之后每进一段、每处理完一个落地或样本 PR（`#N i/总数`）、距上一行满 60 秒（心跳）各写一行，每行带北京时间、段名、已发请求数、缓存命中数和最近响应头里 core、graphql 的余量与重置时刻；末行写结束状态和用时。
- 撞限等到重置接着读：每次读取都带响应头，HTTP 403/429 且剩余额度为 0、带 `retry-after` 或为 GitHub 限流提示，或本机 gh 入口退出码 75（`GH_RATE_LIMITED`），按 [GitHub 文档](https://docs.github.com/en/rest/using-the-rest-api/best-practices-for-using-the-rest-api#handle-rate-limit-errors-appropriately)等待后重读同一路由，等待不占重试名额、不记成 `read-unverified`：有 `retry-after` 按它等；剩余为 0 时等到 `x-ratelimit-reset` 后 1 秒；入口拒绝时读一次 `rate_limit`（不计额度）取该桶重置时刻；都没有属二级限流，先等 60 秒，连续再撞按次翻倍。每次等待写一行“撞限（桶），等到 HH:MM:SS（北京）”。不设请求数或页数上限。报错输出带 `coverage`：`requests`、`routes`、按段计数 `stages`（rules、main-activity、landings、samples、checks、staging、runs、attempts、executor）和 `cache_hits`。按 SHA 的提交与比较（含各页）、已完成的作业与尝试取到即写进 `--cache` 目录（先写临时文件再改名），进程被杀后用同一目录再跑只补缺的，会变的列表每次新读；缓存读写出错只当未命中。
- 其余 GH 读取失败后最多重试三次。PR 分支活动、单次推送、时间线、检查、运行列表、额外尝试与 dispatch 首发读不全时，只给受影响样本记 `read-unverified`，整轮照常出数（`status` 仍 `ok`，该样本 `proven=false`）；节点状态读不全给全部样本各记一条。main 活动、暂存活动、规则与旁路、落地绑定、执行者读不全仍报错退出 1，不提供连续数。比较端点不设自定上限，仍用 `total_commits` 核读全；合并提交按推送汇总为一条 `push-contains-merge`，`merge_commits` 给出个数。活动链断裂、页缺失或无法绑定 PR 时输出 `status: error` 并退出 1，不提供连续数。
- GitHub 活动的实际保留期尚未验证。`coverage.staging_activity_since` 给出样本的最早推送时刻，分支历史缺失时以创建时刻查询并保留该样本的未证实项。未落地、因流程放弃和重提的 PR 由 DESK 按 Task 对账。空闲停机可能没有 GitHub 状态，宣布满十个前仍需按窗口核对在班节点的 `state/receipts/*-owner-request.json` 中的复位回执。
