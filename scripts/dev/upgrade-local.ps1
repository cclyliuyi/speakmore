param(
  [string]$RepoRoot = (Split-Path -Parent (Split-Path -Parent $PSScriptRoot)),
  [string]$HomeDir = (Join-Path $env:USERPROFILE '.speakmore')
)

$ErrorActionPreference = 'Stop'

function Get-Sha256([string]$Path) {
  $sha = [Security.Cryptography.SHA256]::Create()
  $stream = [IO.File]::OpenRead($Path)
  try {
    $bytes = $sha.ComputeHash($stream)
    return ([BitConverter]::ToString($bytes)).Replace('-', '').ToUpperInvariant()
  } finally {
    $stream.Dispose()
    $sha.Dispose()
  }
}

$RepoRoot = [IO.Path]::GetFullPath($RepoRoot)
$HomeDir = [IO.Path]::GetFullPath($HomeDir)

$pkgPath = Join-Path $RepoRoot 'package.json'
if (-not (Test-Path -LiteralPath $pkgPath)) {
  throw "找不到 package.json：$pkgPath"
}
$version = [string](Get-Content -Raw -Encoding UTF8 -LiteralPath $pkgPath | ConvertFrom-Json).version
$commit = (& git -C $RepoRoot rev-parse --short=8 HEAD).Trim()
if ($LASTEXITCODE -ne 0 -or $commit -notmatch '^[0-9a-f]{8}$') {
  throw "无法获取仓库 8 位 commit hash：$commit"
}

$targetName = "$version-$commit"
$versionsDir = Join-Path $HomeDir 'versions'
$currentFile = Join-Path $HomeDir 'current'
$cmd = Join-Path $HomeDir 'bin\speakmore.cmd'
$newDir = Join-Path $versionsDir $targetName

if (-not (Test-Path -LiteralPath $versionsDir)) {
  throw "未找到本机 SpeakMore 安装目录：$versionsDir"
}

$oldName = ''
if (Test-Path -LiteralPath $currentFile) {
  $oldName = [IO.File]::ReadAllText($currentFile).Trim()
}
if (-not $oldName -or -not (Test-Path -LiteralPath (Join-Path $versionsDir $oldName))) {
  $latestExisting = Get-ChildItem -LiteralPath $versionsDir -Directory | Where-Object { $_.Name -ne $targetName } | Sort-Object LastWriteTime -Descending | Select-Object -First 1
  if (-not $latestExisting) {
    throw "在 $versionsDir 下找不到可用的现有运行环境（runtime / node_modules）"
  }
  $oldName = $latestExisting.Name
}
$oldDir = Join-Path $versionsDir $oldName

# 1. 记录用户敏感配置与词库文件的升级前 SHA-256
$protectedFiles = @()
foreach ($name in @('settings.json', 'vocabulary.json')) {
  $p = Join-Path $HomeDir $name
  if (Test-Path -LiteralPath $p) { $protectedFiles += $p }
}
Get-ChildItem -LiteralPath $HomeDir -Filter '*-key.bin' -File -ErrorAction SilentlyContinue | ForEach-Object {
  $protectedFiles += $_.FullName
}
$beforeHashes = @{}
foreach ($p in $protectedFiles) {
  $beforeHashes[$p] = Get-Sha256 $p
}

Write-Host "==> 本机升级准备：$oldName -> $targetName"
Write-Host "    已锁定 $($beforeHashes.Count) 个用户文件哈希校验"

# 2. 若目标版本目录已存在（或与当前相同），先停服务并做可回退拷贝
if (Test-Path -LiteralPath $cmd) {
  & $cmd stop | Out-Null
  Start-Sleep -Milliseconds 1200
}

$tempRuntime = $null
$sourceBase = $oldDir
if ($oldName -eq $targetName) {
  $tempRuntime = Join-Path ([IO.Path]::GetTempPath()) "speakmore-runtime-$commit"
  if (Test-Path -LiteralPath $tempRuntime) { Remove-Item -LiteralPath $tempRuntime -Recurse -Force }
  New-Item -ItemType Directory -Path "$tempRuntime\app" -Force | Out-Null
  Copy-Item -LiteralPath "$oldDir\runtime" -Destination "$tempRuntime\runtime" -Recurse -Force
  Copy-Item -LiteralPath "$oldDir\app\node_modules" -Destination "$tempRuntime\app\node_modules" -Recurse -Force
  if (Test-Path -LiteralPath "$oldDir\app\build") {
    Copy-Item -LiteralPath "$oldDir\app\build" -Destination "$tempRuntime\app\build" -Recurse -Force
  }
  $sourceBase = $tempRuntime
}

try {
  if (Test-Path -LiteralPath $newDir) {
    Remove-Item -LiteralPath $newDir -Recurse -Force
  }
  New-Item -ItemType Directory -Path "$newDir\app" -Force | Out-Null
  Copy-Item -LiteralPath "$sourceBase\runtime" -Destination "$newDir\runtime" -Recurse -Force
  Copy-Item -LiteralPath "$sourceBase\app\node_modules" -Destination "$newDir\app\node_modules" -Recurse -Force
  if (Test-Path -LiteralPath "$sourceBase\app\build") {
    Copy-Item -LiteralPath "$sourceBase\app\build" -Destination "$newDir\app\build" -Recurse -Force
  }
} finally {
  if ($tempRuntime -and (Test-Path -LiteralPath $tempRuntime)) {
    Remove-Item -LiteralPath $tempRuntime -Recurse -Force -ErrorAction SilentlyContinue
  }
}

foreach ($dir in @('assets', 'bin', 'src')) {
  Copy-Item -LiteralPath (Join-Path $RepoRoot $dir) -Destination "$newDir\app\$dir" -Recurse -Force
}
foreach ($file in @('package.json', 'LICENSE', 'install.ps1')) {
  Copy-Item -LiteralPath (Join-Path $RepoRoot $file) -Destination "$newDir\app\$file" -Force
}

# 3. 通过官方 install.ps1 的受控本地树模式切换 current 与启动入口
$env:SPEAKMORE_INSTALL_FROM = $newDir
$env:SPEAKMORE_NO_START = '1'
try {
  & "$newDir\app\install.ps1"
} finally {
  $env:SPEAKMORE_INSTALL_FROM = $null
  $env:SPEAKMORE_NO_START = $null
}

# 4. 启动新版本并核对运行状态与文件完整性
& $cmd start
Start-Sleep -Seconds 2
$statusJson = (& $cmd status --json) -join "`n"
$statusObj = $statusJson | ConvertFrom-Json
if (-not $statusObj.running -or $statusObj.status.version -ne $version) {
  throw "升级后状态异常：running=$($statusObj.running), version=$($statusObj.status.version), expected=$version"
}

foreach ($p in $beforeHashes.Keys) {
  $after = Get-Sha256 $p
  if ($after -ne $beforeHashes[$p]) {
    throw "检测到用户文件哈希变化！$p : $($beforeHashes[$p]) -> $after"
  }
}

Write-Host "==> 升级成功并校验通过：SpeakMore $($statusObj.status.version) 运行中，用户配置与密钥零改动。" -ForegroundColor Green
