@echo off
cd /d "%~dp0"
if not exist node_modules (
  echo Installing, please wait...
  call npm install
)
call npm run dist
echo.
echo Done. Your exe is in the dist folder.
pause
