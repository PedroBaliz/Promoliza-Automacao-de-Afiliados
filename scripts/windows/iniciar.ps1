# Roda o Promoliza direto no Node, sem Docker, e reinicia se o processo cair.
# Iniciado pela tarefa agendada "Promoliza" (criada por instalar.ps1) no logon do Windows.
# Logs: .local\logs\promoliza.log (o anterior vira promoliza.old.log ao passar de 10 MB).

$ErrorActionPreference = 'Continue'
$raiz = Resolve-Path (Join-Path $PSScriptRoot '..\..')
Set-Location $raiz

$logs = Join-Path $raiz '.local\logs'
New-Item -ItemType Directory -Force $logs | Out-Null
$log = Join-Path $logs 'promoliza.log'

$env:NODE_ENV = 'production'
$env:TZ = 'America/Sao_Paulo'

$espera = 10
while ($true) {
    if ((Test-Path $log) -and (Get-Item $log).Length -gt 10MB) {
        Move-Item $log (Join-Path $logs 'promoliza.old.log') -Force
    }
    $inicio = Get-Date
    Add-Content $log "===== $(Get-Date -Format s) iniciando =====" -Encoding UTF8
    # O cmd grava a saída do Node como bytes (UTF-8); o redirecionamento do PowerShell 5 converteria para UTF-16.
    cmd /c "node dist\index.js >> `"$log`" 2>&1"
    Add-Content $log "===== $(Get-Date -Format s) saiu com codigo $LASTEXITCODE; reinicia em $espera s =====" -Encoding UTF8

    # Se rodou mais de 10 minutos, a queda foi isolada: volta a esperar pouco.
    if (((Get-Date) - $inicio).TotalMinutes -gt 10) { $espera = 10 }
    Start-Sleep -Seconds $espera
    $espera = [Math]::Min($espera * 2, 300)
}
