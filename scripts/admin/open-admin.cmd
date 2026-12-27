@echo off
chcp 65001 >nul
title ulink admin
cd /d "%~dp0..\.."
where node >nul 2>nul
if errorlevel 1 (
  echo 没有找到 Node.js，请先安装后再试。
  pause
  exit /b 1
)
echo 正在打开管理后台，浏览器会自动弹出。用完直接关掉这个窗口即可。
rem port 0 = pick any free port, so opening it twice is fine
node scripts\admin\server.mjs --port 0 %*
if errorlevel 1 (
  echo.
  echo 启动失败，请把上面的文字发给 Claude 排查。
  pause
)
