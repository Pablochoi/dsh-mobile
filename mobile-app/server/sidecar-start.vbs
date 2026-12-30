' DSH Mobile Sidecar 静默启动器
' 双击运行或在计划任务中调用，无黑窗后台运行
Set WshShell = CreateObject("WScript.Shell")
WshShell.CurrentDirectory = "F:\鱼缸\dsh\mobile-app\server"
WshShell.Run """C:\Users\12243\.workbuddy\binaries\node\versions\22.23.4-6\node.exe"" index.js", 0, False