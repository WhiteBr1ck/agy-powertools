Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
cmdPath = fso.BuildPath(dir, "relaunch-antigravity.cmd")
If fso.FileExists(cmdPath) Then
  shell.Run Chr(34) & cmdPath & Chr(34), 0, False
End If
