# Windows 一键打包脚本：生成可直接上传到 http://192.168.3.35:8080/ 的干净部署包（< 80MB）
# 自动排除 node_modules、.env、.rpa-*、exports、.git、私钥文件

$ErrorActionPreference = "Stop"
$ProjectRoot = Split-Path -Parent $PSScriptRoot
$OutDir = Join-Path $ProjectRoot "release"
$Stamp = Get-Date -Format "yyyyMMdd-HHmmss"
$StageDir = Join-Path $OutDir "shuyang-ecommerce-reconcile-stage"
$TarPath = Join-Path $OutDir "shuyang-ecommerce-reconcile-${Stamp}.tar.gz"

New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
if (Test-Path $StageDir) { Remove-Item -Recurse -Force $StageDir }
New-Item -ItemType Directory -Force -Path $StageDir | Out-Null

$ExcludeDirs = @(
  "node_modules", ".git", ".rpa-profile", ".rpa-downloads", ".rpa-debug",
  "exports", "release", "dist"
)
$ExcludeFiles = @(".env", "*.key", "*.pem", "*.p12", "*.pfx", "*.log", "*.xlsx", "*.csv")

robocopy $ProjectRoot $StageDir /E /XD $ExcludeDirs /XF $ExcludeFiles /NFL /NDL /NJH /NJS /NC /NS | Out-Null
if ($LASTEXITCODE -ge 8) {
  throw "robocopy 失败，退出码：$LASTEXITCODE"
}

# 再次安全校验：确保包内不含 .env / .key / .pem
$Forbidden = Get-ChildItem $StageDir -Recurse -File | Where-Object {
  $_.Name -eq ".env" -or $_.Extension -in @(".key", ".pem")
}
if ($Forbidden) {
  $Forbidden | ForEach-Object { Remove-Item -Force $_.FullName }
}

tar -czf $TarPath -C $StageDir .
Remove-Item -Recurse -Force $StageDir

$SizeMB = [math]::Round((Get-Item $TarPath).Length / 1MB, 2)
Write-Host "✔ 部署包已生成：$TarPath (${SizeMB} MB)" -ForegroundColor Green
