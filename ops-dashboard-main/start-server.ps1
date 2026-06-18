# Auto-restart server script
# Agar server crash ho toh 2 second baad automatically restart hoga

Write-Host "=== Ops Dashboard Auto-Restart Server ===" -ForegroundColor Cyan
Write-Host "Server crash hone pe automatic restart hoga." -ForegroundColor Yellow
Write-Host "Band karne ke liye Ctrl+C press karo." -ForegroundColor Yellow
Write-Host ""

$restartCount = 0

while ($true) {
    if ($restartCount -gt 0) {
        Write-Host ""
        Write-Host "[restart #$restartCount] Server band hua, 2 second mein restart ho raha hai..." -ForegroundColor Yellow
        Start-Sleep -Seconds 2
    }
    
    Write-Host "[$(Get-Date -Format 'HH:mm:ss')] Server start ho raha hai..." -ForegroundColor Green
    
    # Run server — yahan wait karein jab tak server band na ho
    node src/server.js
    
    $exitCode = $LASTEXITCODE
    $restartCount++
    
    Write-Host "[$(Get-Date -Format 'HH:mm:ss')] Server exit code: $exitCode" -ForegroundColor Red
}
