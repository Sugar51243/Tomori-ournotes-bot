@echo off
REM ---------------------------------------------------------------
REM  Development launcher: opens two windows, one for the API server
REM  (port 3003) and one for the Vite dev server (port 5173).
REM  Browse http://127.0.0.1:5173 -- Vite proxies /api to 3003.
REM
REM  NOTE: keep this file ASCII-only. cmd.exe parses .bat files using
REM  the system OEM codepage (936/GBK on Chinese Windows), so UTF-8
REM  Chinese text desyncs the parser and eats the next line's start.
REM  Chinese docs live in README.md.
REM ---------------------------------------------------------------

cd /d "%~dp0"

if not exist "server\.env" (
    echo.
    echo ERROR: server\.env not found.
    echo Copy server\.env.example to server\.env and fill it in first,
    echo especially WEB_JWT_SECRET and the database settings.
    echo.
    pause
    exit /b 1
)

if not exist "server\node_modules" (
    echo Installing server dependencies...
    pushd server
    call npm install
    if errorlevel 1 goto :fail
    popd
)

if not exist "client\node_modules" (
    echo Installing client dependencies...
    pushd client
    call npm install
    if errorlevel 1 goto :fail
    popd
)

start "Tomori Web API" cmd /k "cd /d %~dp0server && npm run dev"
timeout /t 2 >nul
start "Tomori Web Client" cmd /k "cd /d %~dp0client && npm run dev"

echo.
echo API server : http://127.0.0.1:3003
echo Dev client : http://127.0.0.1:5173   (open this one)
echo.
exit /b 0

:fail
echo.
echo ERROR: dependency installation failed.
pause
exit /b 1
