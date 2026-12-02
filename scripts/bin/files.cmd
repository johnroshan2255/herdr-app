@echo off
rem Opens files and folders in Herdr from this terminal: files [path ...]; no paths asks with a picker.
"%~dp0herdr-app.exe" files %*
