@echo off
rem ============================================================
rem  TimeStack Release 打包脚本
rem   双击运行              -> 完整打包（exe + 安装包，约 5~15 分钟）
rem   build-release --fast  -> 只编 exe，不打安装包（更快，用于自测）
rem
rem  产物位置：
rem   exe:      src-tauri\target\release\time-stack.exe
rem   安装包:   src-tauri\target\release\bundle\
rem ============================================================
setlocal
title TimeStack Release Build

rem ---- 切到本脚本所在目录 ----
cd /d "%~dp0"

rem ---- 1. 确保 Rust 工具链可用 ----
where cargo >nul 2>nul
if errorlevel 1 (
    if exist "%USERPROFILE%\.cargo\bin\cargo.exe" (
        set "PATH=%USERPROFILE%\.cargo\bin;%PATH%"
    ) else if exist "C:\Users\zem\.rustup\toolchains\stable-x86_64-pc-windows-msvc\bin\cargo.exe" (
        set "PATH=C:\Users\zem\.rustup\toolchains\stable-x86_64-pc-windows-msvc\bin;%PATH%"
    ) else (
        echo [错误] 找不到 cargo / Rust 工具链。
        echo        请先安装 Rust：https://rustup.rs
        pause
        exit /b 1
    )
)

rem ---- 2. 检查 Node / corepack ----
where corepack >nul 2>nul
if errorlevel 1 (
    echo [错误] 找不到 corepack / Node.js，请确认 Node 已安装并在 PATH 中。
    pause
    exit /b 1
)

rem ---- 3. 解析参数 ----
set "BUILD_ARGS="
if /i "%~1"=="--fast" (
    set "BUILD_ARGS=--no-bundle"
    echo [模式] 快速打包：只生成 exe，不生成安装包。
) else (
    echo [模式] 完整打包：生成 exe + 安装包。
)
echo.

rem ---- 4. 确认依赖已安装 ----
if not exist "node_modules\@tauri-apps\cli" (
    echo [1/3] 首次运行，正在安装前端依赖...
    corepack pnpm install
    if errorlevel 1 goto :fail
)

rem ---- 5. 执行打包 ----
echo.
echo [2/3] 正在编译 Release 版（Rust 首次编译耗时较长，请耐心等待）...
echo.
corepack pnpm tauri build %BUILD_ARGS%
if errorlevel 1 goto :fail

rem ---- 6. 完成 ----
echo.
echo [3/3] 打包完成。
echo.
echo  可执行文件:  src-tauri\target\release\time-stack.exe
if /i not "%~1"=="--fast" (
    echo  安装包目录:  src-tauri\target\release\bundle\
    explorer "%~dp0src-tauri\target\release\bundle"
) else (
    explorer "%~dp0src-tauri\target\release"
)
goto :end

:fail
echo.
echo [错误] 打包失败，请把上面的报错信息发给开发处理。
pause
exit /b 1

:end
echo.
pause
