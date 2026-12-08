param()
# 5 并行子代理恢复 E2E：主会话派 5 子代理 → 等 m5-*.txt 标记（≥3 个写了 step1=至少 3 个子代理过第一步）→ kill → 重启 → 无人干预 → kick 点火父 → 核：
#  ①父被点火（日志 重启延续/本轮点火）②父请求进钩子取走全部子代理残留并注入 ③残留清空 ④父续跑行为
$ErrorActionPreference = 'Continue'
# Configurable: $env:E2E_DIR = <testkit>\reports\e2e (holds start-3082.mjs and the isolated home);
#               $env:E2E_RP  = directory of driver scripts and logs; $env:E2E_HOME = isolated home name.
$e2e = if ($env:E2E_DIR) { $env:E2E_DIR } else { Join-Path $env:USERPROFILE 'testkit\reports\e2e' }
$rp = if ($env:E2E_RP) { $env:E2E_RP } else { Join-Path $env:USERPROFILE 'testkit\reports\e2e-run' }
$home1 = if ($env:E2E_HOME) { $env:E2E_HOME } else { 'home-e2e' }
$ledger = "$e2e\$home1\state\api-master-pools-active-llm\active-llm"
$hostLog = "$e2e\host-3081.out.log"
$log = "$rp\multi5.log"
"=== 5 并行子代理恢复 E2E $(Get-Date -Format o) ===" | Out-File $log -Encoding utf8
function L($s) { $line = "[$(Get-Date -Format HH:mm:ss)] $s"; $line | Out-File -FilePath $log -Append -Encoding utf8; Write-Output $line }
function Kill-H([int]$procId) { Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue; Start-Sleep -Seconds 3 }
function Start-H { Start-Process node -ArgumentList 'start-3082.mjs' -WorkingDirectory $e2e -WindowStyle Hidden | Out-Null; $dl = (Get-Date).AddSeconds(70); while ((Get-Date) -lt $dl) { Start-Sleep 3; $l = netstat -ano | Select-String ':3082.*LISTENING'; if ($l) { $tl = Select-String -Path $hostLog -Pattern 'token=([A-Za-z0-9_-]{8,})' | Select-Object -Last 1; if ($tl) { return @{ pid = [int](($l.Line.Trim() -split '\s+')[-1]); token = $tl.Matches[0].Groups[1].Value } } } }; return $null }
$l = netstat -ano | Select-String ':3082.*LISTENING'; if ($l) { Stop-Process -Id (($l.Line.Trim() -split '\s+')[-1]) -Force -ErrorAction SilentlyContinue; Start-Sleep 2 }
Remove-Item $hostLog -Force -ErrorAction SilentlyContinue
if (Test-Path $ledger) { Get-ChildItem $ledger -File | ForEach-Object { Remove-Item $_.FullName -Force -ErrorAction SilentlyContinue } }
foreach ($n in 1..5) { Remove-Item "$rp\m5-$n.txt" -Force -ErrorAction SilentlyContinue }
$h = Start-H; if (-not $h) { L "启动失败"; exit 1 }; L "宿主 UP pid=$($h.pid)"
$o = & node "$rp\multi5-drive.mjs" $h.token create 2>&1 | Out-String
$sid = (($o -split "`n") | Where-Object { $_ -match '^SID ' } | Select-Object -First 1) -replace '^SID ', ''; $sid = $sid.Trim(); L "主会话 sid=$sid"
# 等 ≥3 个子代理写完 step1（标记文件）且台账有多条残留（子代理 llm 残留）
$killed = $false
for ($i = 1; $i -le 240; $i++) {
  Start-Sleep -Seconds 1
  $marks = @(1..5 | Where-Object { Test-Path "$rp\m5-$_.txt" }).Count
  $ledgerN = @(Get-ChildItem $ledger -Filter *.json -ErrorAction SilentlyContinue).Count
  if ($i % 20 -eq 0) { L "T+${i}s 标记=$marks 台账=$ledgerN" }
  if ($marks -ge 3 -and $ledgerN -ge 3) { Start-Sleep -Seconds 2; L "T+${i}s 标记=$marks 台账=$ledgerN → kill"; Kill-H $h.pid; $killed = $true; break }
}
if (-not $killed) { L "未到 3 标记（子代理没跑起来）"; Kill-H $h.pid; exit 1 }
$res = @(Get-ChildItem $ledger -Filter *.json); L "kill 后残留=$($res.Count)"
foreach ($r in $res) { $t = [System.IO.File]::ReadAllText($r.FullName); L "  " + $r.Name + " pid=" + [regex]::Match($t, '"pid":(\d+)').Groups[1].Value + " sid=" + [regex]::Match($t, '"sessionId":"(session-[0-9a-f]{8})').Groups[1].Value + " parent=" + [regex]::Match($t, '"parentSession":"(session-[0-9a-f]{8})').Groups[1].Value }
$h2 = Start-H; if (-not $h2) { L "重启失败"; exit 1 }; L "重启 UP pid=$($h2.pid)（无人干预）"
Start-Sleep -Seconds 15
L "--- kick 触发与注入 ---"
$t = [System.IO.File]::ReadAllText($hostLog, [System.Text.Encoding]::UTF8)
foreach ($kw in @('重启延续', '本轮点火', '钩子层注入恢复提示')) { $m = [regex]::Matches($t, [regex]::Escape($kw)); L "  '$kw' ×" + $m.Count }
L "--- 注入的残留条数（钩子层注入行） ---"
($t -split "`n" | Where-Object { $_ -match '钩子层注入恢复提示' } | Select-Object -Last 2) | ForEach-Object { L "  " + $_.Substring(0, [Math]::Min(200, $_.Length)) }
L "残留=$(@(Get-ChildItem $ledger -Filter *.json -ErrorAction SilentlyContinue).Count)（kick 只点火不删；子代理残留由父续跑请求的钩子取走——父续跑后应清）"
Kill-H $h2.pid; L "=== 完成 ==="
