# Liga o Promoliza de novo depois de parar.ps1: reativa a tarefa agendada e a inicia.
Enable-ScheduledTask -TaskName 'Promoliza' | Out-Null
Start-ScheduledTask -TaskName 'Promoliza'
Write-Host 'Promoliza ligado.'
