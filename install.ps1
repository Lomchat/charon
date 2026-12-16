# Installs Charon on Windows, inside WSL2 (Windows' own Linux).
#
#   irm https://github.com/Lomchat/charon/releases/latest/download/install.ps1 | iex
#
# Uses your default WSL distribution, or installs Ubuntu if there is none. Adds
# "Charon" to the Start menu and keeps it running while you are signed in.
# Projects live in the distribution: \\wsl.localhost\<name> in the Explorer.
& {
  $ErrorActionPreference = 'Stop'
  $env:WSL_UTF8 = '1'   # wsl.exe answers in UTF-16 otherwise
  $releases = if ($env:CHARON_RELEASE_URL) { $env:CHARON_RELEASE_URL } else { 'https://github.com/Lomchat/charon/releases' }
  $from = if ($env:CHARON_VERSION) { "$releases/download/v$($env:CHARON_VERSION -replace '^v','')" } else { "$releases/latest/download" }

  function Step($text) { Write-Host "  $text" }

  if ([Environment]::OSVersion.Version.Build -lt 19041) { throw 'Charon needs Windows 10 version 2004 or newer (for WSL2).' }

  function Get-Distro {
    if ($env:CHARON_DISTRO) { return $env:CHARON_DISTRO }
    if (-not (Get-Command wsl.exe -ErrorAction SilentlyContinue)) { return $null }
    # The default one comes first. Docker's and Rancher's are not for people.
    $names = @(& wsl.exe --list --quiet 2>$null | ForEach-Object { "$_".Trim() } | Where-Object { $_ -and $_ -notmatch '^(docker-desktop|rancher-desktop|podman-)' })
    if ($LASTEXITCODE -ne 0 -or $names.Count -eq 0) { return $null }
    return $names[0]
  }

  $distro = Get-Distro
  if (-not $distro) {
    Step 'Installing Ubuntu in WSL2: choose a user name and password, then type "exit".'
    & wsl.exe --install -d Ubuntu
    $distro = Get-Distro
    if (-not $distro) {
      Write-Host "`nWindows has to restart to finish installing WSL. After that, run this command again."
      return
    }
  }

  $kernel = "$(& wsl.exe -d $distro --exec uname -r)".Trim()
  if ($LASTEXITCODE -ne 0) { throw "The WSL distribution '$distro' does not start." }
  if ($kernel -notmatch 'WSL2') { throw "'$distro' runs on WSL 1. Convert it first:  wsl --set-version $distro 2" }

  Step "Installing Charon in $distro..."
  # One argument, no double quotes inside: wsl.exe and PowerShell each rewrite them.
  $command = "if command -v curl >/dev/null; then curl -fsSL -o /tmp/charon-install.sh $from/install.sh; else wget -qO /tmp/charon-install.sh $from/install.sh; fi && CHARON_RELEASE_URL=$releases CHARON_VERSION=$env:CHARON_VERSION CHARON_NO_OPEN=1 sh /tmp/charon-install.sh"
  & wsl.exe -d $distro --exec sh -c $command
  if ($LASTEXITCODE -ne 0) { throw 'The installation failed, see above.' }

  $charonHome = "$(& wsl.exe -d $distro --exec sh -c 'echo ${XDG_DATA_HOME:-$HOME/.local/share}/charon')".Trim()
  $launcher = "$charonHome/current/bin/charon"

  $local = Join-Path $env:LOCALAPPDATA 'Charon'
  New-Item -ItemType Directory -Force $local | Out-Null
  $icon = Join-Path $local 'charon.ico'
  # Copied from inside: Windows does not follow the distribution's links.
  $target = "$(& wsl.exe -d $distro --exec wslpath -a ($icon -replace '\\','/'))".Trim()
  & wsl.exe -d $distro --exec cp "$charonHome/current/app/packaging/charon.ico" $target
  if (-not (Test-Path $icon)) { $icon = $null }

  # conhost --headless: no console window flashing by.
  $conhost = Join-Path $env:SystemRoot 'System32\conhost.exe'
  $shell = New-Object -ComObject WScript.Shell
  $link = $shell.CreateShortcut((Join-Path ([Environment]::GetFolderPath('Programs')) 'Charon.lnk'))
  $link.TargetPath = $conhost
  $link.Arguments = "--headless wsl.exe -d $distro --exec $launcher"
  if ($icon) { $link.IconLocation = $icon }
  $link.Description = 'Your coding agents in one place'
  $link.Save()

  # Windows stops a distribution nobody holds open, its services included.
  $hold = "--headless wsl.exe -d $distro --exec $launcher keep"
  $run = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
  if (-not (Test-Path $run)) { New-Item -Force $run | Out-Null }   # a brand-new account has none
  Set-ItemProperty $run -Name Charon -Value "`"$conhost`" $hold"
  Start-Process $conhost -ArgumentList $hold -WindowStyle Hidden

  if ($env:CHARON_NO_OPEN) { return }
  & wsl.exe -d $distro --exec $launcher
  Write-Host "`nCharon is in your Start menu."
}
