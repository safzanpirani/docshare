# docshare — upload files to a docshare instance and manage your uploads.
#
#   .\upload.ps1 [options] <file|dir|->... upload; prints one URL per file
#                                          (a directory uploads as <dir>.zip)
#   .\upload.ps1 ls [-Json]                list your uploads (newest first)
#   .\upload.ps1 rm <url|id>... | rm -All  delete uploads
#   .\upload.ps1 usage [-Json]             daily quota and service storage
#   .\upload.ps1 make-room [bytes] [-DryRun]
#                                          delete your oldest uploads until
#                                          <bytes> more fits
#
# Upload options: -Raw (print the ?raw=1 URL), -Json (one JSON object per
# file), -MakeRoom (delete your oldest uploads if a cap blocks the upload),
# -FollowLinks (a folder with links that lead out of it: send the files they
# lead to as well; without this, such a folder is refused), -Stdin (upload piped
# input; same as '-'), -Name <n> (filename for stdin),
# -Quiet. Windows PowerShell 5.1 refuses a bare '-' after -File (exit 5), so
# use -Stdin there.
#
# Stdout carries only results; progress and errors go to stderr. Exit codes:
# 0 ok, 2 server/network error, 3 refused by a cap or rate limit, 64 bad usage,
# 66 missing file. Pure PowerShell — no curl, no jq, no python. Works on
# Windows PowerShell 5.1 and PowerShell 7+ (pwsh) on any OS.
#
# Env: DOCSHARE_ENDPOINT (default https://docs.safzan.dev),
#      DOCSHARE_OWNER_TOKEN (default: ~/.config/docshare/owner-token, or
#      owner-token.<host> for another server, created on first use),
#      DOCSHARE_ADMIN_KEY.
#
# If you hit "running scripts is disabled on this system", invoke with:
#   powershell -ExecutionPolicy Bypass -File upload.ps1 <file>

param(
  [Parameter(Position = 0, ValueFromRemainingArguments = $true)]
  [string[]]$Args_,
  [switch]$Force,
  [switch]$Raw,
  [switch]$Json,
  [switch]$MakeRoom,
  [switch]$FollowLinks,
  [switch]$Quiet,
  [switch]$All,
  [switch]$DryRun,
  [switch]$Stdin,
  [string]$Name = 'stdin.txt'
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'  # PS 5.1's progress bar slows uploads badly

$EX_SERVER = 2; $EX_LIMIT = 3; $EX_USAGE = 64; $EX_NOINPUT = 66

function Die($Message, $Code = 1) {
  [Console]::Error.WriteLine("docshare: $Message")
  exit $Code
}
function Say($Message) { if (-not $Quiet) { [Console]::Error.WriteLine($Message) } }

$endpoint = if ($env:DOCSHARE_ENDPOINT) { $env:DOCSHARE_ENDPOINT.TrimEnd('/') } else { 'https://docs.safzan.dev' }
# One spelling for each server, or the same one would count as another below:
# capitals in the scheme and host mean nothing, and neither does https' own port.
if ($endpoint -match '^([^:/]+)://([^/]*@)?([^/]*)(.*)$') {
  $scheme = $Matches[1].ToLowerInvariant(); $user = $Matches[2]; $server = $Matches[3].ToLowerInvariant(); $path = $Matches[4]
  if ($scheme -eq 'https') { $server = $server -replace ':443$', '' }
  $endpoint = "${scheme}://$user$server$path"
}

# ---------------------------------------------------------------- identity

# The saved owner token and admin key belong to docs.safzan.dev: whoever runs
# another server could use what it is sent there. So that one gets a token of
# its own, by host, and only an admin key given in the environment.
$configDir = Join-Path (Join-Path $HOME '.config') 'docshare'
$isDefault = $endpoint -ceq 'https://docs.safzan.dev'

# The owner token proves which uploads are yours (for ls/rm/make-room). The
# server stores only its hash. Same file as upload.sh, so both share one
# identity on a machine that has both.
function Get-OwnerToken {
  if ($env:DOCSHARE_OWNER_TOKEN) { return $env:DOCSHARE_OWNER_TOKEN }
  $file = Join-Path $configDir 'owner-token'
  if (-not $isDefault) {
    $server = (($endpoint -replace '^.*?://', '') -replace '/.*$', '') -replace '^.*@', ''
    $file += '.' + ($server.ToLowerInvariant() -replace '[^a-z0-9.-]', '_')
  }
  if (-not (Test-Path -LiteralPath $file) -or -not (Get-Content -LiteralPath $file -Raw)) {
    New-Item -ItemType Directory -Force -Path (Split-Path $file) | Out-Null
    $chars = [char[]]'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-'
    $bytes = New-Object byte[] 32
    [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
    $token = -join ($bytes | ForEach-Object { $chars[$_ % $chars.Length] })
    [System.IO.File]::WriteAllText($file, $token)
  }
  return (Get-Content -LiteralPath $file -Raw).Trim()
}

function Get-AdminKey {
  if ($env:DOCSHARE_ADMIN_KEY) { return $env:DOCSHARE_ADMIN_KEY }
  if (-not $isDefault) { return $null }
  $file = Join-Path $configDir 'admin-key'
  if (Test-Path -LiteralPath $file) {
    $v = (Get-Content -LiteralPath $file -Raw).Trim()
    if ($v) { return $v }
  }
  return $null
}

function Get-Headers {
  $h = @{ 'x-owner-token' = (Get-OwnerToken); 'accept' = 'application/json' }
  $akey = Get-AdminKey
  if ($akey) { $h['x-admin-key'] = $akey }
  return $h
}

# ---------------------------------------------------------------- HTTP

# Returns @{ Status; Body (parsed JSON or $null); Text }. Never throws for an
# HTTP error status, so callers can read the server's error body.
function Invoke-Api($Method, $Path, $Body) {
  $params = @{ Method = $Method; Uri = "$endpoint$Path"; Headers = (Get-Headers); UseBasicParsing = $true }
  if ($null -ne $Body) {
    $params.ContentType = 'application/json'
    $params.Body = [System.Text.Encoding]::UTF8.GetBytes(($Body | ConvertTo-Json -Compress -Depth 5))
  }
  try {
    $resp = Invoke-WebRequest @params
    $status = [int]$resp.StatusCode; $text = $resp.Content
  } catch {
    $r = $_.Exception.Response
    if ($null -eq $r) { return @{ Status = 0; Body = $null; Text = $_.Exception.Message } }
    $status = [int]$r.StatusCode
    $text = $_.ErrorDetails.Message
    if (-not $text) {
      try { $text = (New-Object System.IO.StreamReader($r.GetResponseStream())).ReadToEnd() } catch { $text = '' }
    }
  }
  $parsed = $null
  if ($text) { try { $parsed = $text | ConvertFrom-Json } catch { } }
  return @{ Status = $status; Body = $parsed; Text = $text }
}

function Format-Size($b) {
  $b = [double]$b
  if ($b -ge 1GB) { return '{0:N1} GB' -f ($b / 1GB) }
  if ($b -ge 1MB) { return '{0:N1} MB' -f ($b / 1MB) }
  if ($b -ge 1KB) { return '{0:N0} KB' -f ($b / 1KB) }
  return "$b B"
}

function Format-Left($ms) {
  $left = [int](([double]$ms / 1000) - [DateTimeOffset]::UtcNow.ToUnixTimeSeconds())
  if ($left -le 0) { return 'expired' }
  if ($left -ge 3600) { return "$([int][math]::Floor($left / 3600))h left" }
  return "$([int][math]::Floor($left / 60))m left"
}

# Explain a failed response and exit with the matching code.
function Fail($What, $r) {
  if ($r.Status -eq 0) { Die "${What}: cannot reach ${endpoint}: $($r.Text)" $EX_SERVER }
  $b = $r.Body
  if ($null -eq $b -or -not $b.error) { Die "${What}: HTTP $($r.Status): $($r.Text)" $EX_SERVER }
  $roomHint = "rerun with -MakeRoom to delete your oldest uploads, or free space with 'ls' + 'rm'"
  $extra = ''; $hint = $b.hint
  switch ($b.error) {
    'daily_count' { $extra = " (used $($b.used) of $($b.limit) uploads today; resets $($b.resetsAt))"; $hint = $roomHint }
    'daily_bytes' { $extra = " ($(Format-Size $b.used) of $(Format-Size $b.limit) used today; resets $($b.resetsAt))"; $hint = $roomHint }
    'storage_full' { $hint = "rerun with -MakeRoom to delete your oldest uploads, or retry later" }
    'too_large' { $extra = " (max $(Format-Size $b.max))" }
  }
  # Asking once more would delete what this command has just uploaded.
  if ($MakeRoom -and @('daily_count', 'daily_bytes', 'storage_full') -contains $b.error) {
    $hint = "deleting your older uploads would not make enough room; try again later, or free space with 'ls' + 'rm'"
    if ($script:RoomSafe -eq $false) { $hint = "to make room, this server could also delete files that this command has just uploaded, so it was not asked to; free space with 'ls' + 'rm'" }
  }
  [Console]::Error.WriteLine("docshare: ${What}: $($b.error)$extra")
  if ($hint) { [Console]::Error.WriteLine("docshare: hint: $hint") }
  if (@(409, 429, 507) -contains $r.Status) { exit $EX_LIMIT }
  exit $EX_SERVER
}

function Test-Ok($r) { return $r.Status -ge 200 -and $r.Status -lt 300 }

function Show-Names($Label, $Items) {
  $list = @($Items | Where-Object { $null -ne $_ })
  if ($list.Count -gt 0) {
    $names = ($list | ForEach-Object { if ($_.filename) { $_.filename } else { $_.id } }) -join ', '
    [Console]::Error.WriteLine("docshare: ${Label}: $names")
  }
}

# ---------------------------------------------------------------- upload

function Get-Mime($Path, $FileName) {
  $ext = [System.IO.Path]::GetExtension($FileName).ToLowerInvariant()
  if ($ext -eq '.apk') { return 'application/vnd.android.package-archive' }
  if ($ext -eq '.md') { return 'text/markdown' }
  # System.Web ships with .NET Framework (PS 5.1 on Windows); PS Core falls
  # back to octet-stream.
  try {
    Add-Type -AssemblyName System.Web -ErrorAction Stop
    $guessed = [System.Web.MimeMapping]::GetMimeMapping($Path)
    if ($guessed) { return $guessed }
  } catch { }
  return 'application/octet-stream'
}

$script:Uploaded = @()
$script:RoomSafe = $null # whether the server spares them when it makes room, once asked
function Send-File($Path, $FileName) {
  $size = (Get-Item -LiteralPath $Path).Length
  if ($size -eq 0) { Die "${FileName}: file is empty" 65 }
  $mime = Get-Mime $Path $FileName

  # 1) presign — reserves an id, charges the daily quota, returns a PUT URL.
  $body = @{ filename = $FileName; size = $size; contentType = $mime }
  if ($Force) { $body.force = $true }
  # Servers from before "keep" ignore it, and would delete these files first.
  if ($MakeRoom -and $script:Uploaded.Count -gt 0 -and $null -eq $script:RoomSafe) {
    $r = Invoke-Api 'Get' '/api/usage' $null
    if (-not (Test-Ok $r)) { Fail $FileName $r }
    $script:RoomSafe = $r.Body.makeRoomKeeps -eq $true
  }
  if ($MakeRoom -and $script:RoomSafe -ne $false) { $body.makeRoom = $true; $body.keep = @($script:Uploaded) }
  while ($true) {
    Say "Preparing $FileName ($(Format-Size $size))"
    $r = Invoke-Api 'Post' '/api/doc/presign' $body
    # The burst limit is two uploads a minute; wait it out rather than fail a
    # multi-file run halfway.
    if ($r.Status -eq 429 -and $r.Body.error -eq 'rate_limited' -and $waited -lt 3) {
      $after = if ($r.Body.retryAfter) { [int]$r.Body.retryAfter } else { 60 }
      [Console]::Error.WriteLine("docshare: rate limited; waiting ${after}s")
      Start-Sleep -Seconds $after
      $waited++
      continue
    }
    break
  }
  if (-not (Test-Ok $r)) { Fail $FileName $r }
  $presign = $r.Body
  Show-Names 'made room by deleting' $presign.evicted
  if (-not $presign.putUrl) { Die "${FileName}: presign returned no putUrl" $EX_SERVER }

  # 2) PUT bytes straight to R2 — -InFile streams the file.
  for ($attempt = 1; $attempt -le 3; $attempt++) {
    Say "Uploading $FileName, attempt $attempt/3"
    try {
      Invoke-WebRequest -Method Put -Uri $presign.putUrl -ContentType $mime `
        -InFile $Path -UseBasicParsing -TimeoutSec 1800 | Out-Null
      break
    } catch {
      if ($attempt -eq 3) { Die "${FileName}: upload failed after 3 attempts; not finalized ($($_.Exception.Message))" $EX_SERVER }
      Say 'Upload interrupted; retrying in 2 seconds'
      Start-Sleep -Seconds 2
    }
  }

  # 3) finalize — confirms the object landed and enforces the size cap.
  Say "Finalizing $FileName"
  $r = Invoke-Api 'Post' '/api/doc/finalize' @{ id = $presign.id }
  if ($r.Status -in 502, 504, 524) {
    Say "Finalize timed out at edge (HTTP $($r.Status)); checking completion"
    $r = Invoke-Api 'Post' '/api/doc/finalize' @{ id = $presign.id }
  }
  if (-not (Test-Ok $r)) { Fail "${FileName}: finalize" $r }
  $script:Uploaded += $presign.id

  $url = $presign.downloadUrl
  if ($Json) {
    [pscustomobject]@{ id = $presign.id; url = $url; rawUrl = "$url`?raw=1"; filename = $FileName; size = $size; expiresAt = $presign.expiresAt } |
      ConvertTo-Json -Compress
  } elseif ($Raw) {
    "$url`?raw=1"
  } else {
    $url
  }
}

# Where a path leads when every link in it is followed; nothing when a target is missing.
function Get-RealPath($Path) {
  $separators = [char[]]@([System.IO.Path]::DirectorySeparatorChar, [System.IO.Path]::AltDirectorySeparatorChar)
  $todo = New-Object System.Collections.Generic.List[string]
  $real = ''; $follow = $Path; $links = 0
  while ($true) {
    if ($follow) {
      $full = [System.IO.Path]::GetFullPath([System.IO.Path]::Combine($real, $follow))
      $real = [System.IO.Path]::GetPathRoot($full)
      $todo.InsertRange(0, [string[]]$full.Substring($real.Length).Split($separators, [System.StringSplitOptions]::RemoveEmptyEntries))
      $follow = $null
    }
    if ($todo.Count -eq 0) { return $real }
    $next = [System.IO.Path]::Combine($real, $todo[0])
    $todo.RemoveAt(0)
    $item = Get-Item -LiteralPath $next -Force -ErrorAction SilentlyContinue
    if (-not $item) { return }
    if ($item.LinkType -in 'SymbolicLink', 'Junction') {
      $links++
      if ($links -gt 40) { return } # links that only lead to each other
      $follow = @($item.Target)[0]
    } else { $real = $next }
  }
}

# The files of a folder as @{ Path; Entry }. The zip gets the contents of a link,
# not the link. So stop at one that leads out of the folder, which may show more
# than was meant; leave out one without a target. $Folder has no link in its path;
# $Around are the folders of the links that were followed to get here.
function Get-FolderFiles($Name, $Root, $Folder, $Prefix, $Around) {
  $children = Get-ChildItem -LiteralPath $Folder -Force | Where-Object { $_.Name -notin '.DS_Store', 'Thumbs.db', 'desktop.ini' }
  $slash = [string][System.IO.Path]::DirectorySeparatorChar
  $ignoreCase = [System.StringComparison]::OrdinalIgnoreCase
  $sameCase = if ($slash -eq '\') { $ignoreCase } else { [System.StringComparison]::Ordinal }
  foreach ($child in $children) {
    $entry = "$Prefix/$($child.Name)"
    $path = $child.FullName
    $isFolder = $child.PSIsContainer
    $within = $Around
    if ($child.LinkType -in 'SymbolicLink', 'Junction') {
      $link = "$path -> $(@($child.Target)[0])"
      $path = Get-RealPath $path
      if (-not $path) {
        [Console]::Error.WriteLine("docshare: ${Name}: left out a link whose target is missing: $link")
        continue
      }
      if (-not $FollowLinks -and -not "$path$slash".StartsWith("$Root$slash", $sameCase)) {
        Die "${Name}: this link leads out of the folder: $link. Nothing was sent. To send what it leads to as well, add -FollowLinks" 65
      }
      $isFolder = Test-Path -LiteralPath $path -PathType Container
      $within = @($Folder) + $Around
      # The zip of a folder that contains itself would have no end.
      foreach ($place in $within) {
        if ($isFolder -and "$place$slash".StartsWith($path.TrimEnd($slash) + $slash, $ignoreCase)) {
          Die "${Name}: this link leads back into its own folder: $link. Remove it, then run the command again" 65
        }
      }
    }
    if ($isFolder) { Get-FolderFiles $Name $Root $path $entry $within }
    else { @{ Path = $path; Entry = $entry } }
  }
}

function Read-Folder($Dir) {
  $item = Get-Item -LiteralPath $Dir
  if (-not $item.Parent) { Die "refusing to zip a drive root: $Dir" $EX_USAGE }
  $root = Get-RealPath $item.FullName
  Get-FolderFiles $Dir $root $root $item.Name @()
}

# Zip a directory to a temp folder and return the zip's path. The archive keeps
# the folder as its top level, so it unpacks into <dir>\.
function New-FolderZip($Dir, $Files) {
  $item = Get-Item -LiteralPath $Dir
  if ($Files.Count -eq 0) { Die "${Dir}: folder is empty" 65 }
  Say "Zipping $($item.Name)\"
  $tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("docshare-zip-" + [guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Path $tmp | Out-Null
  $out = Join-Path $tmp "$($item.Name).zip"
  # ZipArchive writes '/' separators on .NET Framework 4.6.1+ and .NET Core;
  # Compress-Archive on PS 5.1 writes '\', which breaks unzip elsewhere.
  Add-Type -AssemblyName System.IO.Compression, System.IO.Compression.FileSystem
  $zip = [System.IO.Compression.ZipFile]::Open($out, [System.IO.Compression.ZipArchiveMode]::Create)
  try {
    foreach ($f in $Files) {
      [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, $f.Path, $f.Entry) | Out-Null
    }
  } finally { $zip.Dispose() }
  return $out
}

function Invoke-Upload($Files) {
  if (-not $Files -or $Files.Count -eq 0) { Die 'usage: upload.ps1 [-Raw] [-Json] [-MakeRoom] <file|->...' $EX_USAGE }
  $folders = @{} # by position: their files, looked through before anything is sent
  for ($i = 0; $i -lt $Files.Count; $i++) {
    $f = $Files[$i]
    if ($f -ne '-' -and -not (Test-Path -LiteralPath $f)) { Die "no such file: $f" $EX_NOINPUT }
    if ($f -ne '-' -and (Test-Path -LiteralPath $f -PathType Container)) { $folders[$i] = @(Read-Folder $f) }
  }
  for ($i = 0; $i -lt $Files.Count; $i++) {
    $f = $Files[$i]
    if ($f -eq '-') {
      $tmp = [System.IO.Path]::GetTempFileName()
      try {
        $stdin = [Console]::OpenStandardInput()
        $out = [System.IO.File]::OpenWrite($tmp)
        $stdin.CopyTo($out); $out.Close()
        Send-File $tmp $Name
      } finally { Remove-Item -LiteralPath $tmp -ErrorAction SilentlyContinue }
    } elseif ($folders.ContainsKey($i)) {
      $zip = New-FolderZip $f $folders[$i]
      try { Send-File $zip (Split-Path -Leaf $zip) }
      finally { Remove-Item -LiteralPath (Split-Path -Parent $zip) -Recurse -Force -ErrorAction SilentlyContinue }
    } else {
      $item = Get-Item -LiteralPath $f
      Send-File $item.FullName $item.Name
    }
  }
}

# ---------------------------------------------------------------- manage

function Invoke-Ls {
  $r = Invoke-Api 'Get' '/api/mine' $null
  if (-not (Test-Ok $r)) { Fail 'ls' $r }
  if ($Json) { $r.Text; return }
  $items = @($r.Body.items | Where-Object { $null -ne $_ })
  if ($items.Count -eq 0) { [Console]::Error.WriteLine('docshare: no uploads'); return }
  foreach ($i in $items) {
    $label = if ($i.kind -eq 'image') { "image.$($i.format)" } else { $i.filename }
    $note = if ($i.matchedBy -eq 'token') { '' } else { "`t(not made with your token)" }
    "{0}`t{1}`t{2}`t{3}`t{4}{5}" -f $i.id, (Format-Size $i.size), (Format-Left $i.expiresAt), $label, $i.url, $note
  }
}

# Accept a share URL (/d/<id>/..., /c/<id>, /i/<id>.webp) or a bare id.
function Get-IdFrom($Ref) {
  $id = $Ref
  if ($Ref -match '/[cd]/([A-Za-z0-9]+)') { $id = $Matches[1] }
  elseif ($Ref -match '/i/([A-Za-z0-9]+)\.') { $id = $Matches[1] }
  if ($id -notmatch '^[A-Za-z0-9]{8,32}$') { Die "not a docshare URL or id: $Ref" $EX_USAGE }
  return $id
}

function Invoke-Rm($Refs) {
  $ids = @()
  if ($All) {
    $r = Invoke-Api 'Get' '/api/mine' $null
    if (-not (Test-Ok $r)) { Fail 'rm -All' $r }
    # Only uploads made with this owner token. With an admin key /api/mine
    # lists everyone's uploads too; those need an explicit `rm <id>`.
    $items = @($r.Body.items | Where-Object { $null -ne $_ })
    $mine = @($items | Where-Object { $_.matchedBy -eq 'token' })
    # Links to several files go last: such a link keeps files another one shows.
    $ids = @(@($mine | Where-Object { $_.url -notmatch '/c/' }) + @($mine | Where-Object { $_.url -match '/c/' }) | ForEach-Object { $_.id })
    $skipped = $items.Count - $ids.Count
    if ($skipped -gt 0) { [Console]::Error.WriteLine("docshare: skipped $skipped upload(s) not made with your owner token; delete them by id if they are yours") }
    if ($ids.Count -eq 0) { [Console]::Error.WriteLine('docshare: no uploads to delete'); return }
  } else {
    if (-not $Refs -or $Refs.Count -eq 0) { Die 'usage: upload.ps1 rm <url|id>... | rm -All' $EX_USAGE }
    $ids = @($Refs | ForEach-Object { Get-IdFrom $_ })
  }
  $failed = $false
  foreach ($id in $ids) {
    $r = Invoke-Api 'Post' '/api/delete' @{ id = $id }
    if (Test-Ok $r) {
      if ($r.Body.files -gt 1) { "deleted $id and its $($r.Body.files) files" }
      elseif ($r.Body.files -eq 1) { "deleted $id and its file" }
      else { "deleted $id" }
    } elseif ($r.Status -eq 404) {
      [Console]::Error.WriteLine("docshare: ${id}: already gone")
    } else {
      $failed = $true
      if ($r.Body.stillOnline) {
        [Console]::Error.WriteLine("docshare: ${id}: $($r.Body.files) deleted, but still online:")
        foreach ($f in $r.Body.stillOnline) { [Console]::Error.WriteLine("  $($f.url) ($($f.reason))") }
        [Console]::Error.WriteLine("docshare: hint: $($r.Body.hint)")
      } else { [Console]::Error.WriteLine("docshare: ${id}: delete failed (HTTP $($r.Status)) $($r.Body.error)") }
    }
  }
  if ($failed) { exit $EX_SERVER }
}

function Invoke-Usage {
  $r = Invoke-Api 'Get' '/api/usage' $null
  if (-not (Test-Ok $r)) { Fail 'usage' $r }
  if ($Json) { $r.Text; return }
  $b = $r.Body
  "today:   $($b.daily.count)/$($b.daily.countMax) uploads, $(Format-Size $b.daily.bytes)/$(Format-Size $b.daily.bytesMax) (resets 00:00 UTC)"
  "storage: $(Format-Size $b.storage.used)/$(Format-Size $b.storage.cap) service-wide"
  if ($b.docMax) { "max file: $(Format-Size $b.docMax)$(if ($b.admin) { ' (admin)' })" }
}

function Invoke-MakeRoom($Rest) {
  $bytes = 0
  if ($Rest -and $Rest.Count -gt 0) {
    if ($Rest[0] -notmatch '^[0-9]+$') { Die "make-room takes a byte count, got: $($Rest[0])" $EX_USAGE }
    $bytes = [long]$Rest[0]
  }
  $r = Invoke-Api 'Post' '/api/make-room' @{ bytes = $bytes; dryRun = [bool]$DryRun }
  if (-not (Test-Ok $r)) { Show-Names 'deleting all of these would still not be enough' $r.Body.wouldDelete; Fail 'make-room' $r }
  $list = @($(if ($DryRun) { $r.Body.wouldDelete } else { $r.Body.deleted }) | Where-Object { $null -ne $_ })
  if ($list.Count -eq 0) {
    [Console]::Error.WriteLine($(if ($bytes -gt 0) { 'docshare: nothing to delete; the upload already fits' }
      else { 'docshare: nothing deleted. To make room for a file, give its size in bytes: make-room 50000000' }))
  }
  else { Show-Names $(if ($DryRun) { 'would delete' } else { 'deleted' }) $list }
}

# ---------------------------------------------------------------- main

$argv = @($Args_ | Where-Object { $null -ne $_ })
if ($Stdin) { $argv = @('-') + $argv }
if ($argv.Count -eq 0) { Die 'usage: upload.ps1 [-Raw] [-Json] [-MakeRoom] <file|->... | ls | rm | usage | make-room' $EX_USAGE }
$rest = @($argv | Select-Object -Skip 1)
switch ($argv[0]) {
  { $_ -in 'ls', 'list' } { Invoke-Ls; break }
  { $_ -in 'rm', 'delete' } { Invoke-Rm $rest; break }
  { $_ -in 'usage', 'quota' } { Invoke-Usage; break }
  'make-room' { Invoke-MakeRoom $rest; break }
  default { Invoke-Upload $argv }
}
