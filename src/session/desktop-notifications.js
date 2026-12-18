// Send once from the process that owns the task, independent of browser tabs.
import path from 'node:path';
import { createHash } from 'node:crypto';
import { BASIC_SETTINGS, CONFIG_DIR, INSTALL_DIR } from '../config.js';
import { readJson } from '../utils/jsonfile.js';
import { execFile } from '../utils/proc.js';

// Read only the user's preference at completion time, including for already open sessions.
export function desktopEnabled() {
  const value = readJson(path.join(CONFIG_DIR, 'settings.json'))?.desktopNotifications;
  return (value ?? BASIC_SETTINGS.desktopNotifications.default) === 'on';
}

const titles = { completed: '任务已完成', attention: '任务待确认', failed: '任务出错', test: '桌面通知测试' };

// Register only Sev's identity in the current user's profile. Never change the
// OS notification policy. All text is passed as data, not interpolated into code.
const windowsToast = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$app = '7bit.Sev'
$key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Software\Classes\AppUserModelId\7bit.Sev')
try {
  if ($key.GetValue('DisplayName') -ne 'Sev') { $key.SetValue('DisplayName','Sev') }
  if ($key.GetValue('IconUri') -ne $env:SEV_TOAST_ICON) { $key.SetValue('IconUri',$env:SEV_TOAST_ICON) }
} finally { $key.Dispose() }
[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType=WindowsRuntime] | Out-Null
[Windows.UI.Notifications.ToastNotification, Windows.UI.Notifications, ContentType=WindowsRuntime] | Out-Null
[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType=WindowsRuntime] | Out-Null
$notifier = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($app)
# Some Windows PowerShell projections return null for this enum before the first toast.
$setting = $notifier.Setting
if ($null -ne $setting -and [int]$setting -ne 0) { Write-Output 'disabled'; exit 2 }
$xml = New-Object Windows.Data.Xml.Dom.XmlDocument
$xml.LoadXml('<toast><visual><binding template="ToastGeneric"><text/><text/></binding></visual></toast>')
$text = $xml.GetElementsByTagName('text')
[void]$text.Item(0).AppendChild($xml.CreateTextNode($env:SEV_TOAST_TITLE))
[void]$text.Item(1).AppendChild($xml.CreateTextNode($env:SEV_TOAST_BODY))
if ($env:SEV_TOAST_LINK) {
  $xml.DocumentElement.SetAttribute('activationType','protocol')
  $xml.DocumentElement.SetAttribute('launch',$env:SEV_TOAST_LINK)
}
$toast = [Windows.UI.Notifications.ToastNotification]::new($xml)
$toast.Tag = $env:SEV_TOAST_TAG
$toast.Group = 'tasks'
$notifier.Show($toast)
`;

function consoleLink(event) {
  if (!event.hosted || !/^[\w-]+$/.test(event.dir) || !/^[\w-]+$/.test(event.sessionId)) return '';
  const port = readJson(path.join(CONFIG_DIR, 'web.json'))?.port;
  // No login token or other credential in the notification or in browser history.
  return Number.isInteger(port) && port > 0 && port <= 65535
    ? `http://127.0.0.1:${port}/#/session/${event.dir}/${event.sessionId}` : '';
}

export async function sendDesktopNotification(event, { platform = process.platform, execute = execFile } = {}) {
  if (!Object.hasOwn(titles, event.status)) throw new Error('无效的通知类型');
  const title = `Sev · ${titles[event.status]}`;
  const body = event.status === 'test' ? '这是一条来自 Sev 的系统桌面通知。' : String(event.project || 'Sev').replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 100);
  const opts = { windowsHide: true, cwd: INSTALL_DIR, timeout: 10000, maxBuffer: 64 * 1024 };
  let command, args;
  if (platform === 'win32') {
    command = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(windowsToast, 'utf16le').toString('base64')];
    opts.env = { ...process.env, SEV_TOAST_TITLE: title, SEV_TOAST_BODY: body,
      SEV_TOAST_ICON: path.join(INSTALL_DIR, 'src', 'web', 'sev-192.png'), SEV_TOAST_LINK: consoleLink(event),
      SEV_TOAST_TAG: createHash('sha256').update(event.id).digest('hex').slice(0, 16) };
  } else if (platform === 'darwin') {
    command = '/usr/bin/osascript';
    args = ['-e', 'on run argv', '-e', 'display notification (item 2 of argv) with title (item 1 of argv)', '-e', 'end run', title, body];
  } else if (platform === 'linux') {
    command = '/usr/bin/notify-send';
    args = ['--app-name=Sev', '--icon=' + path.join(INSTALL_DIR, 'src', 'web', 'sev-192.png'), '--', title,
      body.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')];
  } else throw new Error('此系统不支持桌面通知');
  await new Promise((resolve, reject) => {
    execute(command, args, opts, (err, stdout) => {
      if (!err) return resolve();
      if (String(stdout).trim() === 'disabled') return reject(new Error('Windows 已禁用 Sev 通知，请在「设置 → 系统 → 通知」中开启。'));
      reject(new Error(`系统通知发送失败（${err.code || 'unknown'}），请检查桌面环境和通知权限。`));
    });
  });
}
