import { describe, expect, it } from "vitest"
import { EXECUTABLE_EXTENSIONS, isExecutableName } from "@filen/shared"

const REQUIRED = [
	// Windows
	"exe msi bat cmd com scr ps1 vbs vbe js jse wsf wsh hta cpl msc jar lnk reg",
	"pif scf url msp mst application appref-ms gadget ws wsc psc1 psm1 psd1 ps1xml ps2 msh msh1 msh2 mshxml settingcontent-ms",
	"chm inf xbap jnlp appx msix appxbundle msixbundle diagcab library-ms iso img vhd vhdx py pyw pl rb xll",
	"vb sct shb shs hlp ins isp prf ops vsmacros cer crt",
	"accdb accde accda accdr accdt mdb mde ade adp mda mdn mdt mdw mdz",
	"website msu appinstaller rdp vsix searchconnector-ms ppkg pyc pyo pyz pyzw rbw ahk",
	"ps2xml psc2 msh1xml msh2xml bas cnt der hpj its mad maf mag mam maq mar mas mat mau mav maw xnk vsw plg prg pcd",
	// macOS
	"app command pkg dmg tool terminal workflow action mpkg fileloc inetloc webloc scpt scptd applescript mobileconfig",
	"udif sparseimage asif cdr dvdr toast",
	// Linux
	"appimage sh desktop run bin deb rpm snap flatpak flatpakref bash zsh fish csh ksh"
].flatMap(line => line.split(" "))

describe("isExecutableName", () => {
	it("holds every required type, lowercase and dot-less", () => {
		for (const extension of REQUIRED) {
			expect(EXECUTABLE_EXTENSIONS.has(extension), extension).toBe(true)
		}

		for (const extension of EXECUTABLE_EXTENSIONS) {
			expect(extension).toBe(extension.toLowerCase())
			expect(extension.startsWith(".")).toBe(false)
		}

		expect(EXECUTABLE_EXTENSIONS.size).toBe(new Set(REQUIRED).size)
	})

	it("recognises executables case-insensitively by the last extension", () => {
		expect(isExecutableName("setup.exe")).toBe(true)
		expect(isExecutableName("Setup.EXE")).toBe(true)
		expect(isExecutableName("tool.AppImage")).toBe(true)
		expect(isExecutableName("install.appref-ms")).toBe(true)
		expect(isExecutableName("Setup.SearchConnector-ms")).toBe(true)
		expect(isExecutableName("intranet.website")).toBe(true)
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

	it("reads a long run of dots and spaces in linear time", () => {
		const run = " .".repeat(200_000)
		const started = performance.now()

		expect(isExecutableName(`a${run}b`)).toBe(false)
		expect(isExecutableName(`setup.exe${run}`)).toBe(true)
		expect(isExecutableName(`a${run}b:c${run}d`)).toBe(false)
		expect(isExecutableName(`a${run}:setup.exe${run}`)).toBe(true)
		expect(performance.now() - started).toBeLessThan(1000)
	})

	it("reads a name with a colon both as an NTFS stream and as a plain name", () => {
		expect(isExecutableName("setup.exe:x")).toBe(true)
		expect(isExecutableName("setup.exe::$DATA")).toBe(true)
		expect(isExecutableName("setup.exe. :x")).toBe(true)
		expect(isExecutableName("notes.txt:evil.exe")).toBe(true)
		expect(isExecutableName("Report 12:30.command")).toBe(true)
		expect(isExecutableName("Report 12:30:15.sh. ")).toBe(true)
		expect(isExecutableName("Report 12:30.pdf")).toBe(false)
		expect(isExecutableName("a:b")).toBe(false)
	})
})
