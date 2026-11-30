# test-isolated.ps1 — 隔离家目录跑本仓全部测试套件（合并 A 方案后：原 5 套 + adapter 4 套 + 核心 1 套）
# 用法：pwsh -NoProfile -File scripts/test-isolated.ps1
#
# 本机沙箱约束（2026-11-22 实测，沿用自 dsh-llm-pre-send/scripts/test-isolated.ps1）：
#   - node --test 会 spawn 子进程，沙箱下 EPERM，不可用 → 直跑 node <file>；
#   - 核心/壳套件直跑时即便全绿也可能不自然退出（有用例泄漏句柄）→ Start-Process + WaitForExit 超时杀进程，
#     凭 exit code / TAP 汇总判绿。
# 隔离手段（不写真家目录、不碰 3080 与现役 profile）：
#   - USERPROFILE/HOME 重定向到本仓库 .test-home/<时间戳>/（每次全新目录）；
#   - 清掉 DSH_HOME（宿主 shell 继承的变量会让 resolveProfileYml 解析到真实 ~/.dsh 下，fixture 分叉）；
#   - 清掉 LLM_PRE_SEND_* / API_MASTER_*（含旧名停用开关，测试态必须干净）。
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
Set-Location $root

foreach ($name in @('LLM_PRE_SEND_IMPL','LLM_PRE_SEND_TARGET','LLM_PRE_SEND_DISABLE','LLM_PRE_SEND_DEV','LLM_PRE_SEND_STATE_FILE','LLM_PRE_SEND_REGISTRY_FILE','LLM_PRE_SEND_LIMITS_FILE','API_MASTER_DISABLE','API_MASTER_DEV','API_MASTER_STATE_FILE','API_MASTER_REGISTRY_FILE','API_MASTER_LIMITS_FILE','API_MASTER_POOLS_FILE','DSH_HOME')) {
  Remove-Item "Env:$name" -ErrorAction SilentlyContinue
}

$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$testHome = Join-Path $root (Join-Path '.test-home' $stamp)
New-Item -ItemType Directory -Force -Path $testHome | Out-Null
$env:USERPROFILE = $testHome
$env:HOME = $testHome
Write-Host "隔离家目录: $testHome（跑完保留作取证，.gitignore 已排除）"

function Invoke-Suite {
  param([string]$Label, [string]$File, [int]$TimeoutSec)
  $out = Join-Path $testHome ("out-" + [IO.Path]::GetFileNameWithoutExtension($File) + ".log")
  $err = Join-Path $testHome ("err-" + [IO.Path]::GetFileNameWithoutExtension($File) + ".log")
  Write-Host "== $Label =="
  $p = Start-Process -FilePath 'node' -ArgumentList $File -WorkingDirectory $root `
        -RedirectStandardOutput $out -RedirectStandardError $err -PassThru -NoNewWindow
  if (-not $p.WaitForExit($TimeoutSec * 1000)) {
    Write-Host "  进程 $TimeoutSec 秒未自然退出（已知：直跑泄漏句柄），强制结束并以输出判绿"
    $p.Kill(); $p.WaitForExit()
  }
  $outText = Get-Content $out -Raw -ErrorAction SilentlyContinue
  $errText = Get-Content $err -Raw -ErrorAction SilentlyContinue
  $text = "$outText$errText"
  $pass = ([regex]::Matches($text, 'ℹ pass (\d+)') | Select-Object -Last 1).Groups[1].Value
  $fail = ([regex]::Matches($text, 'ℹ fail (\d+)') | Select-Object -Last 1).Groups[1].Value
  Write-Host ("  tests pass={0} fail={1} exit={2}" -f $pass, $fail, $p.ExitCode)
  if ($p.ExitCode -ne 0 -or ($fail -and $fail -ne '0') -or -not $pass -or $text -match '✖') {
    Write-Host '  判定: FAIL' -ForegroundColor Red; return 1
  }
  Write-Host '  判定: PASS' -ForegroundColor Green
  return 0
}

$suites = @(
  @('pool', 'tests/pool.test.mjs', 120),
  @('model-pool', 'tests/model-pool.test.mjs', 120),
  @('api', 'tests/api.test.mjs', 120),
  @('client', 'tests/client.test.mjs', 120),
  @('client-activation', 'tests/client-activation.test.mjs', 120),
  @('adapter/api-pool', 'tests/adapter/api-pool.test.mjs', 120),
  @('adapter/plugin-shell', 'tests/adapter/plugin-shell.test.mjs', 120),
  @('adapter/no-retry-append', 'tests/adapter/no-retry-append.test.mjs', 60),
  @('adapter/memory-guard', 'tests/adapter/memory-guard.test.mjs', 60),
  @('adapter/hook-core（核心，直跑不自然退出属已知）', 'tests/adapter/hook-core.test.mjs', 240)
)
$fail = 0
foreach ($s in $suites) { $fail += Invoke-Suite -Label $s[0] -File $s[1] -TimeoutSec $s[2] }

if ($fail -ne 0) { Write-Host 'RESULT: FAIL' -ForegroundColor Red; exit 1 }
Write-Host 'RESULT: ALL GREEN' -ForegroundColor Green
exit 0
