# Para o Promoliza: desativa a tarefa agendada (senão a vigia de 5 min a religa),
# encerra a tarefa e o processo do Node. Para ligar de novo: scripts\windows\ligar.ps1
Disable-ScheduledTask -TaskName 'Promoliza' -ErrorAction SilentlyContinue | Out-Null
if ((Get-ScheduledTask -TaskName 'Promoliza' -ErrorAction SilentlyContinue).State -ne 'Disabled') {
    Write-Warning 'Nao consegui desativar a tarefa Promoliza: a vigia pode religar o bot em ate 5 min.'
}
Stop-ScheduledTask -TaskName 'Promoliza' -ErrorAction SilentlyContinue
Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
    Where-Object { $_.CommandLine -like '*dist/index.js*' -or $_.CommandLine -like '*dist\index.js*' } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" |
    Where-Object { $_.CommandLine -like '*Promoliza*iniciar.ps1*' } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
Write-Host 'Promoliza parado.'
