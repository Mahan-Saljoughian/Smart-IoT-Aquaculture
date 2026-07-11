# Drives the full API flow through the gateway (PowerShell).
# Usage:  ./scripts/demo-api.ps1
$ErrorActionPreference = 'Stop'
$base = 'http://localhost:3000'
$farm = 'farm_1'

Write-Host '== 1. Login (manager) ==' -ForegroundColor Cyan
$login = Invoke-RestMethod -Uri "$base/api/auth/login" -Method Post -ContentType 'application/json' `
    -Body (@{ username = 'manager'; password = 'manager123' } | ConvertTo-Json)
$token = $login.token
Write-Host "role=$($login.role) token=$($token.Substring(0,20))..."
$auth = @{ Authorization = "Bearer $token" }

Write-Host "`n== 2. Current thresholds ==" -ForegroundColor Cyan
Invoke-RestMethod -Uri "$base/api/config/thresholds/$farm" -Headers $auth | ConvertTo-Json

Write-Host "`n== 3. Update min_do -> 6.0 (pushes config to Fog) ==" -ForegroundColor Cyan
Invoke-RestMethod -Uri "$base/api/config/thresholds/$farm" -Method Put -Headers $auth `
    -ContentType 'application/json' -Body (@{ min_do = 6.0 } | ConvertTo-Json) | ConvertTo-Json

Write-Host "`n== 4. Dashboard overview (latest per pond) ==" -ForegroundColor Cyan
Invoke-RestMethod -Uri "$base/api/dashboard/overview" -Headers $auth | ConvertTo-Json -Depth 5

Write-Host "`n== 5. P-01 telemetry, last 6h ==" -ForegroundColor Cyan
$series = Invoke-RestMethod -Uri "$base/api/dashboard/ponds/P-01/telemetry?range=6h" -Headers $auth
Write-Host "do points: $($series.series.do_mg_l.Count), temp points: $($series.series.temp_c.Count)"

Write-Host "`n== 6. Rejected without token (expect 401) ==" -ForegroundColor Cyan
try { Invoke-RestMethod -Uri "$base/api/dashboard/overview" | Out-Null }
catch { Write-Host "got expected: $($_.Exception.Response.StatusCode.value__)" }
