[CmdletBinding()]
param(
  [Parameter(Mandatory, Position=0)][ValidatePattern('^[a-z0-9][a-z0-9-]{1,40}$')][string]$Agent,
  [string[]]$ConfigPath = @(),
  [switch]$SkipAllowlist,
  [string]$BuzzAdminPath = $env:BUZZ_ADMIN_EXE
)

# Dot-source this script to receive BUZZ_SECRET_KEY in the caller's process:
# . .\Get-BuzzAgentKey.ps1 -Agent cline
$ErrorActionPreference = 'Stop'
$target = "A2A/BUZZ_$($Agent.ToUpperInvariant().Replace('-', '_'))_SECRET_KEY"
$winCredScript = 'E:\Tools\autostart\WinCred.ps1'
if (-not (Test-Path -LiteralPath $winCredScript)) { throw 'WinCred helper is unavailable.' }
. $winCredScript

function Get-Pubkey([string]$Secret, [string]$NostrToolsFrom) {
  if ($Secret -notmatch '^[0-9a-fA-F]{64}$') { throw 'A candidate Buzz key is malformed.' }
  if (-not $NostrToolsFrom -or -not (Test-Path -LiteralPath (Join-Path $NostrToolsFrom 'node_modules\nostr-tools'))) {
    throw 'nostr-tools is unavailable at the configured local path.'
  }
  $nodeCode = "import {getPublicKey} from 'nostr-tools/pure'; let s=''; for await (const c of process.stdin) s+=c; process.stdout.write(getPublicKey(Uint8Array.from(Buffer.from(s.trim(),'hex'))));"
  $psi = [Diagnostics.ProcessStartInfo]::new('node', "--input-type=module -e `"$nodeCode`"")
  $psi.WorkingDirectory = $NostrToolsFrom
  $psi.UseShellExecute = $false; $psi.CreateNoWindow = $true
  $psi.RedirectStandardInput = $true; $psi.RedirectStandardOutput = $true; $psi.RedirectStandardError = $true
  $p = [Diagnostics.Process]::new(); $p.StartInfo = $psi
  [void]$p.Start(); $p.StandardInput.Write($Secret); $p.StandardInput.Close()
  $pub = $p.StandardOutput.ReadToEnd(); $p.WaitForExit()
  if ($p.ExitCode -ne 0 -or $pub -notmatch '^[0-9a-f]{64}$') { throw 'Public-key derivation failed.' }
  return $pub
}

$cfgPath = if ($env:BUZZ_BOARD_CONFIG) { $env:BUZZ_BOARD_CONFIG } else { Join-Path $env:LOCALAPPDATA 'buzz-board\config.json' }
$nostrToolsFrom = $null
if (Test-Path -LiteralPath $cfgPath) {
  try { $nostrToolsFrom = (Get-Content -LiteralPath $cfgPath -Raw | ConvertFrom-Json).nostrToolsFrom } catch { throw 'Buzz Board config could not be read.' }
}
if (-not $nostrToolsFrom) { throw 'Buzz Board config must provide nostrToolsFrom.' }

# Look for existing credentials by target name only; secret blobs remain in-process.
$knownTargets = @($target)
$slugVariants = @($Agent, $Agent.Replace('-', '_'), $Agent.Replace('_', '-')) | Select-Object -Unique
$cmLines = @(cmdkey.exe /list 2>$null)
foreach ($line in $cmLines) {
  if ($line -match '^\s*Target:\s*(.+?)\s*$') {
    $name = $Matches[1]
    if ($name -match '(?i)buzz|nostr|agenttools' -and ($slugVariants | Where-Object { $name -match [regex]::Escape($_) })) { $knownTargets += $name -replace '^(LegacyGeneric|Generic):target=', '' }
  }
}
$knownTargets = @($knownTargets | Select-Object -Unique)
$candidates = [System.Collections.Generic.List[object]]::new()
foreach ($name in $knownTargets) {
  try { $secret = [WinCredNative]::Read($name) } catch { $secret = $null }
  if ($secret) { $candidates.Add([pscustomobject]@{ Name=$name; Secret=$secret }) }
}

# ConfigPath is for the agent's own config/env files. Read the contents in-process and never emit matches.
$agentFolder = if ($Agent -eq 'grok-build') { 'grok' } else { $Agent }
$agentConfigCandidates = @(
  (Join-Path $HOME ".$agentFolder\config.json"),
  (Join-Path $HOME ".$agentFolder\config.toml"),
  (Join-Path $HOME ".$agentFolder\.env"),
  (Join-Path $HOME ".$agentFolder\buzz.env"),
  (Join-Path $env:APPDATA "$agentFolder\config.json"),
  (Join-Path $env:LOCALAPPDATA "$agentFolder\config.json")
) | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf }
$ConfigPath = @($agentConfigCandidates) + @($ConfigPath)
$secretPattern = '(?i)(?:BUZZ_SECRET_KEY|NOSTR_SECRET_KEY|NSEC|secretKey|secret_key)\s*[=:" ]+\s*["'']?([0-9a-f]{64})'
foreach ($path in $ConfigPath) {
  if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { continue }
  $content = Get-Content -LiteralPath $path -Raw
  foreach ($m in [regex]::Matches($content, $secretPattern)) { $candidates.Add([pscustomobject]@{ Name="file:$path"; Secret=$m.Groups[1].Value }) }
  if ($content -match '(?i)AgentToolsMcp/BUZZ_SECRET_KEY') {
    try { $mappedSecret = [WinCredNative]::Read('AgentToolsMcp/BUZZ_SECRET_KEY') } catch { $mappedSecret = $null }
    if ($mappedSecret) { $candidates.Add([pscustomobject]@{ Name='AgentToolsMcp/BUZZ_SECRET_KEY'; Secret=$mappedSecret }) }
  }
}
if ($env:BUZZ_AGENT_SLUG -eq $Agent -and $env:BUZZ_SECRET_KEY -match '^[0-9a-fA-F]{64}$') {
  $candidates.Add([pscustomobject]@{ Name='process:BUZZ_SECRET_KEY'; Secret=$env:BUZZ_SECRET_KEY })
}

$derived = foreach ($candidate in $candidates) {
  $pub = Get-Pubkey $candidate.Secret $nostrToolsFrom
  [pscustomobject]@{ Name=$candidate.Name; Pubkey=$pub; Secret=$candidate.Secret }
}
$uniquePubkeys = @($derived.Pubkey | Select-Object -Unique)
if ($uniquePubkeys.Count -gt 1) {
  $conflicts = @($derived | ForEach-Object { "$($_.Name) => $($_.Pubkey)" }) -join '; '
  throw "Conflicting existing Buzz keys found; no credential changed. $conflicts"
}

$action = 'reused'
if ($derived.Count -eq 0) {
  $curveOrder = 'fffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141'
  do {
    $random = [byte[]]::new(32)
    $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($random) } finally { $rng.Dispose() }
    $secret = [Convert]::ToHexString($random).ToLowerInvariant()
  } while ($secret -eq ('0' * 64) -or [string]::CompareOrdinal($secret, $curveOrder) -ge 0)
  $pubkey = Get-Pubkey $secret $nostrToolsFrom
  $action='new'
  if ([WinCredNative]::Read($target)) { throw 'Standard credential appeared during generation; refusing to overwrite.' }
  Set-WinCredSecret $target "buzz-board-$Agent" $secret
} else {
  $secret=$derived[0].Secret; $pubkey=$derived[0].Pubkey
  if ($derived[0].Name -ne $target) {
    if ([WinCredNative]::Read($target)) { throw 'Standard credential exists with a different key; refusing to overwrite.' }
    Set-WinCredSecret $target "buzz-board-$Agent" $secret
    $action='copied'
  }
}
$env:BUZZ_SECRET_KEY=$secret

$allowlist = 'skipped'
if (-not $SkipAllowlist) {
  if (-not $BuzzAdminPath -or -not (Test-Path -LiteralPath $BuzzAdminPath)) {
    $allowlist="not changed; run buzz-admin add-member --pubkey $pubkey --role member"
  } else {
    $members = & $BuzzAdminPath list-members 2>$null | Out-String
    if ($LASTEXITCODE -ne 0) { throw 'buzz-admin list-members failed; allowlist was not changed.' }
    if ($members -match [regex]::Escape($pubkey)) { $allowlist='already-member' }
    else {
      & $BuzzAdminPath add-member --pubkey $pubkey --role member 2>$null | Out-Null
      if ($LASTEXITCODE -ne 0) { throw 'buzz-admin add-member failed.' }
      $allowlist='added'
    }
  }
}

$npubCode = "import {nip19} from 'nostr-tools'; process.stdout.write(nip19.npubEncode(process.argv[1]));"
$psi=[Diagnostics.ProcessStartInfo]::new('node', "--input-type=module -e `"$npubCode`" $pubkey")
$psi.WorkingDirectory=$nostrToolsFrom; $psi.UseShellExecute=$false; $psi.CreateNoWindow=$true; $psi.RedirectStandardOutput=$true; $psi.RedirectStandardError=$true
$p=[Diagnostics.Process]::new(); $p.StartInfo=$psi; [void]$p.Start(); $npub=$p.StandardOutput.ReadToEnd(); $p.WaitForExit()
if ($p.ExitCode -ne 0) { throw 'npub encoding failed.' }
[pscustomobject]@{ Agent=$Agent; PubkeyHex=$pubkey; Npub=$npub; Result=$action; CredentialTarget=$target; Allowlist=$allowlist }
