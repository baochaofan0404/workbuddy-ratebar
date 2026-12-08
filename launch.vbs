' ============================================================================
' WorkBuddy RateBar - launcher
'
' Replaces the stock "WorkBuddy.lnk" target: starts the real Electron binary
' with --remote-debugging-port so the status bar can attach, then spawns the
' injector daemon in a hidden window.
'
' ASCII only on purpose: WSH reads .vbs as ANSI unless the file carries a
' UTF-16 BOM, so non-ASCII text here would come out garbled on GBK systems.
' ============================================================================
Option Explicit

Dim fso, sh
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")

Dim WB_ROOT, VERSIONS, BASE, PORT
BASE = fso.GetParentFolderName(WScript.ScriptFullName)   ' ...\wb-ratebar
WB_ROOT = fso.GetParentFolderName(BASE)                  ' WorkBuddy install root
VERSIONS = WB_ROOT & "\versions"
PORT = "9339"

' --- 1. pick the newest version folder that actually carries the app --------
Dim vdir
vdir = FindVersionDir()
If vdir = "" Then
  MsgBox "Cannot find WorkBuddy-app.exe under " & VERSIONS, 16, "WorkBuddy RateBar"
  WScript.Quit 1
End If

Dim exeApp, exeRun
exeApp = vdir & "\WorkBuddy-app.exe"
exeRun = vdir & "\WorkBuddy.exe"

' --- 2. keep a copy named WorkBuddy.exe --------------------------------------
' The process name decides the userData dir and the single-instance mutex,
' so we must launch it under this exact name or the app would boot against a
' different profile.
If Not fso.FileExists(exeRun) Then
  On Error Resume Next
  fso.CopyFile exeApp, exeRun, True
  If Err.Number <> 0 Then
    MsgBox "Cannot create " & exeRun & vbCrLf & Err.Description, 16, "WorkBuddy RateBar"
    WScript.Quit 2
  End If
  On Error GoTo 0
End If

' --- 3. launch with the debugging port -------------------------------------
' If an instance is already alive the app handles it itself: the second
' process hits the single-instance mutex and just activates the first one.
On Error Resume Next
sh.CurrentDirectory = WB_ROOT
sh.Run """" & exeRun & """ --remote-debugging-port=" & PORT, 1, False
If Err.Number <> 0 Then
  MsgBox "Failed to start WorkBuddy:" & vbCrLf & Err.Description, 16, "WorkBuddy RateBar"
  WScript.Quit 3
End If
On Error GoTo 0

' --- 4. start the injector daemon (hidden, self-dedupes via pid file) ------
Dim nodePath, cmd
nodePath = FindNode()
If nodePath <> "" Then
  cmd = """" & nodePath & """ """ & BASE & "\agent.mjs"" --port " & PORT & " --daemon"
  sh.Run cmd, 0, False
End If

WScript.Quit 0

' ============================================================================
Function FindVersionDir()
  Dim subFolder, candidate, newest, newestTime, subTime
  newest = ""
  newestTime = 0
  If Not fso.FolderExists(VERSIONS) Then
    FindVersionDir = ""
    Exit Function
  End If
  For Each subFolder In fso.GetFolder(VERSIONS).SubFolders
    candidate = subFolder.Path & "\WorkBuddy-app.exe"
    If fso.FileExists(candidate) Then
      subTime = fso.GetFile(candidate).DateLastModified
      If newest = "" Then
        newest = subFolder.Path
        newestTime = subTime
      ElseIf DateDiff("s", newestTime, subTime) > 0 Then
        newest = subFolder.Path
        newestTime = subTime
      End If
    End If
  Next
  FindVersionDir = newest
End Function

Function FindNode()
  Dim candidates, i, p, vroot, sub_
  candidates = Array( _
    sh.ExpandEnvironmentStrings("%ProgramFiles%\nodejs\node.exe"), _
    sh.ExpandEnvironmentStrings("%LOCALAPPDATA%\Programs\nodejs\node.exe") _
  )
  FindNode = ""
  For i = 0 To UBound(candidates)
    If fso.FileExists(candidates(i)) Then
      FindNode = candidates(i)
      Exit Function
    End If
  Next

  ' WorkBuddy ships its own node build; scan the version folders
  vroot = sh.ExpandEnvironmentStrings("%USERPROFILE%") & "\.workbuddy\binaries\node\versions"
  If fso.FolderExists(vroot) Then
    For Each sub_ In fso.GetFolder(vroot).SubFolders
      If fso.FileExists(sub_.Path & "\node.exe") Then
        FindNode = sub_.Path & "\node.exe"
        Exit Function
      End If
    Next
  End If

  ' last resort: walk PATH
  On Error Resume Next
  Dim parts, q
  parts = Split(sh.ExpandEnvironmentStrings("%PATH%"), ";")
  For i = 0 To UBound(parts)
    q = parts(i)
    If Len(q) > 0 Then
      If Right(q, 1) <> "\" Then q = q & "\"
      If fso.FileExists(q & "node.exe") Then
        FindNode = q & "node.exe"
        Exit Function
      End If
    End If
  Next
  On Error GoTo 0
End Function
