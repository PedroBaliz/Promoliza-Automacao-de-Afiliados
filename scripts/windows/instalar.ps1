# Registra a tarefa agendada "Promoliza": roda iniciar.ps1 1 minuto após o logon,
# com a janela escondida e sem limite de tempo. Não precisa de administrador.
# Rode de novo para atualizar a tarefa (por exemplo, se mover a pasta do projeto).
# Opcional: -SemSuspensao impede o Windows de suspender/hibernar com o carregador ligado.

param([switch]$SemSuspensao)

$script = Join-Path $PSScriptRoot 'iniciar.ps1'
$acao = New-ScheduledTaskAction -Execute 'powershell.exe' `
    -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$script`""
$gatilho = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
$gatilho.Delay = 'PT1M'
$config = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
    -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -StartWhenAvailable

Register-ScheduledTask -TaskName 'Promoliza' -Force -Action $acao -Trigger $gatilho -Settings $config `
    -Description 'Bot Promoliza (Node, sem Docker). Parar: scripts\windows\parar.ps1' | Out-Null
Write-Host "Tarefa 'Promoliza' registrada. Para iniciar agora: Start-ScheduledTask Promoliza"

if ($SemSuspensao) {
    powercfg /change standby-timeout-ac 0
    powercfg /change hibernate-timeout-ac 0
    Write-Host 'Suspensao e hibernacao desligadas com o carregador ligado.'
}
