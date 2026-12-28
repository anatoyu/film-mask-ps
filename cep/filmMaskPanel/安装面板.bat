@echo off
chcp 65001 >nul
setlocal
title 安装 胶片去色罩 CEP 面板

set "SRC=%~dp0"
set "DST=%APPDATA%\Adobe\CEP\extensions\filmMaskPanel"

echo 安装到: %DST%
if not exist "%APPDATA%\Adobe\CEP\extensions" mkdir "%APPDATA%\Adobe\CEP\extensions"
if exist "%DST%" rmdir /s /q "%DST%"
mkdir "%DST%"
mkdir "%DST%\CSXS"
mkdir "%DST%\host"

copy /y "%SRC%index.html" "%DST%\" >nul
copy /y "%SRC%panel.js"   "%DST%\" >nul
copy /y "%SRC%styles.css" "%DST%\" >nul
copy /y "%SRC%CSXS\manifest.xml" "%DST%\CSXS\" >nul
copy /y "%SRC%host\host.jsx"     "%DST%\host\" >nul

echo 打开未签名扩展的调试模式...
for %%v in (9 10 11 12 13 14) do (
    reg add "HKCU\Software\Adobe\CSXS.%%v" /v PlayerDebugMode /t REG_SZ /d 1 /f >nul 2>&1
)

echo.
echo 完成。
echo   1. 重启 Photoshop
echo   2. 菜单：窗口 ^> 扩展（旧版）^> 胶片去色罩
echo.
echo 注意：manifest.xml 必须位于 CSXS\manifest.xml（不是扩展根目录），否则菜单是灰的。
echo.
pause
