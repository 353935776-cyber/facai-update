@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0.."
echo ============================================================
echo  Upload xinghe-hotfix to GitHub (facai-update / main)
echo  Need a GitHub token with Contents: Read and Write on that repo.
echo  The token is NOT saved to disk and is cleared after this run.
echo ============================================================
echo.
set /p "TOK=Paste token here and press Enter: "
if "%TOK%"=="" (
  echo No token entered. Aborted.
  pause
  exit /b 1
)
set "GITHUB_TOKEN=%TOK%"
node tools\upload-hotfix-api.cjs
set "GITHUB_TOKEN="
set "TOK="
echo.
pause
