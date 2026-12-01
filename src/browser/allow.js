// Clicking Allow in the browser's "Allow remote debugging?" dialog, so that the agent reaches the user's browser
// also when nobody is at the computer (the user's wish, 2026-12-01). A browser whose remote debugging was turned on
// in its settings asks for every new connection and remembers nothing (Chromium closed the request for an "always
// allow" as not planned); the broker keeps its connection while the browser runs, so this is needed after the
// browser restarted.
//
// Only the broker uses it, only while a connection of its own waits for the answer, and only in the windows of the
// browser process listening on that port: the dialog of another program connecting at another time is left to the
// user, since clicking every such dialog would hand the user's logged-in browser to any program on the computer.
// What is clicked: a dialog widget named exactly as the dialog is in Chrome and Edge (Chinese or English), and in it
// the button named Allow (the others are "Turn off in settings" and "Cancel"). Pages are not looked into: a page
// cannot make such a widget. Windows only (UI Automation through Windows PowerShell, about a second to start);
// elsewhere, or in another language, the user clicks as before.

import { spawn } from '../utils/proc.js';

export const autoAllowSupported = process.platform === 'win32';

// The dialog's title, and the button: Chrome zh-CN, Edge zh-CN, English (both). Measured 2026-12-01 with UI
// Automation on Chrome 157 (zh-CN); Edge's from its zh-CN.pak and a UI Automation run (auto-allow-remote-debugging,
// Edge 155). The dialog is a Chrome_WidgetWin_1 pane under the window's BrowserRootView (level 2); a few levels
// are searched, Document (the page) never.
const SCRIPT = (port, seconds) => `
$ErrorActionPreference = 'SilentlyContinue'
$ProgressPreference = 'SilentlyContinue'
$port = ${port}
$pids = @(netstat -ano -p TCP | ForEach-Object { $t = -split $_; if ($t.Count -ge 5 -and $t[1] -match (':' + $port + '$')) { [int]$t[4] } } | Select-Object -Unique)
if (-not $pids.Count) { 'no-browser'; exit 2 }
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
$A = [System.Windows.Automation.AutomationElement]
$S = [System.Windows.Automation.TreeScope]
$CT = [System.Windows.Automation.ControlType]
$walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
$titles = '^(要允许远程调试吗[？?]|是否允许远程调试[？?]|Allow remote debugging\\?)$'
$byPid = @($pids | ForEach-Object { New-Object System.Windows.Automation.PropertyCondition($A::ProcessIdProperty, $_) })
$procCond = if ($byPid.Count -eq 1) { $byPid[0] } else { New-Object System.Windows.Automation.OrCondition(@($byPid)) }
$names = @('允许', 'Allow') | ForEach-Object { New-Object System.Windows.Automation.PropertyCondition($A::NameProperty, $_) }
$btnCond = New-Object System.Windows.Automation.AndCondition((New-Object System.Windows.Automation.PropertyCondition($A::ControlTypeProperty, $CT::Button)), (New-Object System.Windows.Automation.OrCondition(@($names))))
function Find-Dialog($el, $d) {
  $c = $walker.GetFirstChild($el)
  while ($c) {
    $cur = $c.Current
    if ($cur.ClassName -eq 'Chrome_WidgetWin_1' -and $cur.Name -match $titles) { return $c }
    if ($d -lt 3 -and $cur.ControlType -ne $CT::Document) { $r = Find-Dialog $c ($d + 1); if ($r) { return $r } }
    $c = $walker.GetNextSibling($c)
  }
  return $null
}
$end = (Get-Date).AddSeconds(${seconds})
while ((Get-Date) -lt $end) {
  foreach ($w in $A::RootElement.FindAll($S::Children, $procCond)) {
    $dlg = if ($w.Current.Name -match $titles) { $w } else { Find-Dialog $w 0 }
    if (-not $dlg) { continue }
    $b = $dlg.FindFirst($S::Descendants, $btnCond)
    if ($b) { $b.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke(); 'clicked'; exit 0 }
  }
  Start-Sleep -Milliseconds 250
}
'none'; exit 1
`;

// Watches for the dialog of the connection to `url` (a ws:// address on this computer) for up to `ms`, and clicks
// Allow once. {done: a promise of 'clicked' | 'none' | 'no-browser' | 'failed', stop()}.
export function autoAllow(url, ms) {
  let port;
  try { port = Number(new URL(url).port); } catch { /* not an address */ }
  if (!autoAllowSupported || !port) return { done: Promise.resolve('none'), stop() {} };
  let child;
  try {
    child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(SCRIPT(port, Math.ceil(ms / 1000)), 'utf16le').toString('base64')], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  } catch { return { done: Promise.resolve('failed'), stop() {} }; }
  let out = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (d) => { out += d; });
  const done = new Promise((resolve) => {
    child.on('error', () => resolve('failed'));
    child.on('close', () => resolve(/clicked|none|no-browser/.exec(out)?.[0] || 'failed'));
  });
  return { done, stop: () => { if (child.exitCode === null) { try { child.kill(); } catch { /* gone */ } } } };
}
