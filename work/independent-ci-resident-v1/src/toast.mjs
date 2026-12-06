// The Windows toast argv. Moved out of pr-status.mjs in PR-A (task 53326f79, plan S8 癸′-2 2.1): the PR page reporter is gone with
// the old road, but the notifier (notifier-main.mjs) still shows what the companion queued, so the one fixed script stays.
import { check } from './canonical.mjs';
import { powershellArgv } from './powershell-argv.mjs';

// The Windows toast: a fixed PowerShell script, the texts passed as Base64 (no quoting of the texts at all).
export function toastArgv(powershellExe, title, body) {
  check(typeof powershellExe === 'string' && /^[A-Z]:\\/.test(powershellExe), 'TOAST_POWERSHELL_INVALID');
  const b64 = s => Buffer.from(String(s).slice(0, 400), 'utf8').toString('base64');
  const script = "$ErrorActionPreference='Stop';"
    + `$t=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64(title)}'));`
    + `$b=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64(body)}'));`
    + '[void][Windows.UI.Notifications.ToastNotificationManager,Windows.UI.Notifications,ContentType=WindowsRuntime];'
    + '[void][Windows.Data.Xml.Dom.XmlDocument,Windows.Data.Xml.Dom.XmlDocument,ContentType=WindowsRuntime];'
    + '$x=New-Object Windows.Data.Xml.Dom.XmlDocument;'
    + "$x.LoadXml('<toast><visual><binding template=\"ToastGeneric\"><text>'+[Security.SecurityElement]::Escape($t)+'</text><text>'+[Security.SecurityElement]::Escape($b)+'</text></binding></visual></toast>');"
    + "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe').Show([Windows.UI.Notifications.ToastNotification]::new($x))";
  return powershellArgv(powershellExe, '-WindowStyle', 'Hidden', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64'));
}
