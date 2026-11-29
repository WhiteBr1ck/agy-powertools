Option Explicit

Dim fso, shell, scriptDir, cmdPath, workerPath, runtime, jobPath
Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)

If WScript.Arguments.Count = 0 Then
  ' Explorer opens the bundled CMD without a visible console.
  cmdPath = fso.BuildPath(scriptDir, "relaunch-antigravity.cmd")
  If Not fso.FileExists(cmdPath) Or Not SafePath(cmdPath) Then WScript.Quit 2
  shell.Run QuotePath(cmdPath), 0, False
ElseIf WScript.Arguments.Count = 2 Then
  ' Explicit wscript arguments bypass the VBS and CMD file associations.
  runtime = WScript.Arguments.Item(0)
  jobPath = WScript.Arguments.Item(1)
  workerPath = fso.BuildPath(scriptDir, "relaunch-worker.mjs")
  If Not SafePath(runtime) Or Not SafePath(jobPath) Or Not SafePath(workerPath) Then WScript.Quit 2
  If Not fso.FileExists(runtime) Or Not fso.FileExists(jobPath) Or Not fso.FileExists(workerPath) Then WScript.Quit 2
  shell.Environment("PROCESS")("ELECTRON_RUN_AS_NODE") = "1"
  shell.Run QuotePath(runtime) & " " & QuotePath(workerPath) & " " & QuotePath(jobPath), 0, False
Else
  WScript.Quit 2
End If

Function QuotePath(value)
  QuotePath = Chr(34) & value & Chr(34)
End Function

Function SafePath(value)
  SafePath = Len(value) > 0 And InStr(value, "%") = 0 And InStr(value, Chr(34)) = 0
End Function
