@echo off
cd /d "%~dp0"
echo Starting Claude Gateway Proxy...
node server.mjs
pause
