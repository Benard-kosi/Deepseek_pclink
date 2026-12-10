@echo off
cd /d "%~dp0"
echo PC Link Telegram remote - leave this window open (minimized is fine).
python telegram_bridge.py
echo.
echo telegram_bridge stopped. Press any key to close.
pause >nul
