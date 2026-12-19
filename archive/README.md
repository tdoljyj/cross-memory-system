# 历史归档（`archive/`）

这里放的是 Whimwren 改名第 8 批（B8-A1，Task 489152fa）从现行树挪进来的历史文档与证据树，
原相对路径整体保留（`docs/x` → `archive/docs/x`，`artifacts/x` → `archive/artifacts/x`，
`scripts/x` → `archive/scripts/x`）。

## 冻结规则

- 本目录下的内容一律**冻结**：不再演进、不再修改、不再删除，也不再随新名字更新。
- 文件里出现的**旧品牌名（Clued、KooYomi、BeamingFace 等）原样保留**，不做替换；它们是历史记录，
  不是现行代码。后续的“旧名清理”只扫现行树，不扫 `archive/`。
- 新名字一律走新迁移/新文档；不要为了改旧名而编辑这里的文件。
- 文件字节在挪移时未改（`git mv`，只改路径）。

## 挪进来的树（原路径 → 归档路径）

| 原路径 | 归档路径 | 说明 |
|---|---|---|
| `docs/history/**` | `archive/docs/history/**` | 已退出当前入口的历史文档（ADR-CLD / ADR-MIV / vNext 基线等） |
| `docs/execution-plans/**` | `archive/docs/execution-plans/**` | phase2 结构与治理的执行计划与证据 |
| `docs/r3-gate0/**` | `archive/docs/r3-gate0/**` | R3 门禁 0 基线 |
| `docs/r3-gate1/**` | `archive/docs/r3-gate1/**` | R3 门禁 1 ADR |
| `docs/r3-gate3/**` | `archive/docs/r3-gate3/**` | R3 门禁 3 方案与基线 |
| `docs/r5.1/**` | `archive/docs/r5.1/**` | R5.1 收尾报告与收据 |
| `docs/r5-kernel/**` | `archive/docs/r5-kernel/**` | R5 内核合同与证据 |
| `docs/clued-two-level-views/**` | `archive/docs/clued-two-level-views/**` | 两级五视图体系设计文档与快照 |
| `docs/maintenance/beamingface-branding.md` | `archive/docs/maintenance/beamingface-branding.md` | BeamingFace 品牌维护记录 |
| `docs/maintenance/kooyumi-ci-check-cutover.md` | `archive/docs/maintenance/kooyumi-ci-check-cutover.md` | KooYomi CI 检查切换记录 |
| `artifacts/**`（除 `artifacts/clued-two-level-snapshots/**`） | `archive/artifacts/**` | 已发布验收证据（`artifacts/README.md`、`artifacts/clued-validation/**`、`artifacts/v17-audit-inputs-20260904/**`） |
| `scripts/phase2-qualification/**` | `archive/scripts/phase2-qualification/**` | phase2 资格化控制器与运行材料 |

## 不挪的保留项（B8-B）

以下路径虽然同样属于“历史/证据”，但**留在原地、不挪进 `archive/`**；原因是现行门禁在读，或字节被钉住不可改。
每条后面的文件名是仓库里实测读它的现行文件（不是猜的）。

1. **`memory/**`** —— 历史记忆事件与对象，按原字节保存；`config/whimwren-brand.json` 的 `immutable` 把它列为不可改。
   现行入口仍按原路径读它（`memory.py`、`scripts/sync-memory.py`、`scripts/sync-memory.ps1`）。
2. **`apps/{clued,whimwren}-cloud/supabase/migrations/**`** —— 已应用的数据库迁移，生产库按文件校验字节，
   改路径或改字节都会让迁移校验失配（新名字由新迁移引入，归 B5）。`config/whimwren-brand.json` 的 `immutable` 已钉住。
3. **`.gitleaksignore`** —— 按历史提交和路径记下的指纹，改了就对不上旧提交；gitleaks 门禁直接读仓库根的本文件。
4. **`artifacts/clued-two-level-snapshots/**`** —— 现行工作流 `.github/workflows/memory-publication-gate.yml:7`
   的 `paths:` 触发器在读（`- artifacts/clued-two-level-snapshots/**`）；挪走这个工作流就再也不会被触发。
5. **`development/projections/multitrack/**`** —— 现行门禁在读：`.github/workflows/multitrack-governance-projection.yml:7`
   的 `paths:` 触发器、`scripts/governance/validate_multitrack_projection.py:11-12`（校验器直接读的
   `CurrentGovernanceInventory.projection.json` / `.md`）、`development/contracts/multitrack/RepositoryProjection.contract.json:59-60`。
6. **`scripts/ci/clued-*-sources.json`** —— 现行门禁在读的钉表，挪走即红（多处按 `scripts/ci/...` 绝对路径读）。实测列到的文件：
   - `scripts/ci/clued-control-workflow-sources.json`（读它：`scripts/ci/clued-control-workflow-source.mjs:7`、`scripts/ci/clued-control-source-pins.mjs:13`、`scripts/ci/clued-release-door.test.mjs:157`）
   - `scripts/ci/clued-non-pr-control-sources.json`（`scripts/ci/clued-non-pr-control-source.mjs:8`）
   - `scripts/ci/clued-production-publisher-sources.json`（`scripts/ci/clued-production-publisher-source.mjs:6`、`scripts/ci/validate_runner_budget_policy.py:930`、`scripts/ci/clued-work-admission.test.mjs:1387,1439`）
   - `scripts/ci/clued-publisher-qualification-sources.json`（`scripts/ci/clued-publisher-qualification-source.mjs:7`、`scripts/ci/clued-gated-proof-runtime.test.mjs:31`）
   - `scripts/ci/clued-standard-runner-actor-sources.json`（`scripts/ci/clued-standard-runner-actor-source.mjs:9`）
   - `scripts/ci/clued-handover-external-source-pins.json`（`scripts/ci/clued-handover-external-provider.mjs:94`、`scripts/ci/clued-handover-external-source-check.mjs:34`、`scripts/ci/clued-release-door.test.mjs:155`）
   - `scripts/ci/clued-merge-reconcile-source.json`（`scripts/ci/clued-merge-reconcile-source.mjs:8`、`scripts/ci/check-pinned-registries.mjs:12`）

   注：设计依据 B8-B 段写这组是“10 个”；本轮在 `scripts/ci/` 实测只找到以上 7 个匹配
   `clued-*sources.json` / `clued-*source*.json` 的现行 JSON 钉表（5 个 `*-sources.json` + 2 个 `*-source*.json`），
   其余 3 个**未核实**，需 DESK 复核（不要按“10 个”硬凑）。
