@echo off
title ccmove
node "%~dp0ccmove.js" gui %*
if errorlevel 1 pause
