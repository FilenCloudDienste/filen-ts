import { describe, expect, it } from "vitest"
import { EXECUTABLE_EXTENSIONS, isExecutableName } from "@filen/shared"

describe("isExecutableName", () => {
	it("holds the lowercase, dot-less list", () => {
		expect([...EXECUTABLE_EXTENSIONS].sort()).toEqual(
			[
				"exe",
				"msi",
				"bat",
				"cmd",
				"com",
				"scr",
				"ps1",
				"vbs",
				"vbe",
				"js",
				"jse",
				"wsf",
				"wsh",
				"hta",
				"cpl",
				"msc",
				"jar",
				"lnk",
				"reg",
				"app",
				"command",
				"sh",
				"pkg",
				"dmg",
				"appimage"
			].sort()
		)
	})

	it("recognises executables case-insensitively by the last extension", () => {
		expect(isExecutableName("setup.exe")).toBe(true)
		expect(isExecutableName("Setup.EXE")).toBe(true)
		expect(isExecutableName("tool.AppImage")).toBe(true)
		expect(isExecutableName("invoice.pdf.exe")).toBe(true)
		expect(isExecutableName("setup.exe.pdf")).toBe(false)
		expect(isExecutableName("notes.txt")).toBe(false)
		expect(isExecutableName("exe")).toBe(false)
		expect(isExecutableName(".bashrc")).toBe(false)
	})

	it("ignores the trailing dots and spaces Windows strips", () => {
		expect(isExecutableName("setup.exe.")).toBe(true)
		expect(isExecutableName("setup.exe . ")).toBe(true)
	})
})
