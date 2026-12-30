@echo off
chcp 65001 >nul
title DSH Mobile Sidecar
echo ========================================
echo   DSH Mobile Sidecar 启动中...
echo ========================================
echo.

set NODE_DIR=C:\Users\12243\.workbuddy\binaries\node\versions\22.23.4-6
set SERVER_DIR=F:\鱼缸\dsh\mobile-app\server

:: 检查端口是否已被占用
netstat -ano | findstr ":3822 " >nul 2>&1
if %errorlevel% equ 0 (
    echo [提示] 3822 端口已被占用，sidecar 可能已在运行
    echo 如需重启，请先在任务管理器中结束 node.exe 进程
    pause
    exit /b 0
)

:: 检查 node 是否存在
if not exist "%NODE_DIR%\node.exe" (
    echo [错误] 找不到 Node.js: %NODE_DIR%\node.exe
    echo 请检查路径是否正确
    pause
    exit /b 1
)

echo 工作目录: %SERVER_DIR%
echo 启动命令: node index.js
echo.

cd /d "%SERVER_DIR%"
"%NODE_DIR%\node.exe" index.js

:: 如果异常退出，暂停让用户看错误
echo.
echo [sidecar 已退出]
pause