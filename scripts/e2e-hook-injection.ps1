param()
# 钩子层注入 E2E：3082 起宿主 → 主会话发长输出 → 在飞时 kill → 重启 → 同会话发「继续」→ 核：
#   ①会话事件里无 role=user 的 [api-master 恢复] 消息（不再手动发消息）
#   ②assistant 回应体现知道被中断（提到中断/继续/核实）
#   ③active-llm 残留已删 ④recover-log 不再新增（主动扫描已删）
$ErrorActionPreference = 'Continue'
# Configurable: $env:E2E_DIR = <testkit>\reports\e2e (holds start-3082.mjs and the isolated home);
#               $env:E2E_RP  = directory of driver scripts and logs; $env:E2E_HOME = isolated home name.
$e2e = if ($env:E2E_DIR) { $env:E2E_DIR } else { Join-Path $env:USERPROFILE 'testkit\reports\e2e' }
$rp = if ($env:E2E_RP) { $env:E2E_RP } else { Join-Path $env:USERPROFILE 'testkit\reports\e2e-run' }
$home1 = if ($env:E2E_HOME) { $env:E2E_HOME } else { 'home-e2e' }
$ledger = "$e2e\$home1\state\api-master-pools-active-llm\active-llm"
$hostLog = "$e2e\host-3081.out.log"
$log = "$rp\inje2e.log"
"=== 钩子层注入 E2E $(Get-Date -Format o) ===" | Out-File $log -Encoding utf8
function L($s) { $line = "[$(Get-Date -Format HH:mm:ss)] $s"; $line | Out-File -FilePath $log -Append -Encoding utf8; Write-Output $line }
function Kill-H([int]$procId) { Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue; Start-Sleep -Seconds 3 }
function Start-H { Start-Process node -ArgumentList 'start-3082.mjs' -WorkingDirectory $e2e -WindowStyle Hidden | Out-Null; $dl = (Get-Date).AddSeconds(70); while ((Get-Date) -lt $dl) { Start-Sleep 3; $l = netstat -ano | Select-String ':3082.*LISTENING'; if ($l) { $tl = Select-String -Path $hostLog -Pattern 'token=([A-Za-z0-9_-]{8,})' | Select-Object -Last 1; if ($tl) { return @{ pid = [int](($l.Line.Trim() -split '\s+')[-1]); token = $tl.Matches[0].Groups[1].Value } } } }; return $null }
$l = netstat -ano | Select-String ':3082.*LISTENING'; if ($l) { Stop-Process -Id (($l.Line.Trim() -split '\s+')[-1]) -Force -ErrorAction SilentlyContinue; Start-Sleep 2 }
if (Test-Path $ledger) { Get-ChildItem $ledger -File | ForEach-Object { Remove-Item $_.FullName -Force -ErrorAction SilentlyContinue } }
$h = Start-H; if (-not $h) { L "启动失败"; exit 1 }
L "宿主 UP pid=$($h.pid)"
# 建会话 + 发长输出
$o = & node "$rp\inj-drive.mjs" $h.token create 2>&1 | Out-String
$sid = (($o -split "`n") | Where-Object { $_ -match '^SID ' } | Select-Object -First 1) -replace '^SID ', ''
$sid = $sid.Trim()
L "会话 sid=$sid"
# 等在飞（llm 记录出现）
$killed = $false
for ($i = 1; $i -le 120; $i++) {
  Start-Sleep -Milliseconds 500
  $n = @(Get-ChildItem $ledger -Filter *.json -ErrorAction SilentlyContinue).Count
  if ($n -ge 1) { Start-Sleep -Seconds 4; $n2 = @(Get-ChildItem $ledger -Filter *.json -ErrorAction SilentlyContinue).Count; L "T+$([math]::Round($i*0.5,1))s 在飞=$n2 → kill"; Kill-H $h.pid; $killed = $true; break }
}
if (-not $killed) { L "未到在飞"; Kill-H $h.pid; exit 1 }
$res = @(Get-ChildItem $ledger -Filter *.json)
L "kill 后残留=$($res.Count)"
$h2 = Start-H; if (-not $h2) { L "重启失败"; exit 1 }
L "重启 UP pid=$($h2.pid)"
Start-Sleep -Seconds 8
L "重启后 8s：残留=$(@(Get-ChildItem $ledger -Filter *.json -ErrorAction SilentlyContinue).Count)（钩子层注入=请求来才取，此时应仍为 kill 后数）"
# 同会话发「继续」
$out = & node "$rp\inj-drive.mjs" $h2.token continue $sid 2>&1 | Out-String
($out -split "`n" | Where-Object { $_.Trim() }) | ForEach-Object { L "  $($_.Trim())" }
Start-Sleep -Seconds 3
L "续跑后残留=$(@(Get-ChildItem $ledger -Filter *.json -ErrorAction SilentlyContinue).Count)（应 0=取走即删）"
$rlog = "$e2e\$home1\state\api-master-pools-active-llm\recover-log.jsonl"
$before = if (Test-Path $rlog) { @(Get-Content $rlog).Count } else { 0 }; L "recover-log 行数=$before（本次不应新增；旧行是历史）"
# 核会话事件：无 user 角色的恢复消息；assistant 文本
$ev = & node "$rp\r3-lastturn.mjs" $h2.token $sid 2>&1 | Out-String
($ev -split "`n" | Where-Object { $_ -match 'user/message|assistant/text|api-master 恢复' } | Select-Object -Last 6) | ForEach-Object { L "  " + $_.Trim().Substring(0, [Math]::Min(300, $_.Trim().Length)) }
Kill-H $h2.pid
L "=== 完成 ==="
