// 探针：9fa79920 上车门分份早红端到端验证，验完关 PR，不合入。
// 一启动就失败：第一行直接 throw，不 import 任何模块。
throw new Error('boarding-probe-9fa79920: 探针故意启动即失败');
