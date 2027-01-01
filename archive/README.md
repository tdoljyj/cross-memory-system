# archive/：冻结的历史文档、证据与脚本

这个目录放已经退出当前入口、但字节被校验值或追溯需要钉住的历史材料：阶段性执行计划与 Gate 验收材料、历史文档、
验收证据快照、Phase 2 资格验证脚本等。B8-A1 用 `git mv` 把它们从原位置整体挪进来，blob 不变，**只读、不再修改**；
需要引用它们时按新位置引用，不要在这里新增、改写或删除文件。

当前入口（README.md、AGENTS.md、docs/README.md）只保留仍服务现行工程执行的文档；这里的材料不作为当前状态或
业务 Canonical Truth 的来源，要核对精确版本与 Authority 才能引用。

## 原位置 → archive/ 新位置（B8-A1 挪移的 14 处）

| 原位置 | archive/ 新位置 |
|---|---|
| `artifacts/README.md` | `archive/artifacts/README.md` |
| `artifacts/clued-validation/` | `archive/artifacts/clued-validation/` |
| `artifacts/v17-audit-inputs-20260904/` | `archive/artifacts/v17-audit-inputs-20260904/` |
| `docs/clued-two-level-views/` | `archive/docs/clued-two-level-views/` |
| `docs/execution-plans/` | `archive/docs/execution-plans/` |
| `docs/history/` | `archive/docs/history/` |
| `docs/maintenance/beamingface-branding.md` | `archive/docs/maintenance/beamingface-branding.md` |
| `docs/maintenance/kooyumi-ci-check-cutover.md` | `archive/docs/maintenance/kooyumi-ci-check-cutover.md` |
| `docs/r3-gate0/` | `archive/docs/r3-gate0/` |
| `docs/r3-gate1/` | `archive/docs/r3-gate1/` |
| `docs/r3-gate3/` | `archive/docs/r3-gate3/` |
| `docs/r5-kernel/` | `archive/docs/r5-kernel/` |
| `docs/r5.1/` | `archive/docs/r5.1/` |
| `scripts/phase2-qualification/` | `archive/scripts/phase2-qualification/` |

挪移按段进行（每段 ≤200 文件，blob 不变）。收尾后读取方、检查清单（`.gitattributes`、
`config/whimwren-rename-map.json`、`config/whimwren-brand.json`、`config/test-clock-debt.txt`、
`scripts/ci/main-entry-legacy.json`、`scripts/ci/ci-uncovered-tests.json` 等）只认 `archive/` 位置，旧位置再出现文件即报错。

## 没挪的路径与原因（B8-B：报 Owner 的保留行）

| 路径 | 没挪的原因 |
|---|---|
| `memory/**` | 现行记忆导出：`sync-memory.py` 和已装客户端按这个路径取，挪不动。 |
| `apps/{clued,whimwren}-cloud/supabase/migrations/**` | 已应用的数据库迁移：新库重放的唯一现行链，迁移账本、本地迁移、生产 schema 校验和发布流程都按 `supabase/migrations` 路径读；生产库按文件逐个校验字节。 |
| `.gitleaksignore` | 按历史提交和路径记下的指纹，gitleaks 只在仓库根按文件名读它；改了就对不上旧提交。 |
| `artifacts/whimwren-two-level-snapshots/**` | 记忆发布的现行指针（`memory-publication-gate.yml:7` 在读），不是历史证据，不能挪。 |
| `development/projections/multitrack/**` | 有现行 CI 在读（`development/projections/**` 其余部分属后面的 B8-A3）。 |
| `scripts/ci/clued-*-sources.json` 等 10 个 | 现行门禁在读（`git grep -l` 命中 55 个现行文件），钉住历史工作流原文与旧 blob 哈希，挪不动；见 `config/whimwren-rename-map.json` 的 `keep-ci-pinned-histories` 行，具体为：`scripts/ci/clued-control-workflow-sources.json`、`clued-production-publisher-sources.json`、`clued-gated-proof-profiles.json`、`clued-gated-proof-role-specs.json`、`clued-merge-reconcile-source.json`、`clued-handover-external-source-pins.json`、`clued-non-pr-control-sources.json`、`clued-publisher-qualification-sources.json`、`clued-standard-runner-actor-sources.json`、`clued-reader-budget-cache.test.mjs`（都在 `scripts/ci/` 下）。 |

以上都是**保留行**，已按 B8-B 报 Owner；映射表与不可改清单里给它们留了对应的 keep 行。

## 还没挪、留给后续批次的

- `legacy/**`：旧引擎封存代码，B8-A2 处理。
- `work/**`（除 `work/independent-ci-resident-v1/**`、`work/actions-hosted-migration/**`、`work/ci-required-tests-v1/**` 三个仍被 CI 引用的目录）与 `development/**`（除 `development/projections/multitrack/**`）：B8-A3 处理。

## 说明

- B8-A1 收尾时，14 处原位置里仍留有 14 个 `.gitattributes`（各被挪目录下的一份，内容与 `archive/` 下同名文件一致），
  它们不是被挪材料本身，按简报要求只在此列出、未代办挪移。
