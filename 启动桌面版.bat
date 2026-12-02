@echo off
rem ============================================================
rem  TimeStack 桌面版一键编译启动
rem   双击运行         -> 编译并启动桌面窗口（开发模式，改代码热更新）
rem   启动桌面版 build -> 编译发布版（exe 与安装包输出到 src-tauri\target）
rem ============================================================
setlocal
title TimeStack 桌面版

rem ---- Rust 不在系统 PATH，手动加进来 ----
set "PATH=C:\Users\zem\.rustup\toolchains\stable-x86_64-pc-windows-msvc\bin;%PATH%"

rem ---- 项目目录就是本文件所在目录 ----
cd /d "%~dp0"

where corepack >nul 2>nul
if errorlevel 1 (
    echo [错误] 找不到 corepack / Node.js，请确认 Node 已安装并在 PATH 中。
    pause
    exit /b 1
)

if /i "%~1"=="build" goto :build

:dev
echo [1/2] 正在编译并启动桌面窗口（首次编译 Rust 需几分钟，之后走缓存很快）...
echo.
rem 杀掉残留的旧 dev 服务，避免 5179 端口被占导致启动失败
for /f "tokens=5" %%p in ('netstat -ano ^| findstr ":5179 .*LISTENING"') do taskkill /f /pid %%p >nul 2>nul
corepack pnpm tauri dev
goto :end

:build
echo [1/2] 编译发布版（release，首次约 5~10 分钟）...
echo.
corepack pnpm tauri build
if errorlevel 1 goto :fail
echo.
echo [2/2] 完成。可执行文件与安装包位置：
echo   exe:     src-tauri\target\release\time-stack.exe
echo   安装包:  src-tauri\target\release\bundle\
explorer "%~dp0src-tauri\target\release\bundle"
goto :end

:fail
echo.
echo [错误] 编译失败，请把上面的报错信息发给开发处理。
pause
exit /b 1

:end
echo.
echo 桌面窗口已退出。
pause
