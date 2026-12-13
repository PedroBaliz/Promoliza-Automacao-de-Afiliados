# Registra a tarefa agendada "Promoliza": roda iniciar.ps1 1 minuto após o logon,
# sem janela e sem limite de tempo, e a religa em até 5 min se for encerrada de fora.
# Não precisa de administrador.
# O PowerShell roda dentro de "conhost.exe --headless": sem isso, no Windows 11 o
# console pode ser entregue ao Windows Terminal e fechar uma janela do terminal
# (ou mandar Ctrl+C nela) derruba o bot junto (código 0xC000013A).
# Rode de novo para atualizar a tarefa (por exemplo, se mover a pasta do projeto).
# Opcional: -SemSuspensao impede o Windows de suspender/hibernar com o carregador ligado.

param([switch]$SemSuspensao)

$script = Join-Path $PSScriptRoot 'iniciar.ps1'
$acao = New-ScheduledTaskAction -Execute 'conhost.exe' `
    -Argument "--headless powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$script`""
$gatilho = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
$gatilho.Delay = 'PT1M'
# Vigia: a cada 5 min o Windows tenta iniciar a tarefa. Se já está rodando, IgnoreNew descarta;
# se algo de fora a matou (ex.: instalador do Office fechando processos), ela volta sozinha.
# Por isso parar.ps1 DESATIVA a tarefa: só Stop-ScheduledTask seria desfeito em até 5 min.
$vigia = New-ScheduledTaskTrigger -Once -At (Get-Date).Date -RepetitionInterval (New-TimeSpan -Minutes 5)
$config = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
    -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -StartWhenAvailable `
    -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1)

Register-ScheduledTask -TaskName 'Promoliza' -Force -Action $acao -Trigger $gatilho, $vigia -Settings $config `
    -Description 'Bot Promoliza (Node, sem Docker). Parar: scripts\windows\parar.ps1' | Out-Null
Write-Host "Tarefa 'Promoliza' registrada. Para iniciar agora: Start-ScheduledTask Promoliza"

if ($SemSuspensao) {
    powercfg /change standby-timeout-ac 0
    powercfg /change hibernate-timeout-ac 0
    Write-Host 'Suspensao e hibernacao desligadas com o carregador ligado.'
}
