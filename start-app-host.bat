@echo off
cd /d "%~dp0"
echo Starting the shared EGIRLZ app backend...
echo Leave this window open while participants use the app.
echo.
npm run host
echo.
echo The shared app backend stopped. Press any key to close this window.
pause >nul
