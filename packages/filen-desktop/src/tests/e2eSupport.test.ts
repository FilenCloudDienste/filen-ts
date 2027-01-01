import { describe, expect, it } from "vitest"
import {
	encodePowerShell,
	leftoverInstallers,
	onTimeout,
	powershellErrorText,
	type ProcessRow,
	processTree,
	psQuote,
	stuckUninstallerCheck,
	waitFor
} from "../../scripts/ci/support.ts"

describe("encodePowerShell", () => {
	it("round-trips the script as UTF-16LE base64, stopping on errors and exiting 0 after it", () => {
		const script = "(Get-AuthenticodeSignature -FilePath 'C:\\Program Files\\Filen\\Filen.exe').Status; \"$($p.DisplayVersion)|`t\""
		const decoded = Buffer.from(encodePowerShell(script), "base64").toString("utf16le")
		const lines = decoded.split("\n")

		expect(lines[0]).toBe("$ErrorActionPreference = 'Stop'")
		expect(lines).toContain(script)
		expect(lines.indexOf(script)).toBeLessThan(lines.indexOf("exit 0"))
		expect(decoded.endsWith("exit 0\n")).toBe(true)
		expect(encodePowerShell(script)).toMatch(/^[A-Za-z0-9+/]+=*$/)
	})
})

describe("psQuote", () => {
	it("makes a single-quoted literal that keeps quotes, dollars and backticks as they are", () => {
		expect(psQuote("C:\\Users\\runner\\it's $HOME `n")).toBe("'C:\\Users\\runner\\it''s $HOME `n'")
	})
})

describe("powershellErrorText", () => {
	it("reads the error records out of PowerShell's CLIXML stderr", () => {
		const clixml =
			'#< CLIXML\r\n<Objs Version="1.1.0.1" xmlns="http://schemas.microsoft.com/powershell/2004/04"><S S="Error">no dialog titled &apos;x&apos;_x000D__x000A_</S>' +
			'<S S="Error">At line:3 char:1 &lt;here&gt;_x000D__x000A_</S></Objs>'

		expect(powershellErrorText(clixml)).toBe("no dialog titled 'x'\r\nAt line:3 char:1 <here>")
		expect(powershellErrorText("plain text\n")).toBe("plain text")
		// A resident host's stderr: the header, then a native command's own text.
		expect(powershellErrorText('#< CLIXML\r\nERROR: The process "42" not found.\r\n')).toBe('ERROR: The process "42" not found.')
	})
})

describe("onTimeout", () => {
	it("stands for the value when the wait timed out", async () => {
		await expect(waitFor("never", 0, () => null).catch(onTimeout(false))).resolves.toBe(false)
	})

	it("lets the probe's own error through", async () => {
		const probe = () => {
			throw new Error("EACCES: permission denied, scandir '/Volumes/x/.Spotlight-V100'")
		}

		await expect(waitFor("a file", 1000, probe).catch(onTimeout(false))).rejects.toThrow("EACCES")
	})
})

describe("an update stuck in the old version's uninstaller", () => {
	const installDir = "C:\\Program Files\\Filen"
	const cache = "C:\\Users\\runner\\AppData\\Local\\@filendesktop-updater"
	const row = (pid: number, ppid: number, created: string, name: string, cmd: string): ProcessRow => ({
		pid,
		ppid,
		created,
		cpu: 1,
		name,
		cmd
	})
	const installer = row(
		200,
		100,
		"2026-01-01T10:00:00.0000000Z",
		"Filen_win_arm64.exe",
		`"${cache}\\pending\\Filen_win_arm64.exe" --updated /S --force-run `
	)
	const uninstaller = row(
		300,
		200,
		"2026-01-01T10:00:10.0000000Z",
		"old-uninstaller.exe",
		`"C:\\Temp\\nsm1.tmp\\old-uninstaller.exe" /S /KEEP_APP_DATA /allusers --updated _?=${installDir}`
	)
	const check = row(
		400,
		300,
		"2026-01-01T10:00:16.0000000Z",
		"powershell.exe",
		`"powershell.exe" -NoProfile -NonInteractive -C "if ((Get-CimInstance -ClassName Win32_Process | ? {$_.Path.StartsWith('${installDir}')}).Count -gt 0) { exit 0 } else { exit 1 }"`
	)
	const others = [
		// The harness's own PowerShell names the cache and the install in its command line too.
		row(1, 0, "2026-01-01T09:00:00.0000000Z", "powershell.exe", `powershell.exe -C "... '${cache}' ... '${installDir}'"`),
		row(2, 0, "2026-01-01T09:00:00.0000000Z", "explorer.exe", "explorer.exe"),
		row(3, 0, "2026-01-01T09:00:00.0000000Z", "Filen_win_arm64.exe", "D:\\release\\Filen_win_arm64.exe /S")
	]
	const at = (seconds: number) => Date.parse("2026-01-01T10:00:16.0000000Z") + seconds * 1000

	it("finds the installer and the uninstaller an update left running, and nobody else", () => {
		expect(leftoverInstallers([...others, installer, uninstaller, check], installDir, cache)).toEqual([200, 300])
		// The installer ended, its uninstaller went on.
		expect(leftoverInstallers([...others, uninstaller, check], installDir, cache)).toEqual([300])
		expect(leftoverInstallers(others, installDir, cache)).toEqual([])
	})

	it("finds the uninstaller's process check once it ran for so long, and no other PowerShell", () => {
		const rows = [...others, installer, uninstaller, check]

		expect(stuckUninstallerCheck(rows, 120_000, at(121))).toEqual(check)
		expect(stuckUninstallerCheck(rows, 120_000, at(119))).toBeNull()
		// The new version's installer bounds its own check.
		expect(stuckUninstallerCheck([...others, installer, { ...check, ppid: 200 }], 120_000, at(600))).toBeNull()
		// The uninstaller's pid was reused after the check started.
		expect(
			stuckUninstallerCheck([...others, { ...uninstaller, created: "2026-01-01T10:05:00.0000000Z" }, check], 120_000, at(600))
		).toBeNull()
	})
})

describe("processTree", () => {
	const row = (pid: number, ppid: number, created: string | null, name: string, cmd = `${name} --secret`): ProcessRow => ({
		pid,
		ppid,
		created,
		cpu: pid / 100,
		name,
		cmd
	})
	const rows: ProcessRow[] = [
		row(4, 0, null, "System", ""),
		row(500, 4, "2026-01-01T10:00:00.0000000Z", "services.exe"),
		row(100, 500, "2026-01-01T10:00:00.0000000Z", "elevate.exe"),
		row(200, 100, "2026-01-01T10:00:01.0000000Z", "Filen_win_arm64.exe"),
		row(300, 200, "2026-01-01T10:00:02.0000000Z", "powershell.exe"),
		row(301, 200, "2026-01-01T10:00:03.0000000Z", "old-uninstaller.exe"),
		row(400, 301, "2026-01-01T10:00:04.0000000Z", "cmd.exe"),
		// Its parent pid was reused by the installer after it started: no child of it.
		row(600, 200, "2026-01-01T09:00:00.0000000Z", "unrelated.exe")
	]

	it("lists the roots' descendants under their parents with command lines, and nothing else", () => {
		const tree = processTree(rows, [{ pid: 100, created: "2026-01-01T10:00:00.0000000Z" }])

		expect(tree.split("\n")).toEqual([
			"100 parent 500 started 2026-01-01T10:00:00.0000000Z cpu 1.00s elevate.exe: elevate.exe --secret",
			"  200 parent 100 started 2026-01-01T10:00:01.0000000Z cpu 2.00s Filen_win_arm64.exe: Filen_win_arm64.exe --secret",
			"    300 parent 200 started 2026-01-01T10:00:02.0000000Z cpu 3.00s powershell.exe: powershell.exe --secret",
			"    301 parent 200 started 2026-01-01T10:00:03.0000000Z cpu 3.01s old-uninstaller.exe: old-uninstaller.exe --secret",
			"      400 parent 301 started 2026-01-01T10:00:04.0000000Z cpu 4.00s cmd.exe: cmd.exe --secret"
		])
		expect(tree).not.toContain("services.exe")
		expect(tree).not.toContain("unrelated.exe")
	})

	it("lists a root below another root once, under it, and names a root that is gone", () => {
		const tree = processTree(rows, [
			{ pid: 200, created: null },
			{ pid: 100, created: null },
			{ pid: 999, created: null }
		])
		const lines = tree.split("\n")

		expect(lines.filter(line => line.includes(" Filen_win_arm64.exe"))).toEqual([
			"  200 parent 100 started 2026-01-01T10:00:01.0000000Z cpu 2.00s Filen_win_arm64.exe: Filen_win_arm64.exe --secret"
		])
		expect(lines[0]).toMatch(/^100 /)
		expect(lines.at(-1)).toBe("999 gone")
	})

	it("ends on a parent cycle and on a process that names itself as parent", () => {
		const cyclic = [row(1, 2, null, "a.exe"), row(2, 1, null, "b.exe"), row(3, 3, null, "self.exe")]

		expect(
			processTree(cyclic, [
				{ pid: 1, created: null },
				{ pid: 3, created: null }
			]).split("\n")
		).toEqual([
			"1 parent 2 started ? cpu 0.01s a.exe: a.exe --secret",
			"  2 parent 1 started ? cpu 0.02s b.exe: b.exe --secret",
			"3 parent 3 started ? cpu 0.03s self.exe: self.exe --secret"
		])
	})

	it("names a root gone when another process now has its pid, printing nothing of that process", () => {
		const tree = processTree(rows, [
			{ pid: 200, created: "2026-01-01T09:59:00.0000000Z" },
			{ pid: 200, created: "2026-01-01T10:00:01.0000000Z" }
		])

		expect(tree.split("\n")[0]).toBe("200 started 2026-01-01T09:59:00.0000000Z gone")
		expect(tree.split("\n")[1]).toMatch(/^200 parent 100 /)
		expect(processTree(rows, [{ pid: 300, created: "2026-01-01T11:00:00.0000000Z" }])).toBe(
			"300 started 2026-01-01T11:00:00.0000000Z gone"
		)
	})

	it("prints no command line when a process has none", () => {
		expect(processTree(rows, [{ pid: 4, created: null }])).toMatch(/^4 parent 0 started \? cpu 0\.04s System$/m)
	})
})
