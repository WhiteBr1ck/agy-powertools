@echo off
setlocal
if "%~1"=="" (
  echo Powertools 界面注入器
  echo.
  echo   powertools-ui.cmd --watch      连接、注入并监听配置变化
  echo   powertools-ui.cmd --once       注入一次后退出
  echo   powertools-ui.cmd --restart    关闭 Orca，带调试端口重启，然后监听
  echo   powertools-ui.cmd --launch     带调试端口启动 Orca，然后监听
  echo   powertools-ui.cmd --remove     移除已注入的样式
  echo   powertools-ui.cmd --status     打印上次注入状态
  echo.
  echo --restart 会关闭 Orca 和当前所有运行中的 Agent。
  exit /b 0
)
node "%~dp0ui-inject.mjs" %*
