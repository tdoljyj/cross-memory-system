# runner-jit：一次性 runner 签发 Worker

一次性 runner 方案的第 1 步（设计：PLAN-cbe653ca-jit-runner §2.1）。节点为某个槽要一份 GitHub JIT 配置，Worker 核对身份后签发；runner 跑完一个作业即注销。Worker 不连数据库，槽表在构建时从 `../self-hosted/node-profiles.json` 嵌入。

## 端点

- `POST /v1/runner/jit`：签发。请求体：

  ```json
  {"contract":"clued.ci-runner-jit/1","slot":"company-linux-01","identity_fingerprint":"<sha256>",
   "identity_public_jwk":{"kty":"EC","crv":"P-256","x":"…","y":"…"},"issued_at":"<ISO 时间>","signature":"<base64url>"}
  ```

  签名契约与节点续期相同：指纹是 JWK `{kty,crv,x,y}` 规范 JSON 的 sha256；签名是 ECDSA P-256/SHA-256 的 64 字节原始签名（base64url），签的是去掉 `signature` 后请求体的规范 JSON；`issued_at` 与 Worker 时钟相差不超过 300 秒。与续期实现的一致性由 `worker.test.mjs` 用 `apps/clued-cloud/worker/ci-connection-renew.contract.json` 的向量核对。

  判定一次做全，所有不符一起报在 `codes` 里：
  - 400 `INPUT_INVALID`：请求体格式不对。
  - 404 `SLOT_UNKNOWN` / `SLOT_DISABLED`：槽不在表里，或 `jit_enabled` 为 false。
  - 403 `IDENTITY_MISMATCH` / `SIGNATURE_INVALID` / `TIME_INVALID`：指纹不是该槽主机登记的，签名不过，或时间超出窗口。
  - 409 `RUNNER_ONLINE`：GitHub 上该槽已有在线注册，包括 `<slot>-j<秒>` 和同名常驻注册。
  - 502 `GITHUB_UNAVAILABLE`、503 `NOT_CONFIGURED`。

  通过后：先删该槽离线的 `<slot>-j…` 残余，再调 `generate-jitconfig`。name 是 `<slot>-j<Unix 秒>`，runner_group_id 是 1，labels 和 work_folder 取自槽表，请求里多带的字段一概不用。返回 201 `{encoded_jit_config, runner_id}`。签发后尽力删除 `runner_jit.retired_names` 中的离线注册，删失败不影响签发。常驻注册从不自动删，回滚仍可用。
- `GET /v1/runner/fleet`：返回 `{runners:[{name,status,busy,ephemeral}]}`，使用只读令牌。

## 槽表（`node-profiles.json`）

- 每个未退役 runner 是一个槽，`runner.jit_enabled` 是开关（目前全部为 false）。
- labels = `required_custom_labels` 去掉 OS 标签，加上 `capabilities`、`site-<site>`、`route_label`。
- 指纹钉在主机上：`hosts[].identity_fingerprint`。仓库里没有节点公钥记录，目前为空，所以没有槽能签发。
- `runner_jit.retired_names`：签发后顺带清理的旧注册名。
- `auto_update_after_registration` 为 false。

改槽表须重新部署，因为表是构建时嵌入的。

## 部署

`wrangler deploy --config scripts/ci/runner-jit/wrangler.jsonc`，在 apps/clued-cloud 下用其 wrangler 运行。要在发布工作流中自动部署（只在 `scripts/ci/runner-jit/**` 或 `node-profiles.json` 变动时跑；environment 为 `clued-ci-jit`，缺 secret 时跳过），还需要改 runner 预算策略的钉值和覆盖表，见 cbe653ca 第 1 步报告。

## Owner 动手清单

1. 建 GitHub App，只给本仓库 Administration 读写权限，并装到仓库上。这一步要账号所有者亲自批。
2. 在 Cloudflare 上为该 Worker 设置 secret `GITHUB_APP_ID` 和 `GITHUB_APP_PRIVATE_KEY`（PKCS#1 PEM）。凭据只经原生界面填写。
3. 在 GitHub environment `clued-ci-jit` 中设置 secret `CLUED_CI_JIT_CLOUDFLARE_TOKEN`（只能部署这个 Worker），并按需设置 var `CLUED_CI_JIT_CLOUDFLARE_ACCOUNT_ID`。

## 待定

- PLAN 第 4 问：`generate-jitconfig` 是否会自动加上 self-hosted、OS、架构标签？第一次真实签发后读 `/v1/runner/fleet` 即可确定。
