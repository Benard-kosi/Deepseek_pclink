@echo off
REM Registers the PC Link native-messaging host for Chrome (current user).
REM Usage:  install_host.bat               (uses the default extension ID)
REM         install_host.bat EXTENSION_ID  (if Chrome assigned a different ID)

set "DIR=%~dp0"
if "%DIR:~-1%"=="\" set "DIR=%DIR:~0,-1%"
set "HOSTBAT=%DIR%\pclink_host.bat"
set "MANIFEST=%DIR%\com.pclink.host.json"

set "EXTID=%~1"
if "%EXTID%"=="" set "EXTID=pncdpjakigdfndiiicbbijlfgmaenkoe"

REM JSON requires doubled backslashes in the path
set "HOSTJSON=%HOSTBAT:\=\\%"

> "%MANIFEST%" echo {
>> "%MANIFEST%" echo   "name": "com.pclink.host",
>> "%MANIFEST%" echo   "description": "PC Link native host (runs !EXEC/!FILE/!PHONE for the Gemini extension)",
>> "%MANIFEST%" echo   "path": "%HOSTJSON%",
>> "%MANIFEST%" echo   "type": "stdio",
>> "%MANIFEST%" echo   "allowed_origins": ["chrome-extension://%EXTID%/"]
>> "%MANIFEST%" echo }

reg add "HKCU\Software\Google\Chrome\NativeMessagingHosts\com.pclink.host" /ve /t REG_SZ /d "%MANIFEST%" /f >nul

echo.
echo Installed the PC Link native host.
echo    manifest : %MANIFEST%
echo    host bat : %HOSTBAT%
echo    ext id   : %EXTID%
echo.
echo If Chrome shows a DIFFERENT ID on chrome://extensions, re-run:
echo    install_host.bat THAT_ID
echo.
pause
