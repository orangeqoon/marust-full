@echo off
rem Start author build of marust using full edition and author plugins
setlocal
set "HERE=%~dp0.."
if not defined MARUST_EXE set "MARUST_EXE=%HERE%\dist\editions\full\marust.exe"
if not exist "%MARUST_EXE%" (
  echo [start-author] exe not found: %MARUST_EXE%
  exit /b 1
)
set "MARUST_SET_DIR=%HERE%\plugins;%HERE%\..\marust-plugins\plugins;%HERE%\plugins-author"
set "MARUST_DEV_AUTOPAIR=1"
start "" "%MARUST_EXE%" %*
exit /b 0

