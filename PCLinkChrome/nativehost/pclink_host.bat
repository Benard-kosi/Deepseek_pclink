@echo off
REM Launched by Chrome as the native-messaging host. Requires Node.js on PATH.
node "%~dp0pclink_host.js" %*
