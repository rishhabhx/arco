# Install arco without Node: downloads the arco executable for this machine from the npm registry
# (package arcocode-win32-<arch>), checks it against the registry's checksum, and puts it in
# ~\.local\bin (or $env:ARCO_INSTALL_DIR). PATH isn't changed; the command to add it is printed.
#   irm https://cdn.jsdelivr.net/npm/arcocode/install.ps1 | iex
#   & ([scriptblock]::Create((irm https://cdn.jsdelivr.net/npm/arcocode/install.ps1))) next   (or a version)
param([string]$Version = "latest")
$ErrorActionPreference = "Stop"
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

$package = "arcocode"
$registry = if ($env:NPM_CONFIG_REGISTRY) { $env:NPM_CONFIG_REGISTRY.TrimEnd("/") } else { "https://registry.npmjs.org" }
$arch = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
$cpu = switch ($arch) { "AMD64" { "x64" } "ARM64" { "arm64" } default { throw "arco install: unsupported CPU $arch" } }
$pkg = "$package-win32-$cpu"

$meta = Invoke-RestMethod -UseBasicParsing "$registry/$pkg/$Version"
if (-not $meta.dist.tarball) { throw "arco install: $pkg $Version isn't in $registry" }
$tmp = Join-Path ([IO.Path]::GetTempPath()) ("arco-" + [Guid]::NewGuid())
New-Item -ItemType Directory $tmp | Out-Null
try {
  $tgz = Join-Path $tmp "pkg.tgz"
  Invoke-WebRequest -UseBasicParsing $meta.dist.tarball -OutFile $tgz
  $sha = [Security.Cryptography.SHA512]::Create()
  $actual = "sha512-" + [Convert]::ToBase64String($sha.ComputeHash([IO.File]::ReadAllBytes($tgz)))
  if ($actual -ne $meta.dist.integrity) { throw "arco install: the download doesn't match the registry's checksum" }
  # tar.exe ships with Windows 10 1803 and later.
  tar -xzf $tgz -C $tmp package/bin/arco.exe
  if ($LASTEXITCODE -ne 0) { throw "arco install: couldn't unpack $tgz" }

  $dir = if ($env:ARCO_INSTALL_DIR) { $env:ARCO_INSTALL_DIR } else { Join-Path $HOME ".local\bin" }
  New-Item -ItemType Directory -Force $dir | Out-Null
  $target = Join-Path $dir "arco.exe"
  # A running arco.exe (the daemon of an older install) can't be replaced, but it can be renamed aside.
  Get-ChildItem $dir -Filter "arco.exe.old.*" | ForEach-Object { Remove-Item $_.FullName -ErrorAction SilentlyContinue }
  if (Test-Path $target) {
    try { Remove-Item $target } catch { Rename-Item $target ("arco.exe.old." + [DateTimeOffset]::Now.ToUnixTimeMilliseconds()) }
  }
  Move-Item (Join-Path $tmp "package\bin\arco.exe") $target
  Write-Host "installed arco $($meta.version) to $target"

  $userPath = [Environment]::GetEnvironmentVariable("Path", "User")
  $onPath = ($env:Path + ";" + $userPath).Split(";") | Where-Object { $_ -and ($_.TrimEnd("\") -ieq $dir.TrimEnd("\")) }
  if (-not $onPath) {
    Write-Host ""
    Write-Host "$dir is not on your PATH. To add it:"
    Write-Host "  [Environment]::SetEnvironmentVariable(`"Path`", [Environment]::GetEnvironmentVariable(`"Path`", `"User`") + `";$dir`", `"User`")"
    Write-Host "  then open a new terminal."
  }
  Write-Host "Next: arco doctor"
} finally {
  Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
}
