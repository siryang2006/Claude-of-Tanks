@echo off
chcp 65001 >nul
cd /d "%~dp0"

REM ---------------------------------------------------------------------------
REM Local machine note (Lenovo Legion 21J8, hybrid graphics):
REM   Intel Iris Xe (integrated) + NVIDIA RTX 4060 Laptop (dedicated).
REM   Edge renders WebGL on the INTEGRATED GPU by default, which makes the
REM   game stutter. The block right before "Launching browser" below pins Edge
REM   to the dedicated GPU via the Windows per-app GPU preference
REM   (GpuPreference=2 = high performance). It is idempotent and safe to re-run.
REM   Undo: delete the msedge.exe entry under
REM     HKCU\Software\Microsoft\DirectX\UserGpuPreferences
REM ---------------------------------------------------------------------------

echo ========================================
echo   Claude of Tanks - Production Launcher
echo ========================================
echo.
echo [1/2] Building production bundle...
echo.

set VITE_PUBLIC_BUILD=1
call npx vite build
if %ERRORLEVEL% neq 0 (
    echo.
    echo [ERROR] vite build failed with code %ERRORLEVEL%
    pause
    exit /b %ERRORLEVEL%
)

echo   Running post-build scripts...
call node tools/generate-localized-pages.mjs || (echo. & echo [ERROR] generate-localized-pages failed & pause & exit /b 1)
call node tools/strip-nc-assets.mjs || (echo. & echo [ERROR] strip-nc-assets failed & pause & exit /b 1)
call node tools/asset-provenance.mjs --write=dist/asset-provenance.json || (echo. & echo [ERROR] asset-provenance failed & pause & exit /b 1)

echo.
echo [2/2] Starting HTTP/2 server...
echo.
echo   TLS cert for localhost will be generated on first run (requires OpenSSL).
echo.

set PORT=4173

REM Check for OpenSSL (needed for localhost TLS cert)
where openssl >nul 2>&1
if %ERRORLEVEL% neq 0 (
    if exist "C:\Program Files\Git\usr\bin\openssl.exe" (
        set "PATH=C:\Program Files\Git\usr\bin;%PATH%"
    ) else if exist "C:\Program Files\Git\mingw64\bin\openssl.exe" (
        set "PATH=C:\Program Files\Git\mingw64\bin;%PATH%"
    ) else (
        echo   [WARNING] OpenSSL not found — please install Git for Windows ^(https://git-scm.com^)
        echo              Falling back to HTTP/1.1 mode ^(slower^)
        echo.
    )
)

start "Claude of Tanks" cmd /c node tools/serveHttp2.mjs %PORT%

echo   Waiting for server to be ready...
timeout /t 4 /nobreak >nul

echo   Pinning Edge to the dedicated (NVIDIA) GPU...
reg add "HKCU\Software\Microsoft\DirectX\UserGpuPreferences" /v "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe" /t REG_SZ /d "GpuPreference=2;" /f >nul 2>&1

echo   Launching browser in fullscreen...
start msedge --start-fullscreen --new-window "https://localhost:%PORT%/"

echo.
echo ========================================
echo   Game is running!
echo   Press F11 to toggle fullscreen
echo   Press Alt+F4 to close the game window
echo   Close this terminal to stop the server
echo ========================================
echo.
pause