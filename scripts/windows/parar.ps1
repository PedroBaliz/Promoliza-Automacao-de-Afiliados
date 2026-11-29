# Para o Promoliza: encerra a tarefa agendada e o processo do Node.
Stop-ScheduledTask -TaskName 'Promoliza' -ErrorAction SilentlyContinue
Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
    Where-Object { $_.CommandLine -like '*dist/index.js*' -or $_.CommandLine -like '*dist\index.js*' } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" |
    Where-Object { $_.CommandLine -like '*Promoliza*iniciar.ps1*' } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
Write-Host 'Promoliza parado.'
