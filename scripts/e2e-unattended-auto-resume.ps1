param()
# 底线一验收：无人值守自动续跑。3082 起宿主 → 主会话发长任务→在飞 kill → 重启 → 无人干预 → 核点火触发续跑
$ErrorActionPreference = 'Continue'
# Configurable: $env:E2E_DIR = <testkit>\reports\e2e (holds start-3082.mjs and the isolated home);
#               $env:E2E_RP  = directory of driver scripts and logs; $env:E2E_HOME = isolated home name.
$e2e = if ($env:E2E_DIR) { $env:E2E_DIR } else { Join-Path $env:USERPROFILE 'testkit\reports\e2e' }
$rp = if ($env:E2E_RP) { $env:E2E_RP } else { Join-Path $env:USERPROFILE 'testkit\reports\e2e-run' }
$home1 = if ($env:E2E_HOME) { $env:E2E_HOME } else { 'home-e2e' }
$ledger = "$e2e\$home1\state\api-master-pools-active-llm\active-llm"
$hostLog = "$e2e\host-3081.out.log"
$log = "$rp\unending-e2e.log"
"=== 无人值守自动续跑 E2E $(Get-Date -Format o) ===" | Out-File $log -Encoding utf8
function L($s) { $line = "[$(Get-Date -Format HH:mm:ss)] $s"; $line | Out-File -FilePath $log -Append -Encoding utf8; Write-Output $line }
function Kill-H([int]$procId) { Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue; Start-Sleep -Seconds 3 }
function Start-H { Start-Process node -ArgumentList 'start-3082.mjs' -WorkingDirectory $e2e -WindowStyle Hidden | Out-Null; $dl = (Get-Date).AddSeconds(70); while ((Get-Date) -lt $dl) { Start-Sleep 3; $l = netstat -ano | Select-String ':3082.*LISTENING'; if ($l) { $tl = Select-String -Path $hostLog -Pattern 'token=([A-Za-z0-9_-]{8,})' | Select-Object -Last 1; if ($tl) { return @{ pid = [int](($l.Line.Trim() -split '\s+')[-1]); token = $tl.Matches[0].Groups[1].Value } } } }; return $null }
$l = netstat -ano | Select-String ':3082.*LISTENING'; if ($l) { Stop-Process -Id (($l.Line.Trim() -split '\s+')[-1]) -Force -ErrorAction SilentlyContinue; Start-Sleep 2 }
if (Test-Path $ledger) { Get-ChildItem $ledger -File | ForEach-Object { Remove-Item $_.FullName -Force -ErrorAction SilentlyContinue } }
$h = Start-H; if (-not $h) { L "启动失败"; exit 1 }; L "宿主 UP pid=$($h.pid)"
$o = & node "$rp\inj-drive.mjs" $h.token create 2>&1 | Out-String
$sid = (($o -split "`n") | Where-Object { $_ -match '^SID ' } | Select-Object -First 1) -replace '^SID ', ''; $sid = $sid.Trim(); L "会话 sid=$sid"
$killed = $false
for ($i = 1; $i -le 60; $i++) { Start-Sleep -Milliseconds 500; if (@(Get-ChildItem $ledger -Filter *.json -ErrorAction SilentlyContinue).Count -ge 1) { Start-Sleep -Seconds 3; L "T+$([math]::Round($i*0.5))s 在飞→kill"; Kill-H $h.pid; $killed = $true; break } }
if (-not $killed) { L "未到在飞"; Kill-H $h.pid; exit 1 }
$res = @(Get-ChildItem $ledger -Filter *.json); L "kill 后残留=$($res.Count)"
$h2 = Start-H; if (-not $h2) { L "重启失败"; exit 1 }; L "重启 UP pid=$($h2.pid)"
# 无人干预等 12s（5s 延迟 + 处理）
Start-Sleep -Seconds 12
L "无人干预 12s 后：残留=$(@(Get-ChildItem $ledger -Filter *.json -ErrorAction SilentlyContinue).Count)（应 0=点火续跑取走）"
# 核会话被点火续跑：新 turn/end + 触点
& node "$rp\r3-lastturn.mjs" $h2.token $sid 2>&1 | Select-String -Pattern 'user/message|assistant/text|LAST_TURN' | ForEach-Object { L "  " + $_.Trim().Substring(0, [Math]::Min(200, $_.Trim().Length)) }
# 宿主日志点火行
Get-Content $hostLog -ErrorAction SilentlyContinue | Where-Object { $_ -match '重启延续|钩子层注入|api-master 恢复' } | Select-Object -Last 5 | ForEach-Object { L "LOG: " + $_.Substring(0, [Math]::Min(200, $_.Length)) }
Kill-H $h2.pid; L "=== 完成 ==="
