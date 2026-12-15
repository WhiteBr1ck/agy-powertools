@echo off
rem Give the current chat a few seconds to receive the final message, then
rem close Orca, relaunch it with --remote-debugging-port=0, and inject CSS.
timeout /t 8 /nobreak >nul
call "%~dp0powertools-ui.cmd" --restart
