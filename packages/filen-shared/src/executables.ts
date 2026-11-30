import { extensionOf } from "./fileExtensions"

// Extensions that run code when opened (lowercase, no dot): the page asks before opening such a file in the default app.
export const EXECUTABLE_EXTENSIONS: ReadonlySet<string> = new Set([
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
])

// Whether `name`'s last extension is executable, case-insensitively. Trailing dots and spaces are dropped first, as
// Windows drops them when it opens the file ("setup.exe." runs as "setup.exe").
export function isExecutableName(name: string): boolean {
	return EXECUTABLE_EXTENSIONS.has(extensionOf(name.replace(/[. ]+$/, "")))
}
