# HttpCat 업데이트: GitHub에서 최신 파일을 받아, 브라우저에 연결된 HttpCat 폴더와 이 폴더에 덮어쓴다.
param([string]$Url = "https://github.com/vmaooam/httpcat/archive/refs/heads/main.zip")

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
$root = $PSScriptRoot
$temp = Join-Path ([IO.Path]::GetTempPath()) ("httpcat-" + [Guid]::NewGuid())
$browsers = [ordered]@{
    "웨일" = "Naver/Naver Whale/User Data"
    "크롬" = "Google/Chrome/User Data"
    "엣지" = "Microsoft/Edge/User Data"
    "브레이브" = "BraveSoftware/Brave-Browser/User Data"
}

# HttpCat 폴더면 버전을, 아니면 아무것도 돌려주지 않는다.
function Read-Version($dir) {
    $file = Join-Path $dir "manifest.json"
    if (-not (Test-Path -LiteralPath $file)) { return }
    try { $m = Get-Content -LiteralPath $file -Raw -Encoding UTF8 | ConvertFrom-Json } catch { return }
    if ($m.name -eq "HttpCat") { $m.version }
}

# 폴더로 설치한 확장은 브라우저 프로필의 설정 파일에 전체 경로가 적혀 있다. 읽기만 한다.
# 이 파일은 커서 윈도우 기본 PowerShell의 ConvertFrom-Json이 실패할 수 있어 경로만 골라 읽는다.
function Find-Installed {
    foreach ($name in $browsers.Keys) {
        $base = Join-Path $env:LOCALAPPDATA $browsers[$name]
        if (-not (Test-Path -LiteralPath $base)) { continue }
        foreach ($userProfile in Get-ChildItem -LiteralPath $base -Directory) {
            foreach ($pref in "Secure Preferences", "Preferences") {
                $file = Join-Path $userProfile.FullName $pref
                if (-not (Test-Path -LiteralPath $file)) { continue }
                $text = Get-Content -LiteralPath $file -Raw -Encoding UTF8
                foreach ($m in [regex]::Matches($text, '"path"\s*:\s*"((?:[^"\\]|\\.)*)"')) {
                    try {
                        $path = [regex]::Unescape($m.Groups[1].Value)
                        if ([IO.Path]::IsPathRooted($path) -and (Read-Version $path)) {
                            [pscustomobject]@{ Browser = $name; Path = [IO.Path]::GetFullPath($path).TrimEnd("\", "/") }
                        }
                    } catch { }
                }
            }
        }
    }
}

try {
    $targets = [ordered]@{}
    foreach ($i in @(Find-Installed)) {
        if (-not $targets.Contains($i.Path)) { $targets[$i.Path] = @() }
        if ($targets[$i.Path] -notcontains $i.Browser) { $targets[$i.Path] += $i.Browser }
    }
    if ($targets.Count -eq 0) { Write-Host "브라우저에 연결된 HttpCat 폴더를 찾지 못해 이 폴더만 확인합니다." -ForegroundColor Yellow }
    if (-not $targets.Contains($root) -and (Read-Version $root)) { $targets[$root] = @() }
    if ($targets.Count -eq 0) { throw "HttpCat 폴더가 없습니다." }

    New-Item -ItemType Directory -Path $temp | Out-Null
    $zip = Join-Path $temp "httpcat.zip"
    Write-Host "최신 버전을 받는 중..."
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    Invoke-WebRequest -Uri $Url -OutFile $zip -UseBasicParsing
    Expand-Archive -LiteralPath $zip -DestinationPath $temp
    $src = Join-Path $temp "httpcat-main"
    $new = Read-Version $src
    if (-not $new) { throw "받은 파일이 올바르지 않습니다." }

    foreach ($dir in @($targets.Keys)) {
        $old = Read-Version $dir
        $use = if ($targets[$dir].Count) { ($targets[$dir] -join ", ") + "에 연결됨" } else { "브라우저에 연결되지 않은 폴더" }
        Write-Host ""
        Write-Host "$dir ($use)"
        if ($new -eq $old) {
            Write-Host "  이미 최신 버전입니다. ($old)"
            continue
        }
        # 확장은 manifest.json의 버전이 바뀌면 새로고침하므로 이 파일을 마지막에 덮어쓴다.
        Get-ChildItem -LiteralPath $src -Force | Where-Object { $_.Name -ne "manifest.json" } |
            Copy-Item -Destination $dir -Recurse -Force
        Copy-Item -LiteralPath (Join-Path $src "manifest.json") -Destination $dir -Force
        Write-Host "  업데이트했습니다: $old -> $new" -ForegroundColor Green
        if ([version]$old -lt [version]"1.4") {
            Write-Host "  예전 버전이라 이번 한 번은 브라우저의 확장 페이지에서 HttpCat 새로고침을 눌러 주세요." -ForegroundColor Yellow
        }
    }
} catch {
    Write-Host "업데이트하지 못했습니다: $($_.Exception.Message)" -ForegroundColor Red
} finally {
    if (Test-Path -LiteralPath $temp) { Remove-Item -LiteralPath $temp -Recurse -Force }
}
