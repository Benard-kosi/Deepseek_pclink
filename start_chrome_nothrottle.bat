@echo off
REM PC Link: launch Chrome with background-tab throttling DISABLED so surveys keep
REM running while the Gemini tab is not focused.
echo.
echo   IMPORTANT: close ALL Chrome windows first (check the system tray / Task Manager),
echo   or these flags are ignored and Chrome just opens a tab in the copy already running.
echo.
pause

set "FLAGS=--disable-background-timer-throttling --disable-backgrounding-occluded-windows --disable-renderer-backgrounding"
set "C1=%ProgramFiles%\Google\Chrome\Application\chrome.exe"
set "C2=%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe"
set "C3=%LocalAppData%\Google\Chrome\Application\chrome.exe"

if exist "%C1%" ( start "" "%C1%" %FLAGS% & goto done )
if exist "%C2%" ( start "" "%C2%" %FLAGS% & goto done )
if exist "%C3%" ( start "" "%C3%" %FLAGS% & goto done )
echo Could not find chrome.exe in the usual spots; trying PATH...
start "" chrome %FLAGS%
:done
echo.
echo Chrome launched with throttling disabled. Open Gemini, click Survey: ON, and you can
echo switch to other apps -- the tab should keep working in the background.
timeout /t 6 >nul
