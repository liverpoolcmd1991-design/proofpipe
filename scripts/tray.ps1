# ProofPipe Windows Taskbar Tray (WinForms NotifyIcon fallback with background Runspace polling).
# Primary Windows launcher (ProofPipe.vbs) compiles scripts/tray.cs when csc.exe is available,
# and falls back to this script otherwise or when invoked directly.
param(
  [switch]$Open,
  [switch]$Autostart
)

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$ErrorActionPreference = 'Continue'
$Root = Split-Path -Parent $PSScriptRoot
$DaemonJs = Join-Path $PSScriptRoot 'daemon.js'
$IconPng = Join-Path $Root 'extension\icon32.png'
if (-not (Test-Path $IconPng)) { $IconPng = Join-Path $Root 'extension\icon.png' }
$DefaultPort = if ($env:PORT) { [int]$env:PORT } else { 8787 }
$DataDir = if ($env:PP_DATA) { $env:PP_DATA } else { Join-Path $Root 'data' }
$CertPem = Join-Path $DataDir 'cert.pem'
$LockFile = Join-Path $DataDir 'proofpipe.lock'
$LogFile = Join-Path $DataDir 'proofpipe.log'

# DPI awareness + SetForegroundWindow + DestroyIcon for crisp rendering and reliable menu dismissal
try {
  Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class ProofPipeWin32 {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll", SetLastError = true)] public static extern bool DestroyIcon(IntPtr hIcon);
}
"@ -ErrorAction SilentlyContinue
  [void][ProofPipeWin32]::SetProcessDPIAware()
} catch {}

function Resolve-NodeExe {
  if ($env:PP_NODE -and (Test-Path $env:PP_NODE)) { return $env:PP_NODE }
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if ($cmd -and $cmd.Source) { return $cmd.Source }
  foreach ($cand in @(
    (Join-Path $env:ProgramFiles 'nodejs\node.exe'),
    (Join-Path ${env:ProgramFiles(x86)} 'nodejs\node.exe'),
    (Join-Path $env:LOCALAPPDATA 'Programs\node\node.exe')
  )) {
    if ($cand -and (Test-Path $cand)) { return $cand }
  }
  return $null
}

$NodeExe = Resolve-NodeExe

# Single-instance tray mutex: a second launch signals the running tray to open the workbench
$createdNew = $false
$mutex = New-Object System.Threading.Mutex($true, 'Local\ProofPipeWindowsTray', [ref]$createdNew)
$openSignalCreated = $false
$openSignal = New-Object System.Threading.EventWaitHandle($false, [System.Threading.EventResetMode]::AutoReset, 'Local\ProofPipeWindowsTrayOpen', [ref]$openSignalCreated)
if (-not $createdNew) {
  if (-not $Autostart) {
    try { [void]$openSignal.Set() } catch {}
  }
  $openSignal.Dispose()
  $mutex.Dispose()
  exit 0
}

# Shared synchronized state between background worker runspace and WinForms UI thread
$shared = [hashtable]::Synchronized(@{
  Root = $Root
  DaemonJs = $DaemonJs
  DataDir = $DataDir
  CertPem = $CertPem
  LockFile = $LockFile
  DefaultPort = $DefaultPort
  NodeExe = $NodeExe
  Running = $false
  Port = $DefaultPort
  Scheme = if (Test-Path $CertPem) { 'https' } else { 'http' }
  WebUrl = "http://localhost:$DefaultPort"
  PhoneUrl = $null
  PhoneOnline = $false
  Count = 0
  FilesCount = 0
  Autostart = $false
  Busy = $null
  PendingAction = $null
  PendingOpen = $false
  Stopping = $false
  BalloonTitle = $null
  BalloonText = $null
  BalloonIcon = 'None'
})
$wakeEvent = New-Object System.Threading.AutoResetEvent($false)
$actionQueue = [System.Collections.Queue]::Synchronized((New-Object System.Collections.Queue))

# Hidden owner form for SetForegroundWindow so ContextMenuStrip dismisses reliably on click-away
$ownerForm = New-Object System.Windows.Forms.Form
$ownerForm.ShowInTaskbar = $false
$ownerForm.WindowState = [System.Windows.Forms.FormWindowState]::Minimized
$ownerForm.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::None
$ownerForm.Opacity = 0
$null = $ownerForm.Handle

$trayIcon = [System.Drawing.SystemIcons]::Application
$hIcon = [IntPtr]::Zero
$customIcon = $null
if (Test-Path $IconPng) {
  try {
    $sz = [Math]::Max(16, [Math]::Min(64, [System.Windows.Forms.SystemInformation]::SmallIconSize.Width))
    $srcBmp = New-Object System.Drawing.Bitmap($IconPng)
    $dstBmp = New-Object System.Drawing.Bitmap($sz, $sz)
    $g = [System.Drawing.Graphics]::FromImage($dstBmp)
    $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
    $g.DrawImage($srcBmp, 0, 0, $sz, $sz)
    $g.Dispose()
    $srcBmp.Dispose()
    $hIcon = $dstBmp.GetHicon()
    $customIcon = [System.Drawing.Icon]::FromHandle($hIcon)
    $trayIcon = $customIcon
    $dstBmp.Dispose()
  } catch {}
}

$notify = New-Object System.Windows.Forms.NotifyIcon
$notify.Icon = $trayIcon
$notify.Text = 'ProofPipe — starting…'
$notify.Visible = $true

$menu = New-Object System.Windows.Forms.ContextMenuStrip
$menu.Font = New-Object System.Drawing.Font('Segoe UI', 9.5)

$miStatus = New-Object System.Windows.Forms.ToolStripMenuItem('ProofPipe — Checking…')
$miStatus.Enabled = $false

$miOpen = New-Object System.Windows.Forms.ToolStripMenuItem('Open Workbench')
$miOpen.Font = New-Object System.Drawing.Font($miOpen.Font, [System.Drawing.FontStyle]::Bold)
$miCopyPhone = New-Object System.Windows.Forms.ToolStripMenuItem('Copy Phone URL')
$miCopyPhone.Enabled = $false
$miStart = New-Object System.Windows.Forms.ToolStripMenuItem('Start Server')
$miRestart = New-Object System.Windows.Forms.ToolStripMenuItem('Restart Server')
$miStop = New-Object System.Windows.Forms.ToolStripMenuItem('Stop Server')
$miAutostart = New-Object System.Windows.Forms.ToolStripMenuItem('Start on Windows Login')
$miAutostart.CheckOnClick = $false
$miLogs = New-Object System.Windows.Forms.ToolStripMenuItem('Open Log File')
$miHideTray = New-Object System.Windows.Forms.ToolStripMenuItem('Close Tray (Keep Server Running)')
$miExit = New-Object System.Windows.Forms.ToolStripMenuItem('Exit ProofPipe (Stop Server)')

[void]$menu.Items.Add($miStatus)
[void]$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))
[void]$menu.Items.Add($miOpen)
[void]$menu.Items.Add($miCopyPhone)
[void]$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))
[void]$menu.Items.Add($miStart)
[void]$menu.Items.Add($miRestart)
[void]$menu.Items.Add($miStop)
[void]$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))
[void]$menu.Items.Add($miAutostart)
[void]$menu.Items.Add($miLogs)
[void]$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))
[void]$menu.Items.Add($miHideTray)
[void]$menu.Items.Add($miExit)

function Sync-UiFromShared {
  if ($shared.Stopping) { return }
  $busy = $shared.Busy
  $isBusy = -not [string]::IsNullOrEmpty($busy)
  $running = [bool]$shared.Running

  $miStart.Enabled = (-not $isBusy) -and (-not $running)
  $miRestart.Enabled = (-not $isBusy) -and $running
  $miStop.Enabled = (-not $isBusy) -and $running
  $miCopyPhone.Enabled = $running -and (-not [string]::IsNullOrEmpty($shared.PhoneUrl))
  $miAutostart.Checked = [bool]$shared.Autostart

  if ($isBusy) {
    $miStatus.Text = "◐ $busy"
    $tip = "ProofPipe · $busy"
  } elseif ($running) {
    $phoneState = if ($shared.PhoneOnline) { 'Phone connected' } else { 'Ready to pair' }
    $miStatus.Text = "● Live on :$($shared.Port) · $phoneState"
    $tip = "ProofPipe · $phoneState · $($shared.Count) caps"
  } else {
    $miStatus.Text = '○ Server Stopped'
    $tip = 'ProofPipe · Server stopped'
  }
  # NotifyIcon.Text throws if longer than 63 chars on Windows WinForms
  if ($tip.Length -gt 63) { $tip = $tip.Substring(0, 63) }
  $notify.Text = $tip

  if ($shared.BalloonText) {
    $bTitle = if ($shared.BalloonTitle) { $shared.BalloonTitle } else { 'ProofPipe' }
    $bText = $shared.BalloonText
    $bIcon = [System.Windows.Forms.ToolTipIcon]::Info
    if ($shared.BalloonIcon -eq 'Error') { $bIcon = [System.Windows.Forms.ToolTipIcon]::Error }
    elseif ($shared.BalloonIcon -eq 'Warning') { $bIcon = [System.Windows.Forms.ToolTipIcon]::Warning }
    elseif ($shared.BalloonIcon -eq 'None') { $bIcon = [System.Windows.Forms.ToolTipIcon]::None }
    $shared.BalloonTitle = $null
    $shared.BalloonText = $null
    $notify.ShowBalloonTip(2500, $bTitle, $bText, $bIcon)
  }
}

# Background worker runspace handles all HTTP + node CLI calls off the UI thread
$runspace = [runspacefactory]::CreateRunspace()
$runspace.Open()
$psWorker = [powershell]::Create()
$psWorker.Runspace = $runspace
[void]$psWorker.AddScript({
  param($shared, $wakeEvent, $openSignal, $actionQueue)

  function Read-EffectivePort {
    try {
      if (Test-Path $shared.LockFile) {
        $l = Get-Content -Raw -LiteralPath $shared.LockFile | ConvertFrom-Json
        if ($l -and $l.port) { return [int]$l.port }
      }
    } catch {}
    return [int]$shared.DefaultPort
  }

  function Get-PinnedThumbprint {
    try {
      if (-not (Test-Path $shared.CertPem)) { return $null }
      $pem = [System.IO.File]::ReadAllText($shared.CertPem)
      if ($pem -match '-----BEGIN CERTIFICATE-----\s*([A-Za-z0-9+/=\r\n]+)\s*-----END CERTIFICATE-----') {
        $bytes = [Convert]::FromBase64String($Matches[1])
        $cert = New-Object System.Security.Cryptography.X509Certificates.X509Certificate2(,$bytes)
        $tp = $cert.Thumbprint
        $cert.Dispose()
        return $tp
      }
    } catch {}
    return $null
  }

  $script:PinnedThumb = Get-PinnedThumbprint
  [System.Net.ServicePointManager]::SecurityProtocol = [System.Net.ServicePointManager]::SecurityProtocol -bor [System.Net.SecurityProtocolType]::Tls12
  [System.Net.ServicePointManager]::ServerCertificateValidationCallback = {
    param($sender, $certificate, $chain, $sslPolicyErrors)
    if ($sslPolicyErrors -eq [System.Net.Security.SslPolicyErrors]::None) { return $true }
    if (-not $certificate -or -not $script:PinnedThumb) { return $false }
    $req = $sender -as [System.Net.HttpWebRequest]
    if (-not $req) { return $false }
    $h = $req.Address.Host
    if ($h -ne '127.0.0.1' -and $h -ne 'localhost') { return $false }
    return ($certificate.GetCertHashString() -ieq $script:PinnedThumb)
  }

  function Fetch-Json {
    param([string]$Url, [string]$Method = 'GET', [string]$Body = $null)
    try {
      $req = [System.Net.HttpWebRequest]::Create($Url)
      $req.Method = $Method
      $req.Timeout = 1200
      $req.ReadWriteTimeout = 1200
      if ($Body -ne $null) {
        $req.ContentType = 'application/json'
        $bytes = [System.Text.Encoding]::UTF8.GetBytes($Body)
        $req.ContentLength = $bytes.Length
        $s = $req.GetRequestStream()
        $s.Write($bytes, 0, $bytes.Length)
        $s.Close()
      }
      $resp = $req.GetResponse()
      $sr = New-Object System.IO.StreamReader($resp.GetResponseStream())
      $txt = $sr.ReadToEnd()
      $sr.Close()
      $resp.Close()
      if ([string]::IsNullOrWhiteSpace($txt)) { return @{} }
      return ($txt | ConvertFrom-Json)
    } catch {
      return $null
    }
  }

  function Invoke-NodeDaemon {
    param([string[]]$CmdArgs, [int]$TimeoutMs = 35000)
    if (-not $shared.NodeExe) {
      return @{ code = -1; err = 'Node.js executable not found on PATH.' }
    }
    try {
      $psi = New-Object System.Diagnostics.ProcessStartInfo
      $psi.FileName = $shared.NodeExe
      $psi.Arguments = '"' + $shared.DaemonJs + '" ' + ($CmdArgs -join ' ')
      $psi.WorkingDirectory = $shared.Root
      $psi.CreateNoWindow = $true
      $psi.UseShellExecute = $false
      $psi.RedirectStandardOutput = $true
      $psi.RedirectStandardError = $true
      $p = [System.Diagnostics.Process]::Start($psi)
      $stderr = $p.StandardError.ReadToEnd()
      $stdout = $p.StandardOutput.ReadToEnd()
      if (-not $p.WaitForExit($TimeoutMs)) {
        try { $p.Kill() } catch {}
        return @{ code = -1; err = 'Daemon command timed out.' }
      }
      $msg = if (-not [string]::IsNullOrWhiteSpace($stderr)) { $stderr.Trim() } else { $stdout.Trim() }
      return @{ code = $p.ExitCode; err = $msg }
    } catch {
      return @{ code = -1; err = $_.Exception.Message }
    }
  }

  function Read-Autostart {
    try {
      $val = Get-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run' -Name 'ProofPipe' -ErrorAction SilentlyContinue
      return ($null -ne $val)
    } catch { return $false }
  }

  function Refresh-Probe {
    $port = Read-EffectivePort
    $scheme = if (Test-Path $shared.CertPem) { 'https' } else { 'http' }
    $script:PinnedThumb = Get-PinnedThumbprint
    $stats = Fetch-Json "${scheme}://127.0.0.1:${port}/api/stats"
    if ($null -eq $stats -and $scheme -eq 'https') {
      $stats = Fetch-Json "http://127.0.0.1:${port}/api/stats"
      if ($null -ne $stats) { $scheme = 'http' }
    }
    $shared.Port = $port
    $shared.Scheme = $scheme
    $shared.Autostart = Read-Autostart
    $shared.Running = ($null -ne $stats)
    if ($shared.Running) {
      $shared.PhoneOnline = [bool]$stats.phoneOnline
      $shared.Count = [int]$stats.count
      $shared.FilesCount = if ($stats.files) { [int]$stats.files.count } else { 0 }
      $lan = Fetch-Json "${scheme}://127.0.0.1:${port}/api/lan"
      if ($lan) {
        if ($lan.scheme) { $shared.Scheme = $lan.scheme }
        if ($lan.port) { $shared.Port = [int]$lan.port }
        if ($lan.ips -and $lan.ips.Count -gt 0) {
          $shared.PhoneUrl = "$($shared.Scheme)://$($lan.ips[0]):$($shared.Port)/phone"
        } else {
          $shared.PhoneUrl = $null
        }
      }
      $shared.WebUrl = "$($shared.Scheme)://localhost:$($shared.Port)"
    } else {
      $shared.PhoneUrl = $null
      $shared.WebUrl = "${scheme}://localhost:${port}"
    }
  }

  function Open-Workbench {
    Refresh-Probe
    if (-not $shared.Running) {
      $shared.Busy = 'Starting server…'
      $res = Invoke-NodeDaemon @('start', '--open')
      $shared.Busy = $null
      if ($res.code -ne 0) {
        $shared.BalloonTitle = 'ProofPipe Start Failed'
        $shared.BalloonText = if ($res.err) { ($res.err -split "`n")[0] } else { 'Could not start ProofPipe.' }
        $shared.BalloonIcon = 'Error'
      }
      Refresh-Probe
      return
    }
    $opened = Fetch-Json "$($shared.Scheme)://127.0.0.1:$($shared.Port)/api/open" 'POST' '{}'
    if (-not $opened -or -not $opened.opened) {
      try { Start-Process $shared.WebUrl } catch {}
    }
  }

  while (-not $shared.Stopping) {
    if ($openSignal.WaitOne(0)) {
      Open-Workbench
    }

    while ($actionQueue.Count -gt 0 -and -not $shared.Stopping) {
      $item = $actionQueue.Dequeue()
      if ($item -eq 'open') {
        Open-Workbench
      } elseif ($item -eq 'boot-start' -or $item -eq 'boot-open') {
        Refresh-Probe
        if (-not (Test-Path (Join-Path $shared.Root 'node_modules'))) {
          $shared.BalloonTitle = 'ProofPipe'
          $shared.BalloonText = 'Dependencies missing (node_modules). Run ProofPipe.bat or npm install.'
          $shared.BalloonIcon = 'Warning'
        } elseif (-not $shared.Running) {
          $shared.Busy = 'Starting server…'
          $args = if ($item -eq 'boot-open') { @('start', '--open') } else { @('start') }
          $res = Invoke-NodeDaemon $args
          $shared.Busy = $null
          if ($res.code -ne 0) {
            $shared.BalloonTitle = 'ProofPipe Start Failed'
            $shared.BalloonText = if ($res.err) { ($res.err -split "`n")[0] } else { 'Could not start server.' }
            $shared.BalloonIcon = 'Error'
          }
        } elseif ($item -eq 'boot-open') {
          Open-Workbench
        }
      } elseif ($item -eq 'start' -or $item -eq 'restart' -or $item -eq 'stop') {
        $shared.Busy = if ($item -eq 'start') { 'Starting server…' } elseif ($item -eq 'restart') { 'Restarting server…' } else { 'Stopping server…' }
        $res = Invoke-NodeDaemon @($item)
        $shared.Busy = $null
        if ($res.code -ne 0) {
          $shared.BalloonTitle = 'ProofPipe'
          $shared.BalloonText = if ($res.err) { ($res.err -split "`n")[0] } else { "Command '$item' failed." }
          $shared.BalloonIcon = 'Error'
        }
      } elseif ($item -eq 'autostart-on' -or $item -eq 'autostart-off') {
        $sub = if ($item -eq 'autostart-on') { 'enable' } else { 'disable' }
        $res = Invoke-NodeDaemon @('autostart', $sub) 10000
        if ($res.code -ne 0) {
          $shared.BalloonTitle = 'ProofPipe'
          $shared.BalloonText = if ($res.err) { ($res.err -split "`n")[0] } else { 'Could not update Windows startup.' }
          $shared.BalloonIcon = 'Error'
        }
      } elseif ($item -eq 'exit-stop') {
        $shared.Busy = 'Stopping server…'
        $null = Invoke-NodeDaemon @('stop') 15000
        $shared.Busy = $null
        $shared.Stopping = $true
        break
      }
    }

    if ($shared.Stopping) { break }
    Refresh-Probe
    [void]([System.Threading.WaitHandle]::WaitAny(@($wakeEvent, $openSignal), 2500))
  }
}).AddArgument($shared).AddArgument($wakeEvent).AddArgument($openSignal).AddArgument($actionQueue)
$workerHandle = $psWorker.BeginInvoke()

# Queue initial daemon boot
if ($Open) {
  $actionQueue.Enqueue('boot-open')
} else {
  $actionQueue.Enqueue('boot-start')
}
[void]$wakeEvent.Set()

$notify.Add_MouseClick({
  param($s, $e)
  if ($e.Button -eq [System.Windows.Forms.MouseButtons]::Left) {
    $actionQueue.Enqueue('open')
    [void]$wakeEvent.Set()
  }
})
$notify.Add_MouseUp({
  param($s, $e)
  if ($e.Button -eq [System.Windows.Forms.MouseButtons]::Right -and -not $shared.Stopping) {
    Sync-UiFromShared
    try { [void][ProofPipeWin32]::SetForegroundWindow($ownerForm.Handle) } catch {}
    $menu.Show([System.Windows.Forms.Cursor]::Position)
  }
})
$menu.Add_Opening({
  Sync-UiFromShared
  [void]$wakeEvent.Set()
})

$miOpen.Add_Click({ $actionQueue.Enqueue('open'); [void]$wakeEvent.Set() })
$miCopyPhone.Add_Click({
  if ($shared.PhoneUrl) {
    for ($i = 0; $i -lt 3; $i++) {
      try {
        [System.Windows.Forms.Clipboard]::SetText($shared.PhoneUrl)
        $notify.ShowBalloonTip(2000, 'ProofPipe', "Copied phone URL: $($shared.PhoneUrl)", [System.Windows.Forms.ToolTipIcon]::Info)
        return
      } catch { Start-Sleep -Milliseconds 40 }
    }
    $notify.ShowBalloonTip(2000, 'ProofPipe', 'Clipboard is busy — try copying again.', [System.Windows.Forms.ToolTipIcon]::Warning)
  }
})
$miStart.Add_Click({
  if (-not $shared.Busy) { $shared.Busy = 'Starting server…'; Sync-UiFromShared; $actionQueue.Enqueue('start'); [void]$wakeEvent.Set() }
})
$miRestart.Add_Click({
  if (-not $shared.Busy) { $shared.Busy = 'Restarting server…'; Sync-UiFromShared; $actionQueue.Enqueue('restart'); [void]$wakeEvent.Set() }
})
$miStop.Add_Click({
  if (-not $shared.Busy) { $shared.Busy = 'Stopping server…'; Sync-UiFromShared; $actionQueue.Enqueue('stop'); [void]$wakeEvent.Set() }
})
$miAutostart.Add_Click({
  $cmd = if ($miAutostart.Checked) { 'autostart-off' } else { 'autostart-on' }
  $actionQueue.Enqueue($cmd)
  [void]$wakeEvent.Set()
})
$miLogs.Add_Click({
  if (Test-Path $LogFile) {
    try { Start-Process $LogFile } catch { Start-Process 'notepad.exe' "`"$LogFile`"" }
  } else {
    $notify.ShowBalloonTip(2000, 'ProofPipe', 'No log file created yet.', [System.Windows.Forms.ToolTipIcon]::None)
  }
})
$miHideTray.Add_Click({
  $shared.Stopping = $true
  $timer.Stop()
  [void]$wakeEvent.Set()
  $notify.Visible = $false
  $notify.Dispose()
  [System.Windows.Forms.Application]::Exit()
})
$miExit.Add_Click({
  $miStart.Enabled = $false
  $miRestart.Enabled = $false
  $miStop.Enabled = $false
  $miExit.Enabled = $false
  $shared.Busy = 'Stopping server…'
  Sync-UiFromShared
  $actionQueue.Enqueue('exit-stop')
  [void]$wakeEvent.Set()
})

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 350
$timer.Add_Tick({
  if ($shared.Stopping) {
    $timer.Stop()
    $notify.Visible = $false
    $notify.Dispose()
    [System.Windows.Forms.Application]::Exit()
    return
  }
  Sync-UiFromShared
})
$timer.Start()

Sync-UiFromShared
try {
  [System.Windows.Forms.Application]::Run()
} finally {
  $shared.Stopping = $true
  [void]$wakeEvent.Set()
  try { $timer.Stop(); $timer.Dispose() } catch {}
  try { $notify.Visible = $false; $notify.Dispose() } catch {}
  try { $menu.Dispose() } catch {}
  try { if ($customIcon) { $customIcon.Dispose() } } catch {}
  if ($hIcon -ne [IntPtr]::Zero) { try { [void][ProofPipeWin32]::DestroyIcon($hIcon) } catch {} }
  try { $ownerForm.Dispose() } catch {}
  try { $psWorker.EndInvoke($workerHandle) } catch {}
  try { $psWorker.Dispose(); $runspace.Close(); $runspace.Dispose() } catch {}
  try { $wakeEvent.Dispose(); $openSignal.Dispose() } catch {}
  try { $mutex.ReleaseMutex(); $mutex.Dispose() } catch {}
}
