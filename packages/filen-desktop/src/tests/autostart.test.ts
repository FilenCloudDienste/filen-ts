import { describe, expect, it } from "vitest"
import { autostartEntry, autostartFile } from "../main/autostart.ts"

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
