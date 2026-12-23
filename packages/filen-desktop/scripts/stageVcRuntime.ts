import { spawnSync } from "node:child_process"
import { copyFileSync, existsSync, globSync, readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { stagedDirName } from "../src/shared/buildLayout.ts"
import { nativeArchOf, type NativeArch } from "./nativeArch.ts"
import { ARCHS, packageDir } from "./paths.ts"
import { peImports } from "./peImports.ts"

// Copies the Visual C++ runtime DLLs the staged Windows modules import (vcruntime140.dll, msvcp140.dll and, on x64,
// vcruntime140_1.dll) from Visual Studio's redistributable directory beside each of them: Windows ships only the
// Universal CRT, and Node loads an addon with its own directory searched for what it imports, not Filen.exe's. Which
// DLLs go where is read from the modules' import tables. Runs after every other staging script, as stageNapi and
// stageLlama replace the directories. A no-op off Windows.
//
//   node scripts/stageVcRuntime.ts

const MODULE = /\.(?:node|dll|exe)$/i
const VC_RUNTIME = /^(?:vcruntime|msvcp|concrt|vccorlib|vcomp)\d.*\.dll$/i

// The runtime DLLs imported by a module under `root` but not in that module's own directory, by the path each belongs at.
export function missingVcRuntime(root: string): string[] {
	if (!existsSync(root)) {
		return []
	}

	const missing = new Set<string>()
	const modules = readdirSync(root, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile() && MODULE.test(entry.name))
	const present = new Set(modules.map(entry => path.join(entry.parentPath, entry.name.toLowerCase())))

	for (const entry of modules) {
		const file = path.join(entry.parentPath, entry.name)

		for (const name of importsOf(file)) {
			const dll = path.join(entry.parentPath, name.toLowerCase())

			if (VC_RUNTIME.test(name) && !present.has(dll)) {
				missing.add(dll)
			}
		}
	}

	return [...missing]
}

function importsOf(file: string): string[] {
	try {
		return peImports(readFileSync(file))
	} catch (error) {
		throw new Error(`Cannot read the imports of ${file}`, { cause: error })
	}
}

// Copies from `crtDir` until nothing under `root` misses a runtime DLL: msvcp140.dll imports vcruntime140.dll itself.
export function addVcRuntime(root: string, crtDir: string, arch: NativeArch): void {
	for (let missing = missingVcRuntime(root); missing.length > 0; missing = missingVcRuntime(root)) {
		for (const target of missing) {
			const source = path.join(crtDir, path.basename(target))

			if (!existsSync(source)) {
				throw new Error(`No ${source}, which a module in ${path.dirname(target)} imports`)
			}

			if (nativeArchOf(source) !== arch) {
				throw new Error(`${source} is not ${arch}`)
			}

			copyFileSync(source, target)
		}
	}
}

// The runtime must be at least as new as the toolset each module was built with, and most are built elsewhere, so the
// newest of all installations is taken.
export function newestCrtDir(installations: readonly string[], arch: NativeArch): string {
	const dirs = installations.flatMap(installation => {
		const redist = path.join(installation, "VC", "Redist", "MSVC")

		return globSync(`14.*/${arch}/Microsoft.VC*.CRT`, { cwd: redist }).map(dir => ({ dir, redist }))
	})
	const [newest] = dirs.sort((a, b) => b.dir.localeCompare(a.dir, "en", { numeric: true }))

	if (newest === undefined) {
		throw new Error(
			`No ${arch} Visual C++ runtime in ${installations.join(", ") || "any Visual Studio"}; install its ${arch} C++ tools`
		)
	}

	return path.join(newest.redist, newest.dir)
}

// Every Visual Studio with or without the IDE, one that waits for a reboot included.
function visualStudios(): string[] {
	const vswhere = path.join(process.env["ProgramFiles(x86)"] ?? "", "Microsoft Visual Studio", "Installer", "vswhere.exe")
	const result = spawnSync(vswhere, ["-all", "-products", "*", "-property", "installationPath", "-utf8"], { encoding: "utf8" })

	if (result.status !== 0) {
		throw new Error(`${vswhere} failed: ${result.error?.message ?? result.stderr.trim()}`)
	}

	return result.stdout.split(/\r?\n/).filter(line => line.length > 0)
}

export function stageVcRuntime(options: { arch?: NativeArch } = {}): void {
	if (process.platform !== "win32") {
		console.log("stageVcRuntime: not Windows; skipped")

		return
	}

	const installations = visualStudios()

	for (const arch of options.arch === undefined ? ARCHS : [options.arch]) {
		const crtDir = newestCrtDir(installations, arch)

		addVcRuntime(path.join(packageDir, "build", "native", stagedDirName(process.platform, arch)), crtDir, arch)
		console.log(`stageVcRuntime: ${arch} from ${crtDir}`)
	}
}

if (import.meta.main) {
	stageVcRuntime()
}
