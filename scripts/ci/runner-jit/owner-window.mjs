// 给 Owner 弹可见 Windows PowerShell 5.1 窗口的统一启动函数。
// 起因：Claude 桌面端是 pwsh 7，子进程继承了它的 PSModulePath 等变量，5.1 找不到 Microsoft.PowerShell.Security，
// Get-Credential 弹不出来。做法：子进程环境洗干净（PSModulePath 重设为 User 级加 Machine 级），
// 弹窗前用同一份环境做一次无界面自检，不过就不弹、抛带码的错误。
import { spawnSync } from 'node:child_process';

const PS = 'powershell.exe';
const PWSH7_VARS = /^(PSExecutionPolicyPreference|POWERSHELL_.*|PSModuleAnalysisCachePath|PSModulePath)$/i;
const PROBE_SCRIPT = "$m=[Environment]::GetEnvironmentVariable('PSModulePath','Machine');$u=[Environment]::GetEnvironmentVariable('PSModulePath','User');" +
  "[Console]::Out.Write((@($u,$m) | Where-Object { $_ }) -join ';')";
const CHECK_SCRIPT = 'Import-Module Microsoft.PowerShell.Security -ErrorAction Stop; Get-Command Get-Credential -ErrorAction Stop | Out-Null';

function ownerWindowError(code, message) {
  const error = new Error(`${code}：${message}`);
  error.code = code;
  return error;
}
const brief = (r) => String(r.stderr ?? '').trim().slice(0, 200);

// 返回洗净的环境副本；不改传入的环境。取 PSModulePath 的 Machine/User 值用隐藏探测，作用域查询不受继承环境影响。
export function cleanPowerShellEnv(spawnFn = spawnSync, baseEnv = process.env) {
  const probe = spawnFn(PS, ['-NoProfile', '-NonInteractive', '-Command', PROBE_SCRIPT], { encoding: 'utf8', windowsHide: true });
  const modulePath = String(probe.stdout ?? '').trim();
  if (probe.status !== 0 || !modulePath) {
    throw ownerWindowError('OWNER_WINDOW_ENV_PROBE_FAILED', `读不到系统级 PSModulePath（退出码 ${probe.status ?? '未知'}，${brief(probe)}）`);
  }
  const env = {};
  for (const [key, value] of Object.entries(baseEnv)) if (!PWSH7_VARS.test(key)) env[key] = value;
  env.PSModulePath = modulePath;
  return env;
}

// 弹窗前同环境无界面自检：过不了就不弹。
export function selfCheckPowerShell(env, spawnFn = spawnSync) {
  const r = spawnFn(PS, ['-NoProfile', '-NonInteractive', '-Command', CHECK_SCRIPT], { encoding: 'utf8', windowsHide: true, env });
  if (r.status !== 0) {
    throw ownerWindowError('OWNER_WINDOW_SELFCHECK_FAILED', `Windows PowerShell 在洗净的环境里也加载不了 Get-Credential（退出码 ${r.status ?? '未知'}，${brief(r)}）：不弹窗`);
  }
}

// 弹可见窗口（不带 -NonInteractive：Get-Credential 要弹原生窗口）。
export function spawnOwnerWindow(script, { spawnFn = spawnSync, baseEnv = process.env } = {}) {
  const env = cleanPowerShellEnv(spawnFn, baseEnv);
  selfCheckPowerShell(env, spawnFn);
  return spawnFn(PS, ['-NoProfile', '-Command', script], { encoding: 'utf8', windowsHide: false, env });
}

// 隐藏窗口的 PowerShell（DPAPI 加解密）：同样用洗净的环境。
export function spawnHiddenPowerShell(args, input, { spawnFn = spawnSync, baseEnv = process.env } = {}) {
  const env = cleanPowerShellEnv(spawnFn, baseEnv);
  return spawnFn(PS, args, { input, encoding: 'utf8', windowsHide: true, env });
}
