# runner-jit：一次性 runner 签发 Worker

一次性 runner 方案的第 1 步（设计：PLAN-cbe653ca-jit-runner §2.1）。节点为某个槽要一份 GitHub JIT 配置，Worker 核对身份后签发；runner 跑完一个作业即注销。Worker 不连数据库，槽表在构建时从 `../self-hosted/node-profiles.json` 嵌入。

## 端点

- `POST /v1/runner/jit`：签发。请求体：

  ```json
  {"contract":"whimwren.ci-runner-jit/1","slot":"company-linux-01","identity_fingerprint":"<sha256>",
   "identity_public_jwk":{"kty":"EC","crv":"P-256","x":"…","y":"…"},"issued_at":"<ISO 时间>","signature":"<base64url>"}
  ```

  签名契约与节点续期相同：指纹是 JWK `{kty,crv,x,y}` 规范 JSON 的 sha256；签名是 ECDSA P-256/SHA-256 的 64 字节原始签名（base64url），签的是去掉 `signature` 后请求体的规范 JSON；`issued_at` 与 Worker 时钟相差不超过 300 秒。与续期实现的一致性由 `worker.test.mjs` 用 `apps/whimwren-cloud/worker/ci-connection-renew.contract.json` 的向量核对。

  判定一次做全，所有不符一起报在 `codes` 里：
  - 400 `INPUT_INVALID`：请求体格式不对。
  - 404 `SLOT_UNKNOWN` / `SLOT_DISABLED`：槽不在表里，或 `jit_enabled` 为 false。
  - 403 `IDENTITY_MISMATCH` / `SIGNATURE_INVALID` / `TIME_INVALID`：指纹不是该槽主机登记的，签名不过，或时间超出窗口。
  - 409 `RUNNER_ONLINE`：GitHub 上该槽已有在线注册，包括 `<slot>-j<秒>` 和同名常驻注册。
  - 502 `GITHUB_UNAVAILABLE`、503 `NOT_CONFIGURED`。

  通过后：先删该槽离线的 `<slot>-j…` 残余，再调 `generate-jitconfig`。name 是 `<slot>-j<Unix 秒>`，runner_group_id 是 1，labels 和 work_folder 取自槽表，请求里多带的字段一概不用。返回 201 `{encoded_jit_config, runner_id}`。签发后尽力删除 `runner_jit.retired_names` 中的离线注册，删失败不影响签发。常驻注册从不自动删，回滚仍可用。
- `GET /v1/runner/fleet`：返回 `{runners:[{name,status,busy,ephemeral}]}`，使用只读令牌。

## 槽表（`node-profiles.json`）

- 每个未退役 runner 是一个槽，`runner.jit_enabled` 是开关（目前只有 `whimwren-ci-company-linux-01` 为 true，其余槽为 false；该槽用探针 profile `linux-docker-wsl2-probe-v1`）。
- labels = `required_custom_labels` 去掉 OS 标签，加上 `capabilities`、`site-<site>`、`route_label`。
- 指纹钉在主机上：`hosts[].identity_fingerprint`。company-primary 已登记指纹（`3e991d…c64b`），home-primary 仍为空，所以目前只有 company-primary 主机的槽能签发。
- `runner_jit.retired_names`：签发后顺带清理的旧注册名。
- `auto_update_after_registration` 为 false。

改槽表须重新部署，因为表是构建时嵌入的。

## 部署

`wrangler deploy --config scripts/ci/runner-jit/wrangler.jsonc`，在 apps/whimwren-cloud 下用其 wrangler 运行。要在发布工作流中自动部署（只在 `scripts/ci/runner-jit/**` 或 `node-profiles.json` 变动时跑；environment 为 `whimwren-ci-jit`，缺 secret 时跳过；也可手动 dispatch），还需要改 runner 预算策略的钉值和覆盖表，见 cbe653ca 第 1 步报告。

## Owner 动手清单

由 `bootstrap.mjs` 自动完成，Owner 只在引导页点三下、粘贴一次（框架修订 36）：

```
node scripts/ci/runner-jit/bootstrap.mjs
```

1. Cloudflare：在预填好的创建令牌页点 Continue、Create Token，把令牌粘贴进 Windows 原生输入框（令牌值只在创建页显示一次；凭据只走原生界面）。
2. GitHub：在本机引导页自动提交的 manifest 页点 Create GitHub App（权限恰为 Administration 读写，无 webhook）。
3. GitHub：点 Install，只选本仓库。

其余全由脚本做：读账户 ID、写环境 `whimwren-ci-jit` 的 secret `WHIMWREN_CI_JIT_CLOUDFLARE_TOKEN` 与 var `WHIMWREN_CI_JIT_CLOUDFLARE_ACCOUNT_ID`、`gh workflow run` 首次部署（`first_deploy=true`）并轮询到成功、先探测 Cloudflare Worker secrets 接口可写、再用回调 code 换出 App id 与私钥并立即写 Worker secret `GITHUB_APP_ID`、`GITHUB_APP_PRIVATE_KEY`、读 workers 子域名得签发地址、冒烟、输出签发地址。私钥只在进程内存，不打印、不落盘、不进命令行参数；令牌除内存外只以一份 Windows DPAPI 密文（状态目录里的 `token.enc`，绑当前用户）留存，供失败后续跑免二次粘贴，全流程成功即删除。

App 名带随机后缀（`whimwren-ci-runner-jit-<8 位十六进制>`）并记进状态，避开上一次失败留下的同名孤儿 App；状态里已有 `appId`/`appSlug` 时续跑直接复用，不再新建。写 Worker secret 用指数退避（1/2/4/8/16/32 秒，累计约一分钟），manifest 换 App 对 5xx 与网络错误重试；这两处都失败时直接报错退出，不需要任何人去 GitHub 上删东西——没写成私钥的孤儿 App 没有安装、也没有私钥持有者，留着无害。

每步幂等：状态文件（默认 `%LOCALAPPDATA%\whimwren-ci-jit-bootstrap\state.json`）只记哪步已完成与非机密标识，同目录下的 `token.enc` 是令牌的 DPAPI 密文（全流程成功后删除），失败后重跑同一条命令，从失败那步续跑，令牌不必再粘贴一次。

部署工作流 `whimwren-ci-runner-jit-deploy.yml` 另有 `workflow_dispatch` 入口，且部署后冒烟：对 Worker POST 空体，期望 400 `INPUT_INVALID`，回 503 `NOT_CONFIGURED` 则作业失败（只有首次部署，即 Worker 还没拿到 App secret 时，允许 503）。

## 待定

- PLAN 第 4 问：`generate-jitconfig` 是否会自动加上 self-hosted、OS、架构标签？第一次真实签发后读 `/v1/runner/fleet` 即可确定。
