@echo off
rem 以管理员身份运行同目录的 install-guardian.ps1，窗口保持打开以便看到结果
powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process -FilePath powershell.exe -Verb RunAs -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File','\"%~dp0install-guardian.ps1\"'"
