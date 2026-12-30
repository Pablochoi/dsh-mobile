@echo off
chcp 65001 >nul
title DSH Mobile 开机自启动安装

echo ========================================
echo   安装 DSH Mobile Sidecar 开机自启动
echo ========================================
echo.

set VBS_PATH=F:\鱼缸\dsh\mobile-app\server\sidecar-start.vbs
set STARTUP_FOLDER=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup
set TASK_NAME=DSH Mobile Sidecar

:: 1. 创建 VBS 启动器（如果不存在）
if not exist "%VBS_PATH%" (
    echo [错误] 找不到 VBS 启动器: %VBS_PATH%
    pause
    exit /b 1
)

:: 2. 复制到启动文件夹（开机自动运行）
echo [1/3] 添加到启动文件夹...
copy /Y "%VBS_PATH%" "%STARTUP_FOLDER%\DSH-Mobile-Sidecar.vbs" >nul
if %errorlevel% neq 0 (
    echo [错误] 复制到启动文件夹失败
    pause
    exit /b 1
)
echo       完成

:: 3. 创建计划任务（备用方案，更可靠）
echo [2/3] 创建计划任务...
schtasks /create /tn "%TASK_NAME%" /tr "wscript.exe \"%VBS_PATH%\"" /sc onlogon /rl highest /f >nul 2>&1
if %errorlevel% equ 0 (
    echo       完成
) else (
    echo       计划任务创建失败（不影响，启动文件夹方案已生效）
)

:: 4. 立即启动一次
echo [3/3] 立即启动 sidecar...
netstat -ano | findstr ":3822 " >nul 2>&1
if %errorlevel% equ 0 (
    echo       已在运行，跳过
) else (
    wscript.exe "%VBS_PATH%"
    timeout /t 2 >nul
    echo       已启动
)

echo.
echo ========================================
echo   安装完成！
echo ========================================
echo.
echo 以后开机后 sidecar 会自动在后台运行。
echo 手机 App 会自动发现电脑，无需手动配置。
echo.
echo 管理方式：
echo   - 启动文件夹: %STARTUP_FOLDER%
echo   - 计划任务: schtasks /query /tn "%TASK_NAME%"
echo   - 删除自启动: schtasks /delete /tn "%TASK_NAME%" /f
echo.
pause