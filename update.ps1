# HttpCat 업데이트: GitHub에서 최신 파일을 받아 이 폴더에 덮어쓴다.
param([string]$Url = "https://github.com/vmaooam/httpcat/archive/refs/heads/main.zip")

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
$root = $PSScriptRoot
$temp = Join-Path ([IO.Path]::GetTempPath()) ("httpcat-" + [Guid]::NewGuid())

function Read-Version($dir) {
    $m = Get-Content -LiteralPath (Join-Path $dir "manifest.json") -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($m.name -ne "HttpCat") { throw "HttpCat 폴더가 아닙니다: $dir" }
    $m.version
}

try {
    $old = Read-Version $root
    New-Item -ItemType Directory -Path $temp | Out-Null
    $zip = Join-Path $temp "httpcat.zip"

    Write-Host "최신 버전을 받는 중..."
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    Invoke-WebRequest -Uri $Url -OutFile $zip -UseBasicParsing
    Expand-Archive -LiteralPath $zip -DestinationPath $temp
    $src = Join-Path $temp "httpcat-main"
    $new = Read-Version $src

    if ($new -eq $old) {
        Write-Host "이미 최신 버전입니다. ($old)"
    } else {
        # 확장은 manifest.json의 버전이 바뀌면 새로고침하므로 이 파일을 마지막에 덮어쓴다.
        Get-ChildItem -LiteralPath $src -Force | Where-Object { $_.Name -ne "manifest.json" } |
            Copy-Item -Destination $root -Recurse -Force
        Copy-Item -LiteralPath (Join-Path $src "manifest.json") -Destination $root -Force
        Write-Host "업데이트했습니다: $old -> $new"
    }
} catch {
    Write-Host "업데이트하지 못했습니다: $($_.Exception.Message)" -ForegroundColor Red
} finally {
    if (Test-Path -LiteralPath $temp) { Remove-Item -LiteralPath $temp -Recurse -Force }
}
