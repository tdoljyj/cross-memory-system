// Whimwren 改名 B4（PR-1）：新路径入口。门、place 作业检出 main 跑 scripts/ci 下的脚本；改名 PR 里工作流先指向新路径，
// 所以 main 上先放这个入口，原样把参数、环境和退出码转给 clued-work-admission.mjs。改名 PR 用 git mv 把正文搬到这里后，这个入口就没了。
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const entry = fileURLToPath(new URL('./clued-work-admission.mjs', import.meta.url));
const child = spawnSync(process.execPath, [entry, ...process.argv.slice(2)], { env: process.env, stdio: 'inherit' });
if (child.error) {
  console.error(child.error.message);
  process.exit(1);
}
process.exit(Number.isInteger(child.status) ? child.status : 1);
