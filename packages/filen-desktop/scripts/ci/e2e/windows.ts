import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import path from "node:path"
import { type BoundedResult, fail, powershellBounded, psQuote } from "../support.ts"
import type { DesktopOs, MessageBoxButton } from "./os.ts"

// Windows pieces of the deep chains, all through bounded PowerShell: the folder chooser (the common IFileDialog in
// pick-folders mode) driven with UI Automation, the drive as a WinFsp letter, DPAPI for secure storage (no store items:
// Chromium keeps its key in userData/Local State), WER LocalDumps for crash evidence, a screen capture, closing the
// window as the graceful quit, and the app's own NSIS uninstaller.

const TOOL_TIMEOUT_MS = 60_000
const CHOOSER_TIMEOUT_MS = 90_000
export const DUMP_DIR = "C:\\filen-e2e-dumps"

function output(result: BoundedResult, what: string): string {
	if (result.status !== 0) {
		// A null status without a timeout: the host never ran it (its stderr says why).
		fail(
			`${what}: ${result.timedOut ? "timed out " : result.status === null ? "" : `exit ${String(result.status)} `}${result.stderr.trim().slice(-1000)}`
		)
	}

	return result.stdout.trim()
}

async function ps(what: string, script: string, timeoutMs = TOOL_TIMEOUT_MS): Promise<string> {
	return output(await powershellBounded(script, timeoutMs, what), what)
}

// The dialog, driven through Win32 messages, which need neither focus nor the foreground (UI Automation's view of this
// dialog proved incomplete, then unfocusable): it is the visible top-level #32770 window with the title, trimmed (NSIS
// appends the page's caption, " " on every Modern UI page, to its window's). Its "Folder:"
// box is the edit with control id 1152 among its descendants, else the Edit inside its ComboBoxEx32 (id 1148). The
// path is typed in (WM_CHAR, so the dialog's model of the name follows; WM_SETTEXT alone left it empty) and read back;
// then Select Folder (BM_CLICK on control 1), else Enter in the box, else WM_COMMAND IDOK, each given 5 s to close the
// window. The answer counts only once the window is gone; a window still there is cancelled (WM_COMMAND IDCANCEL), so
// the app's call returns. Each step says what it found, for the log.
const WIN32 = `
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class FilenE2eDialog {
	delegate bool EnumProc(IntPtr hwnd, IntPtr param);
	[DllImport("user32.dll")] static extern bool EnumWindows(EnumProc proc, IntPtr param);
	[DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr parent, EnumProc proc, IntPtr param);
	[DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int max);
	[DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr hwnd, StringBuilder name, int max);
	[DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
	[DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hwnd);
	[DllImport("user32.dll")] static extern int GetDlgCtrlID(IntPtr hwnd);
	[DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr FindWindowEx(IntPtr parent, IntPtr after, string cls, string title);
	[DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr SendMessage(IntPtr hwnd, uint msg, IntPtr wParam, string lParam);
	[DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr SendMessage(IntPtr hwnd, uint msg, IntPtr wParam, StringBuilder lParam);
	[DllImport("user32.dll")] static extern IntPtr SendMessage(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam);
	[DllImport("user32.dll")] static extern IntPtr GetDlgItem(IntPtr dialog, int id);
	[DllImport("user32.dll")] static extern bool PostMessage(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam);
	const uint WM_SETTEXT = 0x000C, WM_GETTEXT = 0x000D, WM_COMMAND = 0x0111, WM_CHAR = 0x0102, WM_KEYDOWN = 0x0100, WM_KEYUP = 0x0101, BM_CLICK = 0x00F5;
	const int VK_RETURN = 0x0D;
	static string Class(IntPtr hwnd) { var name = new StringBuilder(256); GetClassName(hwnd, name, 256); return name.ToString(); }
	public static IntPtr Dialog(string title) {
		IntPtr found = IntPtr.Zero;
		EnumWindows((hwnd, param) => {
			if (Class(hwnd) != "#32770" || !IsWindowVisible(hwnd)) return true;
			if (Text(hwnd).Trim() != title) return true;
			found = hwnd;
			return false;
		}, IntPtr.Zero);
		return found;
	}
	public static IntPtr FolderBox(IntPtr dialog) {
		IntPtr byId = IntPtr.Zero, comboEx = IntPtr.Zero;
		EnumChildWindows(dialog, (hwnd, param) => {
			string cls = Class(hwnd);
			int id = GetDlgCtrlID(hwnd);
			if (cls == "Edit" && id == 1152 && byId == IntPtr.Zero) byId = hwnd;
			if (cls == "ComboBoxEx32" && id == 1148 && comboEx == IntPtr.Zero) comboEx = hwnd;
			return true;
		}, IntPtr.Zero);
		if (byId != IntPtr.Zero) return byId;
		if (comboEx == IntPtr.Zero) return IntPtr.Zero;
		IntPtr combo = FindWindowEx(comboEx, IntPtr.Zero, "ComboBox", null);
		return combo == IntPtr.Zero ? IntPtr.Zero : FindWindowEx(combo, IntPtr.Zero, "Edit", null);
	}
	// Typed, not set: WM_CHAR per character makes the edit notify its owners as a keyboard does, so the dialog's own
	// model of the name follows (WM_SETTEXT changes only the text). Cleared first; returns what the box then holds.
	public static string TypeText(IntPtr edit, string value) {
		SendMessage(edit, WM_SETTEXT, IntPtr.Zero, "");
		foreach (char c in value) SendMessage(edit, WM_CHAR, (IntPtr)c, (IntPtr)1);
		var text = new StringBuilder(32768);
		SendMessage(edit, WM_GETTEXT, (IntPtr)32768, text);
		return text.ToString();
	}
	public static bool Click(IntPtr button) { return PostMessage(button, BM_CLICK, IntPtr.Zero, IntPtr.Zero); }
	public static bool Enter(IntPtr edit) {
		return PostMessage(edit, WM_KEYDOWN, (IntPtr)VK_RETURN, (IntPtr)1) && PostMessage(edit, WM_KEYUP, (IntPtr)VK_RETURN, (IntPtr)unchecked((int)0xC0000001));
	}
	public static IntPtr Button(IntPtr dialog, int id) { return GetDlgItem(dialog, id); }
	public static bool Command(IntPtr dialog, int id) { return PostMessage(dialog, WM_COMMAND, (IntPtr)id, IntPtr.Zero); }
	public static string Describe(IntPtr hwnd) { return Class(hwnd) + " id " + GetDlgCtrlID(hwnd); }
	public static string Text(IntPtr hwnd) { var text = new StringBuilder(512); GetWindowText(hwnd, text, 512); return text.ToString(); }
	[DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
	// Every visible top-level window with a title, and every #32770 one, as class, owning process and quoted title.
	public static string[] Windows() {
		var found = new System.Collections.Generic.List<string>();
		EnumWindows((hwnd, param) => {
			if (!IsWindowVisible(hwnd)) return true;
			string cls = Class(hwnd), title = Text(hwnd);
			if (title == "" && cls != "#32770") return true;
			uint pid;
			GetWindowThreadProcessId(hwnd, out pid);
			string name;
			try { name = System.Diagnostics.Process.GetProcessById((int)pid).ProcessName; } catch (Exception) { name = "?"; }
			found.Add(cls + " " + name + " " + pid + " '" + title + "'");
			return true;
		}, IntPtr.Zero);
		return found.ToArray();
	}
	// Every visible top-level #32770 window of one of the processes, owned windows included (EnumWindows lists them).
	public static IntPtr[] DialogsOf(int[] pids) {
		var found = new System.Collections.Generic.List<IntPtr>();
		EnumWindows((hwnd, param) => {
			if (!IsWindowVisible(hwnd) || Class(hwnd) != "#32770") return true;
			uint pid;
			GetWindowThreadProcessId(hwnd, out pid);
			if (Array.IndexOf(pids, (int)pid) >= 0) found.Add(hwnd);
			return true;
		}, IntPtr.Zero);
		return found.ToArray();
	}
	const uint TDM_CLICK_BUTTON = 0x0466;
	// A task dialog's button pressed by its id (TDM_CLICK_BUTTON), as the dialog's own click would.
	public static bool ClickTaskButton(IntPtr dialog, int id) { return PostMessage(dialog, TDM_CLICK_BUTTON, (IntPtr)id, IntPtr.Zero); }
	// The classes of the window's descendants, in order, for the log.
	public static string ChildClasses(IntPtr parent) {
		var found = new System.Collections.Generic.List<string>();
		EnumChildWindows(parent, (hwnd, param) => { found.Add(Class(hwnd)); return true; }, IntPtr.Zero);
		return string.Join(" ", found);
	}
	const uint BM_GETCHECK = 0x00F0;
	// The check state (0 off, 1 on) of the first Button among the dialog's descendants whose text, without its &
	// accelerator, starts with the prefix; -1 when there is none.
	public static int CheckState(IntPtr dialog, string prefix) {
		int state = -1;
		EnumChildWindows(dialog, (hwnd, param) => {
			if (Class(hwnd) != "Button" || !Text(hwnd).Replace("&", "").StartsWith(prefix)) return true;
			state = (int)SendMessage(hwnd, BM_GETCHECK, IntPtr.Zero, IntPtr.Zero);
			return false;
		}, IntPtr.Zero);
		return state;
	}
}
`

function chooserScript(title: string, dir: string): string {
	return `
Add-Type -TypeDefinition @'
${WIN32}
'@
$deadline = (Get-Date).AddSeconds(60)
$dialog = [IntPtr]::Zero
while ($dialog -eq [IntPtr]::Zero -and (Get-Date) -lt $deadline) {
	$dialog = [FilenE2eDialog]::Dialog(${psQuote(title)})
	if ($dialog -eq [IntPtr]::Zero) { Start-Sleep -Milliseconds 500 }
}
if ($dialog -eq [IntPtr]::Zero) { throw ${psQuote(`no #32770 window titled "${title}" within 60 s`)} }
"dialog: hwnd $dialog"
$edit = [IntPtr]::Zero
while ($edit -eq [IntPtr]::Zero -and (Get-Date) -lt $deadline) {
	$edit = [FilenE2eDialog]::FolderBox($dialog)
	if ($edit -eq [IntPtr]::Zero) { Start-Sleep -Milliseconds 500 }
}
$closed = $false
function Gone($seconds) {
	$until = (Get-Date).AddSeconds($seconds)
	while ((Get-Date) -lt $until) {
		if (-not [FilenE2eDialog]::IsWindow($dialog)) { return $true }
		Start-Sleep -Milliseconds 250
	}
	return $false
}
if ($edit -eq [IntPtr]::Zero) {
	"no Folder box (Edit 1152, or the Edit in ComboBoxEx32 1148) found"
} else {
	"folder box: $([FilenE2eDialog]::Describe($edit))"
	$read = [FilenE2eDialog]::TypeText($edit, ${psQuote(dir)})
	if ($read -ne ${psQuote(dir)}) {
		"the folder box reads back '$read' after typing"
	} else {
		"folder typed with WM_CHAR"
		$button = [FilenE2eDialog]::Button($dialog, 1)
		if ($button -ne [IntPtr]::Zero) {
			"Select Folder ($([FilenE2eDialog]::Describe($button))) clicked: $([FilenE2eDialog]::Click($button))"
			$closed = Gone 5
		}
		if (-not $closed) {
			"Enter in the folder box: $([FilenE2eDialog]::Enter($edit))"
			$closed = Gone 5
		}
		if (-not $closed) {
			"WM_COMMAND IDOK posted: $([FilenE2eDialog]::Command($dialog, 1))"
			$closed = Gone 5
		}
	}
}
if ($closed) { "the dialog closed"; exit 0 }
[void][FilenE2eDialog]::Command($dialog, 2)
throw 'the dialog was not answered; cancelled'
`
}

// Electron's task dialog gives the button at index i of showMessageBox's `buttons` the id 100 + i (kIDStart in
// shell/browser/ui/message_box_win.cc), unless its label, lowercased, is a common button's (MapToCommonID): that one is
// the common button, with its Win32 id. That holds only while the box leaves `noLink` unset; with `noLink: true` every
// button is 100 + i.
const TASK_DIALOG_FIRST_ID = 100
const COMMON_BUTTON_IDS: Readonly<Record<string, number>> = { ok: 1, cancel: 2, retry: 4, yes: 6, no: 7, close: 8 }

// The id TDM_CLICK_BUTTON presses `button` by.
export function taskDialogButtonId(button: MessageBoxButton): number {
	return COMMON_BUTTON_IDS[button.label.toLowerCase()] ?? TASK_DIALOG_FIRST_ID + button.index
}

// UI Automation rounds (500 ms apart) a lone box must read as no invokable element at all before it is pressed by id.
const UNREADABLE_ROUNDS = 4

// A message box main shows (dialog.showMessageBox: a task dialog, a #32770 window owned by the app's window or
// top-level), found by its window handle among the windows of `pids` (EnumWindows: walking UI Automation's tree from the
// desktop did not reach the quit prompt owned by the app's window), then read through UI Automation from that handle:
// its invokable element, of any control type, whose name, without its & accelerator, is the label (a custom label is a
// command link, whose name may go on with its note on a line of its own) is invoked. On the runners UI Automation reads
// the task dialog's buttons (DirectUIHWND, no window of their own) as nothing at all; when the only box of `pids` stays
// so for UNREADABLE_ROUNDS rounds, the button is pressed by its id (TDM_CLICK_BUTTON, taskDialogButtonId), once, and
// counts only once the box is gone. Waits up to `seconds`; when nothing was pressed, what each box of `pids` showed (its
// invokable elements and its child windows' classes) and the visible windows are listed.
function messageBoxScript(button: MessageBoxButton, pids: readonly number[], seconds: number): string {
	const id = taskDialogButtonId(button)

	return `
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
Add-Type -TypeDefinition @'
${WIN32}
'@
$label = ${psQuote(button.label)}
$pids = [int[]]@(${pids.map(String).join(", ")})
$A = [System.Windows.Automation.AutomationElement]
$scope = [System.Windows.Automation.TreeScope]
$invokable = New-Object System.Windows.Automation.PropertyCondition($A::IsInvokePatternAvailableProperty, $true)
$seen = @{}
$unread = @{}
$pressed = $false
$deadline = (Get-Date).AddSeconds(${String(seconds)})
while ((Get-Date) -lt $deadline) {
	$boxes = @([FilenE2eDialog]::DialogsOf($pids))
	foreach ($hwnd in $boxes) {
		# A window that closes meanwhile (ElementNotAvailable) is passed over; the next round looks again.
		try {
			$dialog = $A::FromHandle($hwnd)
			$names = @()
			foreach ($candidate in $dialog.FindAll($scope::Descendants, $invokable)) {
				$name = $candidate.Current.Name.Replace('&', '').Trim()
				$names += "$($candidate.Current.ControlType.ProgrammaticName) '$name'"
				if ($name -eq $label -or $name.StartsWith($label + [char]10) -or $name.StartsWith($label + [char]13)) {
					$candidate.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
					"clicked '$label' on '$($dialog.Current.Name)' (#32770 hwnd $hwnd of process $($dialog.Current.ProcessId))"
					exit 0
				}
			}
			$unread["$hwnd"] = if ($names.Count -eq 0) { 1 + [int]$unread["$hwnd"] } else { 0 }
			$seen["$hwnd"] = "box hwnd $hwnd '$([FilenE2eDialog]::Text($hwnd))': invokable [$($names -join ', ')]; child windows [$([FilenE2eDialog]::ChildClasses($hwnd))]"
		} catch [System.Windows.Automation.ElementNotAvailableException] {
			"a window closed while it was read"
		}
	}
	if (-not $pressed -and $boxes.Count -eq 1 -and [int]$unread["$($boxes[0])"] -ge ${String(UNREADABLE_ROUNDS)}) {
		$pressed = $true
		$box = $boxes[0]
		$posted = [FilenE2eDialog]::ClickTaskButton($box, ${String(id)})
		$until = (Get-Date).AddSeconds(5)
		while ([FilenE2eDialog]::IsWindow($box) -and (Get-Date) -lt $until) { Start-Sleep -Milliseconds 250 }
		if (-not [FilenE2eDialog]::IsWindow($box)) {
			"pressed '$label' on '$([FilenE2eDialog]::Text($box))' by its id ${String(id)} (TDM_CLICK_BUTTON; UI Automation read no buttons on #32770 hwnd $box); the box closed"
			exit 0
		}
		"TDM_CLICK_BUTTON ${String(id)} on hwnd $box (posted: $posted) left the box open"
	}
	Start-Sleep -Milliseconds 500
}
$seen.Values | ForEach-Object { $_ }
[FilenE2eDialog]::Windows() | ForEach-Object { "window $_" }
throw ${psQuote(`no message box with a "${button.label}" button on the app's windows within ${String(seconds)} s`)}
`
}

// The NSIS wizard an old release's update leaves open (LegacyPin.winUpdateWizard): its outer #32770 window, titled
// "<product> Setup" (the window's text is "<product> Setup " on Modern UI pages), whose button 1 reads Finish on its
// last page. One look, no waiting for the window to appear; when none is there, it lists the windows it saw.
export const UPDATE_WIZARD_TITLE = "Filen Setup"

export type WizardStep =
	| { kind: "none"; detail: string }
	| { kind: "page"; button: string }
	| { kind: "finished"; run: "checked" | "unchecked" | "absent"; detail: string }
	| { kind: "stuck"; detail: string }

// What finishWizardScript printed: its last line says what it found.
export function wizardStep(stdout: string): WizardStep {
	const lines = stdout
		.split(/\r?\n/)
		.map(line => line.trim())
		.filter(line => line !== "")
	const last = lines.at(-1) ?? ""
	const detail = lines.join("; ")

	if (last.startsWith("page ")) {
		return { kind: "page", button: last.slice("page ".length) }
	}

	if (last === "closed" || last === "open") {
		const run = lines.map(line => /^run (-?\d+)$/.exec(line)?.[1]).find(value => value !== undefined)
		const state = run === "1" ? "checked" : run === "0" ? "unchecked" : "absent"

		return last === "closed" ? { kind: "finished", run: state, detail } : { kind: "stuck", detail }
	}

	return { kind: "none", detail: lines.filter(line => line !== "none").join("; ") }
}

// Finish clicked as a user clicks it (BM_CLICK), else WM_COMMAND IDOK, each given 5 s to close the window.
function finishWizardScript(title: string): string {
	return `
Add-Type -TypeDefinition @'
${WIN32}
'@
$dialog = [FilenE2eDialog]::Dialog(${psQuote(title)})
if ($dialog -eq [IntPtr]::Zero) {
	$elevated = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
	"harness elevated: $elevated"
	[FilenE2eDialog]::Windows() | ForEach-Object { "window $_" }
	'none'
	exit 0
}
$button = [FilenE2eDialog]::Button($dialog, 1)
$label = if ($button -eq [IntPtr]::Zero) { '' } else { [FilenE2eDialog]::Text($button) }
if ($label.Replace('&', '') -ne 'Finish') { "page $label"; exit 0 }
"run $([FilenE2eDialog]::CheckState($dialog, 'Run '))"
function Gone($seconds) {
	$until = (Get-Date).AddSeconds($seconds)
	while ((Get-Date) -lt $until) {
		if (-not [FilenE2eDialog]::IsWindow($dialog)) { return $true }
		Start-Sleep -Milliseconds 250
	}
	return $false
}
"Finish clicked: $([FilenE2eDialog]::Click($button))"
$closed = Gone 5
if (-not $closed) {
	"WM_COMMAND IDOK posted: $([FilenE2eDialog]::Command($dialog, 1))"
	$closed = Gone 5
}
if ($closed) { 'closed' } else { 'open' }
`
}

export async function finishUpdateWizard(title = UPDATE_WIZARD_TITLE): Promise<WizardStep> {
	return wizardStep(await ps(`finish the "${title}" wizard`, finishWizardScript(title)))
}

// Every process running from an executable below `dir`, as "pid path".
export async function windowsProcessesUnder(dir: string): Promise<string[]> {
	const found = await ps(
		`list the processes under ${dir}`,
		`Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith(${psQuote(path.join(dir, path.sep))}, [System.StringComparison]::OrdinalIgnoreCase) } | ForEach-Object { "$($_.ProcessId) $($_.ExecutablePath)" }`
	)

	return found.split(/\r?\n/).filter(line => line.trim() !== "")
}

export const windowsOs: DesktopOs = {
	legacyDriveLive: true,
	async prepare() {
		// WER writes a full dump of a crashing Filen.exe here (<exe>.<pid>.dmp), at most ten.
		await ps(
			"register WER LocalDumps",
			`
$key = 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\Windows Error Reporting\\LocalDumps\\Filen.exe'
New-Item -Force -Path $key | Out-Null
New-Item -Force -ItemType Directory -Path ${psQuote(DUMP_DIR)} | Out-Null
Set-ItemProperty -Path $key -Name DumpFolder -Value ${psQuote(DUMP_DIR)} -Type ExpandString
Set-ItemProperty -Path $key -Name DumpType -Value 1 -Type DWord
Set-ItemProperty -Path $key -Name DumpCount -Value 10 -Type DWord
`
		)
	},

	async chooseDirectory(title, dir, evidence) {
		const result = await powershellBounded(chooserScript(title, dir), CHOOSER_TIMEOUT_MS, "the folder chooser")

		console.log(result.stdout.trim())

		if (result.status !== 0) {
			await windowsOs.screenDump(`${evidence}-failed.png`)
			output(result, `the "${title}" dialog`)
		}
	},

	async answerMessageBox(button, pids, timeoutMs, evidence) {
		const result = await powershellBounded(
			messageBoxScript(button, pids, Math.ceil(timeoutMs / 1000)),
			timeoutMs + TOOL_TIMEOUT_MS,
			"a message box"
		)

		console.log(result.stdout.trim())

		if (result.status !== 0) {
			await windowsOs.screenDump(`${evidence}-failed.png`)
		}

		return output(result, `the "${button.label}" message box`).split(/\r?\n/).at(-1) ?? ""
	},

	driveRoot: drive => (drive.driveLetter === null ? null : `${drive.driveLetter}:\\`),

	async driveMounted(root) {
		const format = await ps(
			"read the drive",
			`$drive = New-Object System.IO.DriveInfo(${psQuote(root)}); if ($drive.IsReady) { $drive.DriveFormat } else { '' }`
		)

		return format === "" ? null : format
	},

	async sha256Through(file, timeoutMs) {
		return (await ps(`hash ${file}`, `(Get-FileHash -Algorithm SHA256 -LiteralPath ${psQuote(file)}).Hash`, timeoutMs)).toLowerCase()
	},

	// DPAPI keeps nothing in a store: Chromium's key is userData/Local State's os_crypt.encrypted_key, bound to the user.
	async secretStoreItems(userData) {
		const localState = path.join(userData, "Local State")

		if (!existsSync(localState)) {
			return []
		}

		const state = JSON.parse(readFileSync(localState, "utf8")) as { os_crypt?: { encrypted_key?: unknown } }

		return typeof state.os_crypt?.encrypted_key === "string" ? ["Local State os_crypt.encrypted_key (DPAPI)"] : []
	},

	async processStartMs(pid) {
		return Number(
			await ps("read a start time", `([DateTimeOffset](Get-Process -Id ${String(pid)}).StartTime).ToUnixTimeMilliseconds()`)
		)
	},

	async crashReport(executable, pid) {
		const name = `${path.basename(executable)}.${String(pid)}.dmp`
		const file = path.join(DUMP_DIR, name)

		return existsSync(file) ? `${name}: ${String(statSync(file).size)} bytes (WER full dump in ${DUMP_DIR})` : null
	},

	async screenDump(file) {
		await powershellBounded(
			`
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
$area = [System.Windows.Forms.SystemInformation]::VirtualScreen
$bitmap = New-Object System.Drawing.Bitmap $area.Width, $area.Height
[System.Drawing.Graphics]::FromImage($bitmap).CopyFromScreen($area.Left, $area.Top, 0, 0, $bitmap.Size)
$bitmap.Save(${psQuote(file)}, [System.Drawing.Imaging.ImageFormat]::Png)
`,
			TOOL_TIMEOUT_MS
		)
	},

	// No signals: closing the main window is the user's quit while minimizeToTray is off (the window then quits the
	// app). A process without a window to close cannot be quit gracefully here.
	async requestQuit(pids) {
		for (const pid of pids) {
			const closed = await ps(
				"close the window",
				`$p = Get-Process -Id ${String(pid)} -ErrorAction SilentlyContinue; if ($null -eq $p) { 'gone' } else { [string]$p.CloseMainWindow() }`
			)

			if (closed === "False") {
				fail(`process ${String(pid)} has no window to close`)
			}
		}
	},

	// The installed uninstaller as Add or Remove Programs runs it (silently, without --updated, so it deletes the app
	// data); `_?=` keeps it in place and synchronous.
	async uninstall(target) {
		const installDir = path.dirname(target.executable)
		const uninstaller = path.join(installDir, "Uninstall Filen.exe")

		await ps(
			"run the uninstaller",
			`$p = Start-Process -FilePath ${psQuote(uninstaller)} -ArgumentList ${psQuote(`/S _?=${installDir}`)} -Wait -PassThru; "exit $($p.ExitCode)"`,
			5 * 60 * 1000
		)

		const left = [
			...(existsSync(target.executable) ? [target.executable] : []),
			...((await target.registeredVersion()) === null ? [] : ["the uninstall entry"]),
			...(existsSync(target.userData) ? [target.userData] : []),
			...(existsSync(installDir) ? readdirSync(installDir).filter(name => name !== "Uninstall Filen.exe") : [])
		]

		if (left.length > 0) {
			fail(`left after the uninstaller: ${left.join(", ")}`)
		}

		return "the NSIS uninstaller removed the app, its uninstall entry and its app data"
	},

	appProcesses: async target => windowsProcessesUnder(path.dirname(target.executable)),

	async forceKill(pids) {
		for (const pid of pids) {
			await powershellBounded(`taskkill.exe /F /T /PID ${String(pid)} | Out-Null`, TOOL_TIMEOUT_MS, "taskkill")
		}
	},

	// The old client mounted on a drive letter (its default X:); 4.x imports the letter.
	legacyDrive: () => ({ setting: "X:", root: "X:\\" })
}
