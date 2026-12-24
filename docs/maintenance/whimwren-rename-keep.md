# Whimwren 改名 B8-B：挪不动的保留行报告

Task `ddbf0a14`。依据 `D:/w/tmp/PLAN-489152fa-B71c-B8-20261219.md` §2.1 “B8-B 挪不动的保留行报告”。
工作树 `D:/w/tmp/wt-489152fa-b8b`，HEAD `b2f17f8f035667c66b27d59268dd562127d354d9`。

本报告逐条列出 B8 归档时**不能挪、也不能改字节**的位置。每一节“谁在读”都是本轮在这棵工作树里用 `git grep -l` 实查的结果（命令写在节里，总数是实查输出行数，不沿用设计依据里的旧数字）。

---

## 1. `memory/**`

**为什么不挪不改**：这是现行的历史记忆导出（`memory/manifest.json` 在仓库里）。`memory-publication-gate.yml` 的 `pull_request_target` 触发路径直接列 `memory/**`（`.github/workflows/memory-publication-gate.yml:6`）；`scripts/verify-memory-publication.mjs:8` 读 `memory/manifest.json`，`:59` 用 `memory/` 前缀判变更；`scripts/memory.py:170`、`:201` 把 `memory/manifest.json` 写进 `sources_read`；`scripts/sync-memory.py:442` 明确拒绝写 `memory/`（只读导出视图）。挪走会断记忆发布门禁和记忆同步。映射表 `keep-memory` 行（`config/whimwren-rename-map.json:30-38`）记的也是这一条。

**谁在读**（实查命令与结果）：
```
git grep -l -F "memory/" -- scripts .github config tests apps/clued-cloud/scripts apps/clued-cloud/worker apps/clued-cloud/tests apps/whimwren-cloud ":(exclude)apps/clued-cloud/worker/generated"
```
命中 **29 个文件**。前几个：
- `.github/workflows/memory-publication-gate.yml`（:6 触发路径）
- `scripts/verify-memory-publication.mjs`（:8 `memory/manifest.json`，:59 判 `memory/` 变更）
- `scripts/memory.py`（:170、:201 `sources_read`）
- `scripts/sync-memory.py`（:442 拒写）
- `apps/clued-cloud/scripts/two-level-snapshot.mjs`、`apps/clued-cloud/scripts/user-memory-bundle.mjs`、`apps/clued-cloud/scripts/stage5-legacy-dry-run.mjs`
- 其余为 `scripts/ci/*` 测试、`scripts/phase2-qualification/preentry-parent|projection-rebuild-preparation`、`tests/test_p4_canonical_first.py`、`tests/test_p6_release.py`、`tests/test_v16_root_cutover.py`、`config/whimwren-{brand,rename-map}.json`、`apps/clued-cloud/worker/storage-read-pdf-client.ts`。

**以后什么条件下可以处理**：**永久保留**。只要现行记忆导出仍以 `memory/` 这个路径发布（门禁与映射表 reason 记的已装客户端都按这个路径取），就既不能挪也不能改字节；要动需要 Owner 另定“记忆导出路径也改名”，并同时改门禁与已装客户端，不在 B8 范围。

---

## 2. `apps/{clued,whimwren}-cloud/supabase/migrations/**`

**为什么不挪不改**：已应用的数据库迁移，生产库逐个校验字节，不能改；新库重放链、生产 schema 校验和发布流程都按 `supabase/migrations` 这个路径读（映射表 `keep-applied-migrations` 行，`config/whimwren-rename-map.json:60-68`）。

**路径实查**：工作树里只有 `apps/clued-cloud/supabase/migrations/**`（`git ls-files apps/whimwren-cloud/supabase/migrations` 无输出）；该目录最后的文件是 `apps/clued-cloud/supabase/migrations/20261219010000_whimwren_b7_dual_names_v1.sql`。设计依据里的 `{clued,whimwren}` 通配目前只命中 `clued` 这一支。

**谁在读**（实查命令与结果，限现行门禁/脚本，不含测试）：
```
git grep -l -F "supabase/migrations" -- .github scripts/ci apps/clued-cloud/scripts apps/clued-cloud/worker apps/whimwren-cloud/scripts apps/whimwren-cloud/worker ":(exclude)*.test.mjs"
```
命中 **21 个文件**。前几个：
- `.github/workflows/whimwren-cloud-production-release.yml`（:439 `supabase/migrations/$name`、:606、:43 注释），以及 `.github/workflows/information-flow-e2e.yml`（:27、:42 触发路径）
- `apps/clued-cloud/scripts/production-schema-chain.mjs`（:4 仓库迁移链）
- `apps/clued-cloud/scripts/production-schema-drift.mjs`（:515 `MIGRATIONS_PATH = 'apps/clued-cloud/supabase/migrations'`，:529）
- `apps/clued-cloud/scripts/production-release-gate.mjs`（:15 `migrationPathPrefix`）
- `apps/clued-cloud/scripts/generate-imprint-domain-rules.mjs`、`apps/clued-cloud/worker/model-domain-policy.mjs`
- `scripts/ci/check-pinned-registries.mjs`、`scripts/ci/ci-required-selection.mjs`、`scripts/ci/clued-g4-fresh-start.mjs`、`scripts/ci/clued-release-door.mjs`、`scripts/ci/clued-handover-external-{driver,source-check}*.mjs`
- 其余是 `scripts/ci/clued-{gated-proof-profiles,handover-external-source-pins,production-publisher-sources}.json`、`scripts/ci/cron-budget-allowlist.json`、`scripts/ci/fixtures/workflow-profiles-69e30b6/profiles.disk3.json`、`apps/clued-cloud/worker/generated/agent-contract.ts`（合同正文提及，不是读路径）。
- 另：同一命令去掉 `:(exclude)*.test.mjs` 后还有大量 `apps/clued-cloud/tests/*-db.test.mjs` 用该目录建测试库（本轮未对这一组逐个计数）。

**以后什么条件下可以处理**：**永久保留**（已应用迁移的字节不改）。新名字由新迁移引入；旧迁移只能随数据库收缩（B8-M）在 Owner 定时后按发布工作流处理，目录本身不挪、不改字节。

---

## 3. `.gitleaksignore`

**为什么不挪不改**：按历史提交记下的泄漏指纹。gitleaks 只在被扫目录根按文件名读 `.gitleaksignore`；`scripts/ci/push-preflight.mjs:163` 把 `.gitleaksignore` 列进 `BASE_RULES`（从基准取规则与忽略表），`:181` 注释说明 gitleaks 自读；`scripts/ci/targeted-remote.test.mjs:303`、`:353`、`:378` 断言忽略表取基准。挪走等于清空指纹表。映射表 `keep-gitleaksignore` 行（`config/whimwren-rename-map.json:70-78`）。

**谁在读**（实查命令与结果）：
```
git grep -l -F "gitleaksignore" -- .github scripts config apps tests kernel
```
命中 **8 个文件**：`.github/workflows/gitleaks.yml`（:99 注释）、`scripts/ci/push-preflight.mjs`（:163 规则文件清单，:181）、`scripts/ci/targeted-remote.test.mjs`（:303、:353、:378、:394、:557）、`scripts/ci/clued-workflow-profile-codec.test.mjs`、`scripts/ci/test_validate_runner_budget_policy.py`、`config/whimwren-brand.json`、`config/whimwren-rename-map.json`、`scripts/ci/clued-gated-proof-profiles.json`。其中真正把它当规则/忽略表读的是 `.github/workflows/gitleaks.yml` 与 `scripts/ci/push-preflight.mjs`，其余是词表/映射表登记或把路径当普通字符串清单。

**以后什么条件下可以处理**：**永久保留**。gitleaks 只认仓库根的这个文件名；除非以后换扫描器或 gitleaks 支持别的路径，且历史指纹另有去处。

---

## 4. `artifacts/clued-two-level-snapshots/**`

**为什么不挪不改**：记忆发布的现行指针（`artifacts/clued-two-level-snapshots/current.json` 在仓库里）。`memory-publication-gate.yml:7` 把它列进 `pull_request_target` 触发路径；`scripts/memory.py:170`、`:201` 把 `artifacts/clued-two-level-snapshots/current.json` 写进 `sources_read`；`scripts/verify-memory-publication.mjs` 与 `scripts/sync-memory.py` 也引用它。映射表 `keep-artifacts` 行里明确写了这一个子树挪不动（`config/whimwren-rename-map.json:20-28`）。

**谁在读**（实查命令与结果）：
```
git grep -l -F "clued-two-level-snapshots" -- .github scripts config apps tests kernel protocol
```
命中 **16 个文件**。前几个：
- `.github/workflows/memory-publication-gate.yml`（:7 触发路径）
- `scripts/memory.py`（:170、:201 `sources_read`）
- `scripts/verify-memory-publication.mjs` 与 `scripts/verify-memory-publication.test.mjs`
- `scripts/sync-memory.py`
- `tests/test_p1_align_and_verify.py`、`tests/test_p2_verification_context.py`、`tests/test_p3_isolated_mirror.py`、`tests/test_p6_release.py`、`tests/test_v16_root_cutover.py`
- 其余为 `apps/clued-cloud/package.json`、`apps/clued-cloud/README.md`、`apps/clued-cloud/tests/{m2-persistent-store,p5-real-postgres}.test.mjs`、`scripts/ci/clued-control-workflow-sources.json`、`config/whimwren-rename-map.json`。

**以后什么条件下可以处理**：**永久保留**。它是记忆发布现行指针，跟 `memory/**`、`memory-publication-gate.yml` 绑在一起；其余 `artifacts/**` 归 B8-A1 归档，这一个子树不挪。

---

## 5. `development/projections/multitrack/**`

**为什么不挪不改**：多轨治理投影，有现行 CI 在读。`.github/workflows/multitrack-governance-projection.yml:6-9` 把 `development/contracts/multitrack/**`、`development/projections/multitrack/**` 和校验脚本列进触发路径，`:40`、`:61` 跑校验；`scripts/governance/validate_multitrack_projection.py:11-13` 硬编码读 `development/projections/multitrack/CurrentGovernanceInventory.projection.json`（以及 `.md`、`development/contracts/multitrack/RepositoryProjection.contract.json`）。映射表 `keep-derived-evidence` 行写明 `development/projections/multitrack` 有 CI 在读、挪不动（`config/whimwren-rename-map.json:80-90`）。

**谁在读**（实查命令与结果）：
```
git grep -l -F "multitrack" -- .github scripts config apps tests kernel
```
命中 **11 个文件**。前几个：
- `.github/workflows/multitrack-governance-projection.yml`（:6-9、:40、:61）
- `scripts/governance/validate_multitrack_projection.py`（:11-13、:103）
- `scripts/ci/validate_runner_budget_policy.py`（:274 workflow 登记）
- `scripts/ci/clued-control-workflow-source.mjs`、`scripts/ci/clued-control-workflow-sources.json`（钉住的工作流原文）
- `.github/actions/ci-temporary-storage/coverage.json`、`scripts/ci/fixtures/workflow-profiles-69e30b6/workflow-tree.txt`
- 其余为 `config/clued-handover-external-acceptance.json`、`config/whimwren-rename-map.json`、`scripts/runner/README.md`、`tests/fixtures/compute-panel-duplicate-runs.json`。

**以后什么条件下可以处理**：**永久保留**，除非 multitrack 治理投影退役：要同时删 `multitrack-governance-projection.yml`、`validate_multitrack_projection.py` 及 `validate_runner_budget_policy.py:274` 的登记，这是另一项设计，不在 B8。其余 `development/projections/**`（除本子树）按映射表归 B8-A3 归档。

---

## 6. `scripts/ci/clued-*-sources.json` 等 10 个钉住的历史清单（映射表 `keep-ci-pinned-histories` 行）

**是哪 10 个（实查）**：`git ls-files 'scripts/ci/clued-*-sources.json'` 只有 **5 个**：`clued-control-workflow-sources.json`、`clued-non-pr-control-sources.json`、`clued-production-publisher-sources.json`、`clued-publisher-qualification-sources.json`、`clued-standard-runner-actor-sources.json`。设计依据说的“那 10 个”对应映射表 `keep-ci-pinned-histories` 行（`config/whimwren-rename-map.json:340-357`）的 10 个文件，另外 5 个是：`scripts/ci/clued-gated-proof-profiles.json`、`scripts/ci/clued-gated-proof-role-specs.json`、`scripts/ci/clued-merge-reconcile-source.json`、`scripts/ci/clued-handover-external-source-pins.json`、`scripts/ci/clued-reader-budget-cache.test.mjs`。这 10 个都在工作树里（`git ls-files` 逐个实查存在）。

**为什么不挪不改**：里面是钉住的历史工作流原文（`source_yaml` 与旧 blob 的 SHA-256 哈希），字节按原样保留，里面的旧变量名、旧环境名是历史事实；现行门禁按这些哈希逐字核对，改了会对不上。映射表同一行 reason：“钉住的历史工作流原文……B8 归档时一起处理”。

**谁在读**（实查命令与结果，全仓，不限目录）：
```
git grep -l -E "clued-(control-workflow-sources|production-publisher-sources|gated-proof-profiles|gated-proof-role-specs|merge-reconcile-source|handover-external-source-pins|non-pr-control-sources|publisher-qualification-sources|standard-runner-actor-sources)\.json|clued-reader-budget-cache\.test\.mjs"
```
命中 **76 个文件**，其中 3 个是被钉文件自身（`clued-control-workflow-sources.json`、`clued-handover-external-source-pins.json`、`clued-reader-budget-cache.test.mjs`），即 **73 个其他文件**引用它们（设计依据写 55 个，本轮实查 73 个）。前几个现行门禁：
- `scripts/ci/whimwren-control-source-pins.mjs`、`scripts/ci/clued-control-workflow-source.mjs`、`scripts/ci/clued-production-publisher-source.mjs`
- `scripts/ci/clued-gated-proof-runtime.mjs`、`scripts/ci/clued-handover-external-provider.mjs`、`scripts/ci/clued-merge-reconcile-source.mjs`、`scripts/ci/clued-non-pr-control-source.mjs`、`scripts/ci/clued-publisher-qualification-source.mjs`、`scripts/ci/clued-standard-runner-actor-source.mjs`
- `scripts/ci/validate_runner_budget_policy.py`、`scripts/ci/clued-work-admission.mjs`、`scripts/ci/check-pinned-registries.mjs`、`scripts/ci/clued-workflow-profile.mjs`、`scripts/ci/clued-merge-slot-ci.mjs`、`scripts/ci/clued-registry-scan-guard.mjs`
- 其余是测试（`scripts/ci/*.test.mjs`、`apps/clued-cloud/tests/*.test.mjs`、`tests/test_clued_components.py`、`tests/test_reviewed_gitleaks_artifacts.py`）、配置登记（`config/clued-components.json`、`config/clued-handover-external-acceptance.json`、`config/clued-mechanical-files.json`、`config/whimwren-rename-map.json`、`.gitleaks.toml`、`.gitattributes`）、文档/证据（`docs/maintenance/clued-merge-executor.md`、`docs/maintenance/production-publisher-admission.md`、`development/contracts/components/ComponentVersioning.v0.4.md`、两份 evidence 拷贝），以及 `work/actions-hosted-migration/independent-ci-v1/**` 下 11 个引用和 `work/independent-ci-resident-v1/**`、`work/ci-required-tests-v1/DESIGN.md`。

**以后什么条件下可以处理**：**永久保留**。这 10 个是钉住的哈希清单，挪走或改字节会让现行门禁对不上；要删必须先把它读的门禁一起下线或改成新名清单（这是独立设计，不在 B8）。映射表那行写的“B8 归档时一起处理”建议改成“保留行、报 Owner”。

---

## 实查说明与差异（如实记录）

1. 设计依据把第 6 项写作“`scripts/ci/clued-*-sources.json` 那 10 个”；实查 `clued-*-sources.json` 只有 5 个，10 个是映射表 `keep-ci-pinned-histories` 行整行（见第 6 节）。
2. 设计依据写第 6 项 `git grep -l` 命中“55 个现行文件”；本轮同义命令实查命中 **76 行（含 3 个被钉文件自身）＝ 73 个引用文件**（见第 6 节）。
3. 设计依据写 `apps/{clued,whimwren}-cloud/supabase/migrations/**`；本轮工作树只有 `apps/clued-cloud/supabase/migrations/**`，`apps/whimwren-cloud/supabase/migrations` 无文件（`git ls-files` 实查）。
4. 设计依据指向的 `memory-publication-gate.yml:7`（artifacts 触发项）实查在 :7，`memory/**` 在 :6。
5. 本轮只新增本文件，未改其他文件、未提交、未推送。

## 未核实

- 本轮纯文档，未跑任何测试；也没有连接生产库或已装客户端，无法核实“已装客户端按 `memory/` 路径取”这类仓库外事实（那条来自映射表 reason 的记载，见 `config/whimwren-rename-map.json:37`）。
- 第 2 节 `apps/clued-cloud/tests/**` 里引用 `supabase/migrations` 的测试文件数量，本轮未逐个计数（只对现行门禁/脚本那 21 个计数）。
- 各门禁是否在运行期还通过网络/环境读别的位置，本轮未核实。
