import { extensionOf } from "./fileExtensions"

// Extensions (lowercase, no dot) the page asks about every time before opening a file in the default app. An extension
// belongs here when opening a file with it on Windows, macOS or Linux can execute code, install software, or mount an
// image or otherwise escape Mark-of-the-Web.
export const EXECUTABLE_EXTENSIONS: ReadonlySet<string> = new Set([
	// Windows
	"exe",
	"msi",
	"msp",
	"mst",
	"bat",
	"cmd",
	"com",
	"scr",
	"pif",
	"scf",
	"url",
	"cpl",
	"msc",
	"lnk",
	"reg",
	"inf",
	"chm",
	"hta",
	"js",
	"jse",
	"vbs",
	"vbe",
	"wsf",
	"wsh",
	"ws",
	"wsc",
	"ps1",
	"ps1xml",
	"ps2",
	"psc1",
	"psm1",
	"psd1",
	"msh",
	"msh1",
	"msh2",
	"mshxml",
	"application",
	"appref-ms",
	"gadget",
	"settingcontent-ms",
	"xbap",
	"jnlp",
	"jar",
	"appx",
	"msix",
	"appxbundle",
	"msixbundle",
	"diagcab",
	"library-ms",
	"iso",
	"img",
	"vhd",
	"vhdx",
	"xll",
	"py",
	"pyw",
	"pl",
	"rb",
	// macOS
	"app",
	"command",
	"tool",
	"terminal",
	"workflow",
	"action",
	"pkg",
	"mpkg",
	"dmg",
	"fileloc",
	"inetloc",
	"webloc",
	// Linux
	"appimage",
	"desktop",
	"run",
	"bin",
	"deb",
	"rpm",
	"snap",
	"flatpakref",
	"sh",
	"bash",
	"zsh",
	"fish",
	"csh",
	"ksh"
])

// Whether `name` is executable by its last extension, case-insensitively, as Windows reads the name: an NTFS stream
// suffix (from the first ":", as in "setup.exe::$DATA") is dropped, then trailing dots and spaces ("setup.exe. " runs
// as "setup.exe").
export function isExecutableName(name: string): boolean {
	const colon = name.indexOf(":")

	return EXECUTABLE_EXTENSIONS.has(extensionOf((colon === -1 ? name : name.slice(0, colon)).replace(/[. ]+$/, "")))
}
