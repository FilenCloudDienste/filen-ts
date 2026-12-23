import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { mkdir, rm, writeFile } from "node:fs/promises"
import path from "node:path"

// Linux has no login-item API; desktop environments start what an XDG autostart entry names.
// https://specifications.freedesktop.org/autostart-spec/latest/

// Named after the app's .desktop file (desktopVariant.ts desktopName), so each identity has its own entry.
export function autostartFile(configHome: string | undefined, home: string, desktopName: string): string {
	return path.join(configHome !== undefined && configHome.length > 0 ? configHome : path.join(home, ".config"), "autostart", desktopName)
}

// Exec quoting from the Desktop Entry spec: an argument with reserved characters is double-quoted with ", `, $ and \
// backslash-escaped; the value as a whole then gets string escaping (\ doubled) and % doubled (field codes).
function execArg(arg: string): string {
	return /^[\w/.,:+=@-]+$/.test(arg) ? arg : `"${arg.replace(/["`$\\]/g, character => `\\${character}`)}"`
}

function execValue(command: readonly string[]): string {
	return command.map(execArg).join(" ").replace(/\\/g, "\\\\").replace(/%/g, "%%")
}

export function autostartEntry(command: readonly string[], name: string): string {
	return [
		"[Desktop Entry]",
		"Type=Application",
		`Name=${name}`,
		`Exec=${execValue(command)}`,
		"Terminal=false",
		"X-GNOME-Autostart-enabled=true",
		""
	].join("\n")
}

export async function setAutostart(file: string, name: string, command: readonly string[] | null): Promise<void> {
	if (command === null) {
		await rm(file, { force: true })

		return
	}

	await mkdir(path.dirname(file), { recursive: true })
	await writeFile(file, autostartEntry(command, name))
}

// An entry up to the program of its first Exec key ([Desktop Entry] is a file's first group), and that program as
// execValue writes it: quoted, every backslash of the quoting doubled, or bare. A program quoted or escaped another way
// does not match, nor does a later Exec in its place.
const EXEC_PROGRAM = /^((?:(?!Exec[ \t]*=)[^\n]*\n)*Exec[ \t]*=[ \t]*)("(?:[^"\\\n]|\\\\(?:\\\\|[^\\\n]))*"|[^\s"\\]+)(?=\s|$)/

// The program an entry starts, the inverse of execValue. null for an Exec it could not have written.
export function autostartProgram(entry: string): string | null {
	const token = EXEC_PROGRAM.exec(entry)?.[2]

	if (token === undefined) {
		return null
	}

	const arg = token.replace(/%%/g, "%").replace(/\\\\/g, "\\")

	return arg.startsWith('"') ? arg.slice(1, -1).replace(/\\(.)/g, "$1") : arg
}

// Points an entry whose program is gone (an AppImage moved by hand, or renamed by its own update) at `program`; true
// when it did. Everything else in the entry stays, as desktop environments disable one in place (Hidden,
// X-GNOME-Autostart-enabled). A program that is still there stays too: it may be another copy of the app. Synchronous,
// as an update that installs on quit renames the AppImage while the app exits.
export function repairAutostart(file: string, program: string): boolean {
	if (!existsSync(file)) {
		return false
	}

	const entry = readFileSync(file, "utf8")
	const current = autostartProgram(entry)

	if (current === null || !path.isAbsolute(current) || existsSync(current)) {
		return false
	}

	writeFileSync(
		file,
		entry.replace(EXEC_PROGRAM, (_match, before: string) => `${before}${execValue([program])}`)
	)

	return true
}
