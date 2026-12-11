@echo off
REM ---------------------------------------------------------------
REM  Production launcher: build the client, then run the server
REM  which serves the built client from the same origin.
REM
REM  NOTE: keep this file ASCII-only. cmd.exe parses .bat files using
REM  the system OEM codepage (936/GBK on Chinese Windows), so UTF-8
REM  Chinese text desyncs the parser and eats the next line's start.
REM  Chinese docs live in README.md.
REM ---------------------------------------------------------------

cd /d "%~dp0"
title Tomori Web

if not exist "server\node_modules" (
    echo [1/4] Installing server dependencies...
    pushd server
    call npm install
    if errorlevel 1 goto :fail
    popd
)

if not exist "client\node_modules" (
    echo [2/4] Installing client dependencies...
    pushd client
    call npm install
    if errorlevel 1 goto :fail
    popd
)

if not exist "server\.env" (
    echo.
    echo ERROR: server\.env not found.
    echo Copy server\.env.example to server\.env and fill it in first,
    echo especially WEB_JWT_SECRET and the database settings.
    echo.
    pause
    exit /b 1
)

echo [3/4] Building client...
pushd client
call npm run build
if errorlevel 1 (
    echo.
    echo ERROR: client build failed.
    popd
    pause
    exit /b 1
)
popd

echo [4/4] Building server...
pushd server
call npm run build
if errorlevel 1 (
    echo.
    echo ERROR: server build failed.
    popd
    pause
    exit /b 1
)
popd

echo.
echo Starting server (Ctrl+C to stop)...
echo Open http://127.0.0.1:3003 after it reports "listening".
echo.
REM Window title carries the port so the process can be found/killed by title.
REM See the repo root README, section "Process management".
set "WPORT="
for /f "usebackq tokens=1,* delims==" %%a in ("server\.env") do if /i "%%a"=="WEB_PORT" set "WPORT=%%b"
set "WPORT=%WPORT: =%"
if defined WPORT (title Tomori Web [%WPORT%]) else (title Tomori Web)

pushd server
call npm start
popd
goto :eof

:fail
echo.
echo ERROR: dependency installation failed.
pause
exit /b 1
