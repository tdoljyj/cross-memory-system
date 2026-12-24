#!/usr/bin/env node
// Whimwren 改名过渡桥（B4 CI 改名 PR-A）：工作流从 base 或默认分支检出后按新名调用本文件，
// 在 scripts/ci 改名 PR 合入前，本文件原样转给同目录的旧名实现（参数、环境、标准输入输出、退出码都不变）。
// 改名 PR 用改名后的真实实现覆盖本文件，并删除旧名文件。
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
const target=fileURLToPath(new URL('./'+'clued'+'-handover-native-entry.mjs',import.meta.url));
const run=spawnSync(process.execPath,[target,...process.argv.slice(2)],{stdio:'inherit'});
if(run.error)throw run.error;
process.exit(run.status??1);
