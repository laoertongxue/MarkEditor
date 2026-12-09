# 打包 Windows NSIS 安装包。
#
# 为什么不用 `npx tauri build --bundles nsis` 直接出包：
# Windows Defender 会把 Tauri 的 NSIS 插件 nsis_tauri_utils.dll 误判成
# Trojan:Win32/Wacatac.H!ml 并当场隔离（每次解压都被杀），makensis 找不到插件
# 就在 "pages\reinstall.nsh" 上报 "Plugin not found" 中断。
# 这里把模板里仅有的 3 类插件调用换成 NSIS 自带能力，装完就不依赖那个插件了。
# 原因就是上面这段（Defender 误报 Tauri 的 NSIS 插件）。
#
# 用法： powershell -ExecutionPolicy Bypass -File scripts\build-nsis.ps1
$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $PSScriptRoot
$srcTauri = Join-Path $root 'src-tauri'
$nsisWork = Join-Path $srcTauri 'target\release\nsis\x64'
$bundleDir = Join-Path $srcTauri 'target\release\bundle\nsis'
$utf8 = [Text.UTF8Encoding]::new($false)

function Assert-True($cond, $msg) {
  if (-not $cond) { throw "断言失败：$msg" }
}

# 按正则替换并断言命中处数（命中数不对说明模板变了，必须停下来而不是默默产出坏包）
function Replace-Checked([string]$file, [string]$pattern, [scriptblock]$make, [int]$expect, [string]$label) {
  $text = [IO.File]::ReadAllText($file, $utf8)
  $rx = [regex]::new($pattern, 'Multiline')
  $hits = $rx.Matches($text).Count
  Assert-True ($hits -eq $expect) "$label：期望替换 $expect 处，实际 $hits 处（$file）"
  $evaluator = [System.Text.RegularExpressions.MatchEvaluator]$make
  [IO.File]::WriteAllText($file, $rx.Replace($text, $evaluator), $utf8)
  Write-Host "  [patch] $label x$hits"
}

# 1) 先让 tauri 生成安装包模板（这一步必然在 makensis 阶段失败，模板已经就位）
Write-Host '[1/4] tauri build --bundles nsis（生成模板，makensis 阶段预期失败）'
# 正在运行的实例会锁住 target\release\Mo.exe，cargo 覆写会报 "拒绝访问 (os error 5)"。
# 这里只报告不自动杀——应用可能有未保存的编辑。
$running = @(Get-Process Mo -ErrorAction SilentlyContinue)
if ($running.Count -gt 0) {
  throw "墨 / Mo 正在运行（pid: $($running.Id -join ', ')），会锁住 exe 导致编译失败。请先关闭它再打包。"
}
$buildLog = Join-Path $env:TEMP 'md_tauri_build.log'
Push-Location $root
# 原生命令的 stderr 在 ErrorActionPreference=Stop 下会被 PowerShell 变成终止性错误，
# 这里整条重定向到文件再取退出码。
$ErrorActionPreference = 'Continue'
& npx.cmd tauri build --bundles nsis *> $buildLog
$tauriExit = $LASTEXITCODE
$ErrorActionPreference = 'Stop'
Pop-Location
Get-Content $buildLog -Tail 4 | ForEach-Object { Write-Host "  | $_" }
Assert-True (Test-Path (Join-Path $nsisWork 'installer.nsi')) 'tauri 没有生成 NSIS 模板'
Write-Host "  tauri 退出码 $tauriExit（预期非 0：插件被 Defender 隔离）"

# 2) 去插件化
Write-Host '[2/4] 替换插件调用'
$installerNsi = Join-Path $nsisWork 'installer.nsi'
$reinstallNsh = Join-Path $nsisWork 'pages\reinstall.nsh'
$processNsh = Join-Path $nsisWork 'process.nsh'

# 2a) 版本比较：插件 SemverCompare 返回 -1/0/1，NSIS VersionCompare 返回 0/1/2，
#     2 表示"对方更新"，这里映射回 -1，模板的判断分支才对得上。
$verPattern = '(?m)^([ \t]*)nsis_tauri_utils::SemverCompare "\$\{VERSION\}" \$ExistingVersion\r?\n[ \t]*Pop \$VersionCompareResult'
Replace-Checked $installerNsi $verPattern {
  param($m)
  $i = $m.Groups[1].Value
  $i + '!insertmacro VersionCompareCall "${VERSION}" $ExistingVersion $VersionCompareResult' + "`r`n" +
  $i + 'StrCmp $VersionCompareResult 2 0 +2' + "`r`n" +
  $i + 'StrCpy $VersionCompareResult -1'
} 1 'installer.nsi 版本比较'
Replace-Checked $reinstallNsh $verPattern {
  param($m)
  $i = $m.Groups[1].Value
  $i + '!insertmacro VersionCompareCall "${VERSION}" $ExistingVersion $VersionCompareResult' + "`r`n" +
  $i + 'StrCmp $VersionCompareResult 2 0 +2' + "`r`n" +
  $i + 'StrCpy $VersionCompareResult -1'
} 1 'reinstall.nsh 版本比较'

# 2b) 安装后启动应用：插件 RunAsUser 用 ShellExecuteEx 起进程，
#     NSIS 自带 ExecShell "open" 同样是异步的，且当前是每用户安装（不升权）。
Replace-Checked $installerNsi ([regex]::Escape('nsis_tauri_utils::RunAsUser "$INSTDIR\${MAINBINARYNAME}.exe" ""')) {
  param($m) 'ExecShell "open" "$INSTDIR\${MAINBINARYNAME}.exe"'
} 1 'installer.nsi 启动应用(完成页)'
Replace-Checked $installerNsi ([regex]::Escape('nsis_tauri_utils::RunAsUser "$INSTDIR\${MAINBINARYNAME}.exe" "$LaunchArgs"')) {
  param($m) 'ExecShell "open" "$INSTDIR\${MAINBINARYNAME}.exe" "$LaunchArgs"'
} 1 'installer.nsi 启动应用(静默 /R)'

# 2c) 消息里的 {{product_name}} 占位符：插件 StrReplace → WordFunc 的 WordReplaceCall（-1 = 全部替换）
$strPattern = '(?m)^([ \t]*)nsis_tauri_utils::StrReplace "(\$\(\w+\))" "\{\{product_name\}\}" "\$\{productName\}"\r?\n[ \t]*Pop (\$\w+)'
Replace-Checked $processNsh $strPattern {
  param($m)
  $m.Groups[1].Value + '!insertmacro WordReplaceCall ' + $m.Groups[2].Value +
  ' "{{product_name}}" "${productName}" -1 ' + $m.Groups[3].Value
} 4 'process.nsh 占位符替换'

# 2d) 去掉 !addplugindir：脚本已经不用任何 tauri 插件了，
#     留着只会让 makensis 去扫那个被 Defender 盯上的目录（实测会被连坐杀掉，访问冲突）。
Replace-Checked $installerNsi '(?m)^!addplugindir .*\r?\n' {
  param($m) ''
} 2 'installer.nsi 移除 addplugindir'

# 3) 编译
Write-Host '[3/4] makensis'
$makensis = Get-ChildItem (Join-Path $env:LOCALAPPDATA 'tauri') -Recurse -Filter 'makensis.exe' -ErrorAction SilentlyContinue |
  Where-Object { $_.FullName -match '\\NSIS[^\\]*\\makensis\.exe$' } |
  Sort-Object FullName | Select-Object -Last 1
Assert-True ($null -ne $makensis) '找不到 makensis.exe（先跑一次 tauri build 让它下载 NSIS）'
$errFile = Join-Path $env:TEMP 'md_nsis_err.txt'
$outFile = Join-Path $env:TEMP 'md_nsis_out.txt'
$out = Join-Path $nsisWork 'nsis-output.exe'
# Defender 实时扫描偶尔会把 makensis 一起终止（访问冲突且无输出），重试几次即可。
$exit = -1
for ($attempt = 1; $attempt -le 3; $attempt++) {
  $p = Start-Process -FilePath $makensis.FullName -ArgumentList '-V2', 'installer.nsi' -WorkingDirectory $nsisWork -Wait -PassThru -NoNewWindow -RedirectStandardOutput $outFile -RedirectStandardError $errFile
  $exit = $p.ExitCode
  if ($exit -eq 0) { break }
  Write-Host "  makensis 第 $attempt 次失败（退出码 $exit），3 秒后重试"
  Start-Sleep -Seconds 3
}
Assert-True ($exit -eq 0) "makensis 失败，退出码 $exit；日志：$errFile"
Assert-True (Test-Path $out) 'makensis 没有产出 nsis-output.exe'

# 4) 归位
Write-Host '[4/4] 输出安装包'
$version = (Get-Content (Join-Path $root 'package.json') -Raw | ConvertFrom-Json).version
$target = Join-Path $bundleDir "Mo_${version}_x64-setup.exe"
Copy-Item $out $target -Force
$fi = Get-Item $target
Assert-True ($fi.Length -gt 1MB) "安装包体积异常：$($fi.Length)"
Write-Host "完成：$target  ($([math]::Round($fi.Length / 1MB, 2)) MiB)"
