#!/usr/bin/env node
// Whimwren 改名 B4（第三轮）：旧路径转发。本文件已改名 scripts/ci/whimwren-fleet-accept.mjs。
// work/independent-ci-resident-v1 的发布工具（publish.mjs、fleet-plan.mjs 和它们的测试）还按旧名导入或运行它，
// 所以这里原样转出新文件的全部导出，直接运行时跑新文件的 main。那边改读新名后删掉本文件。
export * from './whimwren-fleet-accept.mjs';
import { main } from './whimwren-fleet-accept.mjs';

if (import.meta.main) {
  main().then((code) => process.exit(code), (error) => {
    console.error(error);
    process.exit(1);
  });
}
