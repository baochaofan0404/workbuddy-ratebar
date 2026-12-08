' ============================================================================
' WorkBuddy RateBar - login guard
'
' Installed into shell:startup. Brings up the injector daemon at login so the
' bar shows up even when WorkBuddy is started from a path we did not shim.
' The daemon self-dedupes through logs/agent.pid, so a double start is harmless.
'
' The BASE line below carries a RATEBAR_HOME placeholder; setup.mjs fills it in
'
' ASCII only: WSH reads .vbs as ANSI unless the file carries a UTF-16 BOM.
' ============================================================================
Option Explicit

Dim fso, sh, BASE, nodePath, cmd
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")

BASE = "__RATEBAR_HOME__"

If Not fso.FileExists(BASE & "\agent.mjs") Then WScript.Quit 0

nodePath = FindNode()
If nodePath = "" Then WScript.Quit 3

cmd = """" & nodePath & """ """ & BASE & "\agent.mjs"" --port 9339 --daemon"
sh.Run cmd, 0, False

WScript.Quit 0

Function FindNode()
  Dim candidates, i, parts, q
  candidates = Array( _
    sh.ExpandEnvironmentStrings("%ProgramFiles%\nodejs\node.exe"), _
    sh.ExpandEnvironmentStrings("%LOCALAPPDATA%\Programs\nodejs\node.exe"), _
    sh.ExpandEnvironmentStrings("%USERPROFILE%\.workbuddy\binaries\node\versions\22.23.4-6\node.exe") _
  )
  FindNode = ""
  For i = 0 To UBound(candidates)
    If fso.FileExists(candidates(i)) Then
      FindNode = candidates(i)
      Exit Function
    End If
  Next
  On Error Resume Next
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
