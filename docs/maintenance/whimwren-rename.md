# Whimwren 改名：词表、映射表和覆盖检查

Task `489152fa-de97-4510-9ebc-6bfad707bbc1`。Owner Decision `a6a57f9e@4` 把 Clued、BeamingFace、KooYomi 的当前品牌和稳定标识改为 Whimwren（显示名 `Whimwren`，标识和域名用小写 `whimwren`，域名 `whimwren.com`，见 `3671583f`）；`1b1843f3`（D1）内部名全改，不设保留清单；`4f7a345e`（D2）不留兼容期，新路跑通即删旧入口；D3–D7 按规划建议定（Task 的 `owner_decisions_d3_d7`）。12-15 Owner 又定两条：`d1d1f9cf` 节点和 GitHub App 名也改，排在 B7（取代 D6“先不改”）；`c95ead5e` 不能出现之前的名字，内容被校验值钉死的历史文件不改字节，B8 挪进 `archive/` 并加说明，挪不动的几类（已应用迁移、`memory/`、记忆发布指针、`.gitleaksignore`、multitrack 投影）已报 Owner。仓库名 `cross-memory-system` 不改，历史、已归档文件和旧决定原文不改。

改名分八批（B1–B8，规划在 Task 489152fa 里）。这一页说的是 B1 的三样东西，后面每一批都靠它们判断该改什么、改完没有。

## 三样东西

- `config/whimwren-brand.json`：词表。新名字的三种写法、旧名字的匹配式、大小写换法、第三方名称（GitHub、Cloudflare、Google、Supabase、Codex、Claude 等，改名不许碰）、不可改的路径（已发布证据、历史记忆、历史文档、旧引擎、已应用迁移、gitleaks 指纹、派生索引和合同证据）。
- `config/whimwren-rename-map.json`：映射表。仓库里每一处旧名（文件内容和文件路径都算）按行的顺序找第一条命中的行。`keep` 行保留原样并写明原因；`rename` 行写明哪一批改（`batch`）、切换方式（`switch`：可改 / 不可改 / 需重装 / 需 Owner / 需单独发布）、能不能不断开切换（`cutover`）。
- `scripts/whimwren-rename-coverage.mjs`：覆盖检查，它的测试 `scripts/whimwren-rename-coverage.test.mjs` 在每个 PR 的 clued-cloud 套件里跑。

这两份 JSON 不在合并准入的保护路径里：`config/merge-admission-policy.json` 被一份退役快照钉住字节，不能为它们改动。改它们的 PR 照常走独立审核。

## 检查什么

1. 每一处旧名都有对应的行；漏一处就失败。仓库里新加的文件或目录带旧名，要在映射表里加一行（保留，或写明哪一批改）。
2. 标了 `done` 的行一处都不许命中：一批改完就把它的行标 `done`，旧名不许回来。新名已上、旧名按计划并存到 B8 删旧入口的行标 `coexisting`，不算回归。
3. 不可改的路径只能被 `keep` 行命中。这一条只看旧名，不比字节：已应用迁移的字节由迁移校验（migration-verify、production-schema）把守。
4. 改名不许改到第三方名称。
5. 每行字段写全、取值合法。

## 常用命令

```
node scripts/whimwren-rename-coverage.mjs --summary      # 每批、每行各有多少处
node scripts/whimwren-rename-coverage.mjs --pins         # 要改的文件里，当前字节被别的文件按 SHA-256 钉住的
node scripts/whimwren-rename-coverage.mjs --collisions   # 不同旧名会变成同一个新名的
```

`--pins` 列出的文件，改之前要先确认钉住它的那份清单是否仍被强制；`config/clued-components.json` 和 `scripts/ci/source-closure.json` 是会重新生成的登记表，不算。`--collisions` 列出的撞名（例如 `clued-connect` 和 `kooyumi-connect` 都会变成 `whimwren-connect`）要在对应那一批定下合并还是另起名字。

## 每批做完以后

把这一批的行标 `done`（旧名还要并存的标 `coexisting`），跑覆盖检查，确认那些行一处都不命中。文档里引用别的标识（路径、工具名、变量名）的地方归在 `b8-doc-identifiers`：等所指的东西在各自那一批改名后，再统一改文档。
