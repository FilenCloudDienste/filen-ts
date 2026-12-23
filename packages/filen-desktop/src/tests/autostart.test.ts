import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { autostartEntry, autostartFile, autostartProgram, repairAutostart, setAutostart } from "../main/autostart.ts"

describe("autostartFile", () => {
	it("lives in XDG_CONFIG_HOME/autostart, else ~/.config/autostart", () => {
		expect(autostartFile("/cfg", "/home/u", "Filen.desktop")).toBe("/cfg/autostart/Filen.desktop")
		expect(autostartFile(undefined, "/home/u", "Filen.desktop")).toBe("/home/u/.config/autostart/Filen.desktop")
		expect(autostartFile("", "/home/u", "Filen.desktop")).toBe("/home/u/.config/autostart/Filen.desktop")
	})
})

describe("autostartEntry", () => {
	it("starts the app hidden", () => {
		expect(autostartEntry(["/opt/Filen/Filen", "--hidden"], "Filen")).toContain("\nExec=/opt/Filen/Filen --hidden\n")
	})

	it("quotes and escapes arguments per the Desktop Entry spec", () => {
		expect(autostartEntry(["/home/u/My Apps/Filen.AppImage", "--hidden"], "Filen")).toContain(
			'\nExec="/home/u/My Apps/Filen.AppImage" --hidden\n'
		)
		expect(autostartEntry(['/a"b$c/100%', "--hidden"], "Filen")).toContain('\nExec="/a\\\\"b\\\\$c/100%%" --hidden\n')
	})
})

describe("autostartProgram", () => {
	it.each([
		"/opt/Filen/Filen",
		"/home/u/My Apps/Filen.AppImage",
		"/home/ü/Filen.AppImage",
		'/a"b$c`d/100%/Filen',
		"/tail\\",
		'/a\\"b\\\\c/$&',
		"/%%/%f"
	])("reads back the program an entry was written with: %s", program => {
		expect(autostartProgram(autostartEntry([program, "--hidden"], "Filen"))).toBe(program)
	})

	it.each([
		"[Desktop Entry]\nName=Filen\n",
		"[Desktop Entry]\nExec=\n",
		'[Desktop Entry]\nExec="/a/b --hidden\n',
		// Escaped or partly quoted by hand: not a truncated program.
		"[Desktop Entry]\nExec=/a/My\\\\ Apps/Filen --hidden\n",
		'[Desktop Entry]\nExec=/a/My" "Apps/Filen --hidden\n',
		'[Desktop Entry]\nExec="/a/My Apps"/Filen --hidden\n'
	])("reads nothing from an entry without a readable Exec: %j", entry => {
		expect(autostartProgram(entry)).toBeNull()
	})

	it.each(["\n", "\r\n", ""])("reads a program that ends its line with %j", end => {
		expect(autostartProgram(`[Desktop Entry]\nExec=/opt/Filen/Filen${end}`)).toBe("/opt/Filen/Filen")
	})
})

describe("repairAutostart", () => {
	let dir: string
	let file: string

	beforeEach(() => {
		dir = mkdtempSync(path.join(os.tmpdir(), "filen-autostart-"))
		file = path.join(dir, "Filen.desktop")
	})

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true })
	})

	it("names the moved program", async () => {
		await setAutostart(file, "Filen", [path.join(dir, "Filen-4.0.0.AppImage"), "--hidden"])

		expect(repairAutostart(file, "/home/u/My $& Apps/100%/Filen.AppImage")).toBe(true)
		expect(readFileSync(file, "utf8")).toBe(autostartEntry(["/home/u/My $& Apps/100%/Filen.AppImage", "--hidden"], "Filen"))
	})

	it("changes only the program, so an entry the desktop environment disabled stays disabled", () => {
		const entry = (program: string): string =>
			[
				"[Desktop Entry]",
				"Type=Application",
				"Hidden=true",
				`Exec = ${program} --hidden --other "x y"`,
				"X-GNOME-Autostart-enabled=false",
				"X-GNOME-Autostart-Delay=20",
				"Actions=New",
				"",
				"[Desktop Action New]",
				"Exec=/gone/Filen.AppImage --new",
				""
			].join("\n")

		writeFileSync(file, entry('"/gone/My Apps/Filen.AppImage"'))

		expect(repairAutostart(file, "/opt/Filen/Filen")).toBe(true)
		expect(readFileSync(file, "utf8")).toBe(entry("/opt/Filen/Filen"))
	})

	it("leaves an entry whose program is still there, or is not a path", async () => {
		const other = path.join(dir, "Other copy.AppImage")

		writeFileSync(other, "")

		for (const program of [other, "filen"]) {
			await setAutostart(file, "Filen", [program, "--hidden"])

			expect(repairAutostart(file, "/opt/Filen/Filen")).toBe(false)
			expect(readFileSync(file, "utf8")).toBe(autostartEntry([program, "--hidden"], "Filen"))
		}
	})

	it("leaves an Exec it cannot read whole", () => {
		const entry =
			"[Desktop Entry]\nExec=/gone/My\\\\ Apps/Filen.AppImage --hidden\n\n[Desktop Action New]\nExec=/gone/Filen.AppImage --new\n"

		writeFileSync(file, entry)

		expect(repairAutostart(file, "/opt/Filen/Filen")).toBe(false)
		expect(readFileSync(file, "utf8")).toBe(entry)
	})

	it("never creates an entry the user removed", () => {
		expect(repairAutostart(file, "/opt/Filen/Filen")).toBe(false)
		expect(existsSync(file)).toBe(false)
	})
})
