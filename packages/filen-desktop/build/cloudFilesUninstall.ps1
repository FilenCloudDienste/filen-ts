# Filen in File Explorer: the uninstaller's clean-up for every Windows user of this machine (build/installer.nsh runs
# it, elevated, for a per-machine install only, never on an update, with every helper process ended first).
#
# For each user profile that holds the helper's index (<LOCALAPPDATA>\@filen\desktop\cloud-files\state\roots.json),
# and no other, while that user is signed in (owns a File Explorer process): the helper's --unregister-all on that
# state directory, run as that user, not elevated, through a one-off scheduled task with the user's interactive token.
# Run so, the helper does all of its own clean-up: it unregisters only a root the OS confirms as Filen's, keeps what had
# not reached the drive beside the root (made ordinary files first), refuses a root whose changed files are not all on
# disk (no session can fetch them here; that root stays registered with everything of its user), and for every root it
# unregisters removes the sync root list entry, the File Explorer entries, the data directory and the sealing key (its
# state directory stays, its index recording what was kept).
#
# Nothing elevated reads, writes, runs on or deletes anything below a user's profile but the index's existence, so a
# link or junction a user puts there leads no elevated process anywhere: every directory the user controls is acted on
# with that user's own rights alone. A signed-out user's roots stay registered, as nothing can run as them without
# their password; that is logged. One user's failure is logged and the next user is cleaned up. No network access.
# The whole run stays below the uninstaller's own bound on it. Exit code 0 once every profile was looked at; anything
# else makes the uninstaller fall back to this Windows user's --unregister-all alone.

param(
	[Parameter(Mandatory = $true)][string]$Helper,
	[Parameter(Mandatory = $true)][string]$CurrentLocalAppData
)

Set-StrictMode -Version 2
$ErrorActionPreference = "Stop"

$ProfileList = "SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList"
# The bound on one helper run, as the uninstaller had it: a run that is ended loses nothing, as every kept item is made
# an ordinary one before Windows unregisters a root.
$RunLimit = [TimeSpan]::FromMinutes(10)
# The bound on the whole run: below installer.nsh's 15 minutes, so the script, not nsExec, ends a helper it started.
$Deadline = [DateTime]::UtcNow.AddMinutes(13)
# How long a task may take to start its helper.
$StartLimit = [TimeSpan]::FromSeconds(30)
# Task Scheduler's results for a task that has not run yet, and for one still running.
$NotRunYet = 0x41303
$StillRunning = 0x41301

$Machine = [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::LocalMachine, [Microsoft.Win32.RegistryView]::Registry64)
$OwnSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$Scheduler = New-Object -ComObject Schedule.Service
$Scheduler.Connect()
$TaskFolder = $Scheduler.GetFolder("\")

function Say([string]$Text) {
	[Console]::Out.WriteLine("Filen in File Explorer: $Text")
	[Console]::Out.Flush()
}

# Ends every helper process of this install, as installer.nsh does: only an image at the helper's own path.
function Stop-Helpers {
	Get-CimInstance -ClassName Win32_Process | Where-Object { $_.Path -and $_.Path -ieq $Helper } | ForEach-Object {
		Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
	}
}

# The SIDs of the users signed in to this machine: the owners of a File Explorer process.
function Get-SignedIn {
	$sids = @{}
	foreach ($process in @(Get-CimInstance -ClassName Win32_Process -Filter "Name = 'explorer.exe'")) {
		$owner = Invoke-CimMethod -InputObject $process -MethodName GetOwnerSid
		if ($owner.ReturnValue -eq 0 -and $owner.Sid) {
			$sids[[string]$owner.Sid] = $true
		}
	}
	return $sids
}

# One --unregister-all run on `StateDir` as the signed-in user `Sid`, not elevated: the helper's exit code as text,
# "timeout" when it was ended, or "start" when it could not be started.
function Invoke-AsUser([string]$Sid, [string]$StateDir) {
	$account = (New-Object Security.Principal.SecurityIdentifier $Sid).Translate([Security.Principal.NTAccount]).Value
	$remaining = $Deadline - [DateTime]::UtcNow
	$limit = if ($remaining -lt $RunLimit) { $remaining } else { $RunLimit }
	$name = "Filen Cloud Files uninstall " + [guid]::NewGuid().ToString("N")
	$definition = $Scheduler.NewTask(0)
	$definition.RegistrationInfo.Description = "Unregisters Filen in File Explorer while Filen is uninstalled."
	# TASK_LOGON_INTERACTIVE_TOKEN: the user's own signed-in token, no password; TASK_RUNLEVEL_LUA: never elevated.
	$definition.Principal.LogonType = 3
	$definition.Principal.RunLevel = 0
	$settings = $definition.Settings
	$settings.Hidden = $true
	$settings.AllowDemandStart = $true
	$settings.DisallowStartIfOnBatteries = $false
	$settings.StopIfGoingOnBatteries = $false
	# TASK_INSTANCES_IGNORE_NEW; Task Scheduler ends the helper a minute after this run would, should the script be ended.
	$settings.MultipleInstances = 2
	$settings.ExecutionTimeLimit = "PT$([int][Math]::Ceiling($limit.TotalMinutes) + 1)M"
	$action = $definition.Actions.Create(0)
	$action.Path = $Helper
	$action.Arguments = "--unregister-all --state-dir `"$StateDir`""
	# TASK_CREATE_OR_UPDATE, TASK_LOGON_INTERACTIVE_TOKEN.
	$task = $TaskFolder.RegisterTaskDefinition($name, $definition, 6, $account, $null, 3)
	try {
		$started = [DateTime]::UtcNow
		[void]$task.Run($null)
		while ($true) {
			Start-Sleep -Milliseconds 500
			$task = $TaskFolder.GetTask($name)
			$result = [int64]$task.LastTaskResult
			# TASK_STATE_RUNNING is 4, TASK_STATE_QUEUED 2.
			$busy = $task.State -eq 4 -or $task.State -eq 2 -or $result -eq $StillRunning
			if (-not $busy -and $result -ne $NotRunYet) {
				return [string]$result
			}
			$elapsed = [DateTime]::UtcNow - $started
			if (-not $busy -and $elapsed -gt $StartLimit) {
				return "start"
			}
			if ($elapsed -gt $limit) {
				return "timeout"
			}
		}
	} finally {
		try { $task.Stop(0) } catch { }
		try { $TaskFolder.DeleteTask($name, 0) } catch { Say "could not delete the scheduled task $name`: $($_.Exception.Message)" }
	}
}

# The helper's run on `StateDir` as `Sid`, tried again while another helper holds the directory (exit 12), three times
# in all; whatever helper it leaves running is ended.
function Invoke-Helper([string]$Sid, [string]$StateDir) {
	try {
		for ($try = 1; ; $try++) {
			$code = Invoke-AsUser $Sid $StateDir
			if ($code -ne "12" -or $try -ge 3) {
				return $code
			}
			Stop-Helpers
			Start-Sleep -Seconds 2
		}
	} finally {
		Stop-Helpers
	}
}

# One profile: `Sid`, its LOCALAPPDATA `LocalAppData`, and whether its user is signed in.
function Clear-Profile([string]$Sid, [string]$LocalAppData, [bool]$SignedIn) {
	$state = Join-Path $LocalAppData "@filen\desktop\cloud-files\state"
	if (-not (Test-Path -LiteralPath (Join-Path $state "roots.json") -PathType Leaf)) {
		return
	}
	if (-not $SignedIn) {
		Say "the user of $state is not signed in; their sync roots stay registered, with their data (an uninstall while they are signed in removes them)"
		return
	}
	if ([DateTime]::UtcNow -ge $Deadline) {
		Say "no time is left to unregister the sync roots in $state; they stay registered"
		return
	}
	Say "unregistering the sync roots in $state as their user (this can take a few minutes)"
	$code = Invoke-Helper $Sid $state
	switch ($code) {
		"0" { Say "every sync root in $state was unregistered" }
		"20" { Say "unregistered; what had not synced was kept beside the Filen folder, or a root in $state stays registered" }
		"21" { Say "no sync root in $state could be unregistered" }
		"11" { Say "this Windows is too old for the helper; nothing was unregistered" }
		"12" { Say "another helper still holds $state; nothing was unregistered" }
		"13" { Say "$state cannot be used; nothing was unregistered" }
		"start" { Say "the helper could not be started as the user of $state; nothing was unregistered" }
		"timeout" { Say "unregistering the sync roots in $state took too long and was stopped" }
		default { Say "unregistering the sync roots in $state exited with $code" }
	}
}

$profiles = $Machine.OpenSubKey($ProfileList)
if ($null -eq $profiles) {
	Say "the profile list cannot be read"
	exit 1
}
$signedIn = Get-SignedIn
try {
	foreach ($sid in @($profiles.GetSubKeyNames())) {
		# Users only: a <SID>.bak copy and the service accounts are skipped.
		if ($sid -notmatch "^S-1-[0-9]+(-[0-9]+)+$" -or $sid -in @("S-1-5-18", "S-1-5-19", "S-1-5-20")) {
			continue
		}
		try {
			$key = $profiles.OpenSubKey($sid)
			if ($null -eq $key) {
				continue
			}
			try { $profilePath = [string]$key.GetValue("ProfileImagePath", "") } finally { $key.Dispose() }
			if ($profilePath -eq "") {
				continue
			}
			# Windows keeps LOCALAPPDATA in the profile; the uninstalling user's own is the one the uninstaller read.
			$localAppData = if ($sid -eq $OwnSid -and $CurrentLocalAppData -ne "") { $CurrentLocalAppData } else { Join-Path $profilePath "AppData\Local" }
			Clear-Profile $sid $localAppData $signedIn.ContainsKey($sid)
		} catch {
			Say "cleaning up the profile of $sid failed: $($_.Exception.Message)"
		}
	}
} finally {
	$profiles.Dispose()
}
exit 0
