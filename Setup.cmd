@echo off
setlocal EnableExtensions DisableDelayedExpansion
node "%~dp0personal\portable\source.mjs" Setup
set "workbench_exit=%errorlevel%"
pause
exit /b %workbench_exit%
