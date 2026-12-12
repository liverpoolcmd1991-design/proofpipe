' ProofPipe silent Windows tray launcher (runs via wscript.exe with zero console window).
' Compiles scripts\tray.cs to %LOCALAPPDATA%\ProofPipe\ProofPipeTray.exe via built-in .NET csc.exe
' on first run (or when tray.cs updates), then launches it directly with zero PowerShell overhead.
' Falls back to scripts\tray.ps1 if csc.exe is unavailable.
Option Explicit

Dim fso, shell, root, trayCs, trayPs1, cacheDir, trayExe, tmpExe
Dim csc64, csc32, csc, needBuild, argsStr, psArgs, i, arg
Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
root = fso.GetParentFolderName(WScript.ScriptFullName)
shell.CurrentDirectory = root

trayCs = fso.BuildPath(root, "scripts\tray.cs")
trayPs1 = fso.BuildPath(root, "scripts\tray.ps1")

Dim hasOpen, hasAutostart, hasTrayOnly
hasOpen = False
hasAutostart = False
hasTrayOnly = False
For i = 0 To WScript.Arguments.Count - 1
  arg = LCase(WScript.Arguments(i))
  If arg = "--open" Then hasOpen = True
  If arg = "--autostart" Then hasAutostart = True
  If arg = "--tray-only" Then hasTrayOnly = True
Next

' Manual double-click (no flags) opens/focuses the workbench; --autostart / --tray-only stays in tray.
argsStr = "--root """ & root & """"
psArgs = ""
If hasAutostart Then
  argsStr = argsStr & " --autostart"
  psArgs = psArgs & " -Autostart"
ElseIf hasOpen Or (Not hasTrayOnly) Then
  argsStr = argsStr & " --open"
  psArgs = psArgs & " -Open"
End If

Dim localApp, winDir
localApp = shell.ExpandEnvironmentStrings("%LOCALAPPDATA%")
winDir = shell.ExpandEnvironmentStrings("%WINDIR%")
cacheDir = fso.BuildPath(localApp, "ProofPipe")
trayExe = fso.BuildPath(cacheDir, "ProofPipeTray.exe")
tmpExe = fso.BuildPath(cacheDir, "ProofPipeTray.tmp.exe")

csc64 = fso.BuildPath(winDir, "Microsoft.NET\Framework64\v4.0.30319\csc.exe")
csc32 = fso.BuildPath(winDir, "Microsoft.NET\Framework\v4.0.30319\csc.exe")
csc = ""
If fso.FileExists(csc64) Then
  csc = csc64
ElseIf fso.FileExists(csc32) Then
  csc = csc32
End If

If csc <> "" And fso.FileExists(trayCs) Then
  If Not fso.FolderExists(cacheDir) Then
    On Error Resume Next
    fso.CreateFolder cacheDir
    On Error GoTo 0
  End If

  needBuild = False
  If Not fso.FileExists(trayExe) Then
    needBuild = True
  Else
    If fso.GetFile(trayCs).DateLastModified > fso.GetFile(trayExe).DateLastModified Then
      needBuild = True
    End If
  End If

  If needBuild Then
    Dim cscCmd, rc
    cscCmd = """" & csc & """ /nologo /optimize+ /target:winexe /out:""" & tmpExe & """ /r:System.dll,System.Drawing.dll,System.Windows.Forms.dll,System.Web.Extensions.dll """ & trayCs & """"
    rc = shell.Run(cscCmd, 0, True)
    If rc = 0 And fso.FileExists(tmpExe) Then
      On Error Resume Next
      If fso.FileExists(trayExe) Then fso.DeleteFile trayExe, True
      If Not fso.FileExists(trayExe) Then
        fso.MoveFile tmpExe, trayExe
      Else
        fso.DeleteFile tmpExe, True
      End If
      On Error GoTo 0
    End If
  End If

  If fso.FileExists(trayExe) Then
    ' 0 = SW_HIDE (never allocate or flash a console window), False = do not wait
    shell.Run """" & trayExe & """ " & argsStr, 0, False
    WScript.Quit 0
  End If
End If

' Fallback to PowerShell WinForms tray when csc.exe is unavailable
Dim cmd
cmd = "powershell.exe -NoProfile -STA -WindowStyle Hidden -ExecutionPolicy Bypass -File """ & trayPs1 & """" & psArgs
shell.Run cmd, 0, False
