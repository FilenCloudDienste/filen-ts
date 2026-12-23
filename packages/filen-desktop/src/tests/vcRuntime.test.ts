import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { peImports } from "../../scripts/peImports.ts"
import { addVcRuntime, missingVcRuntime, newestCrtDir } from "../../scripts/stageVcRuntime.ts"

// A PE32+ image with one section, whose file offset differs from its address, holding both import tables.
function pe(imports: readonly string[], options: { delayed?: readonly string[]; machine?: number } = {}): Buffer {
	const address = 0x1000
	const offset = 0x200
	const image = Buffer.alloc(0x800)
	const optional = 0x58
	let free = 0x200

	image.write("MZ", 0, "latin1")
	image.writeUInt32LE(0x40, 0x3c)
	image.write("PE\0\0", 0x40, "latin1")
	image.writeUInt16LE(options.machine ?? 0x8664, 0x44)
	image.writeUInt16LE(1, 0x46)
	image.writeUInt16LE(0xf0, 0x54)
	image.writeUInt16LE(0x20b, optional)
	image.writeUInt32LE(16, optional + 108)
	image.writeUInt32LE(0x600, optional + 0xf0 + 8)
	image.writeUInt32LE(address, optional + 0xf0 + 12)
	image.writeUInt32LE(0x600, optional + 0xf0 + 16)
	image.writeUInt32LE(offset, optional + 0xf0 + 20)

	const table = (names: readonly string[], directory: number, start: number, bytes: number, nameField: number): void => {
		if (names.length === 0) {
			return
		}

		image.writeUInt32LE(address + start, optional + 112 + directory * 8)

		for (const [index, name] of names.entries()) {
			image.writeUInt32LE(address + free, offset + start + index * bytes + nameField)
			image.write(name, offset + free, "latin1")
			free += name.length + 1
		}
	}

	table(imports, 1, 0, 20, 12)
	table(options.delayed ?? [], 13, 0x100, 32, 4)

	return image
}

describe("peImports", () => {
	it("reads normal and delay-loaded imports", () => {
		expect(peImports(pe(["KERNEL32.dll", "VCRUNTIME140.dll"], { delayed: ["MSVCP140.dll"] }))).toEqual([
			"KERNEL32.dll",
			"VCRUNTIME140.dll",
			"MSVCP140.dll"
		])
		expect(peImports(pe([]))).toEqual([])
	})

	it("refuses what is not a 64-bit PE image", () => {
		const pe32 = pe([])

		pe32.writeUInt16LE(0x10b, 0x58)

		for (const image of [pe32, Buffer.alloc(0), Buffer.from("MZ"), Buffer.alloc(0x100)]) {
			expect(() => peImports(image)).toThrow("not a 64-bit PE image")
		}
	})
})

describe("VC runtime staging", () => {
	let root: string
	let native: string
	let backend: string
	let crt: string

	const write = (dir: string, name: string, image: Buffer): void => {
		mkdirSync(dir, { recursive: true })
		writeFileSync(path.join(dir, name), image)
	}

	beforeEach(() => {
		root = mkdtempSync(path.join(tmpdir(), "vc-runtime-"))
		native = path.join(root, "native")
		backend = path.join(native, "llama", "node_modules", "@node-llama-cpp", "win-x64", "bins", "win-x64")
		crt = path.join(root, "crt")
		write(crt, "vcruntime140.dll", pe(["KERNEL32.dll", "api-ms-win-crt-runtime-l1-1-0.dll"]))
		write(crt, "vcruntime140_1.dll", pe(["VCRUNTIME140.dll"]))
		write(crt, "msvcp140.dll", pe(["VCRUNTIME140.dll", "VCRUNTIME140_1.dll"]))
	})

	afterEach(() => {
		rmSync(root, { recursive: true, force: true })
	})

	it("names the runtime DLLs missing beside each module, and no system DLL", () => {
		write(native, "sdk-rs.node", pe(["KERNEL32.dll", "VCRUNTIME140.dll", "api-ms-win-crt-heap-l1-1-0.dll"]))
		write(native, "filen-cloud-files.exe", pe(["VCRUNTIME140.dll", "MSVCP140.dll"]))
		write(backend, "llama-addon.node", pe(["VCRUNTIME140.dll"]))
		// Another directory's copy is not searched.
		write(root, "vcruntime140.dll", pe([]))
		write(native, "engine.js", Buffer.from("not a module"))

		expect(missingVcRuntime(native).sort()).toEqual(
			[path.join(native, "msvcp140.dll"), path.join(native, "vcruntime140.dll"), path.join(backend, "vcruntime140.dll")].sort()
		)
	})

	it("finds nothing missing where the DLLs are, in any spelling, or where there is no directory", () => {
		write(native, "sdk-rs.node", pe(["vcruntime140.dll"]))
		write(native, "VCRUNTIME140.DLL", pe([]))

		expect(missingVcRuntime(native)).toEqual([])
		expect(missingVcRuntime(path.join(root, "none"))).toEqual([])
	})

	it("copies what each directory's modules import, and what the copies import themselves", () => {
		write(native, "sdk-rs.node", pe(["VCRUNTIME140.dll"]))
		write(backend, "llama-addon.node", pe(["MSVCP140.dll"]))
		addVcRuntime(native, crt, "x64")

		expect(missingVcRuntime(native)).toEqual([])
		expect(readdirSync(native).sort()).toEqual(["llama", "sdk-rs.node", "vcruntime140.dll"])
		expect(readdirSync(backend).sort()).toEqual(["llama-addon.node", "msvcp140.dll", "vcruntime140.dll", "vcruntime140_1.dll"])
		expect(readFileSync(path.join(backend, "msvcp140.dll"))).toEqual(readFileSync(path.join(crt, "msvcp140.dll")))
	})

	it("fails on a DLL the redistributable lacks or has for another architecture", () => {
		write(native, "sdk-rs.node", pe(["VCRUNTIME140D.dll"]))
		expect(() => addVcRuntime(native, crt, "x64")).toThrow("vcruntime140d.dll")

		write(native, "sdk-rs.node", pe(["VCRUNTIME140.dll"]))
		expect(() => addVcRuntime(native, crt, "arm64")).toThrow("not arm64")
	})

	it("takes the newest redistributable that has the architecture", () => {
		const enterprise = path.join(root, "Enterprise")
		const buildTools = path.join(root, "BuildTools")
		const redist = (installation: string, version: string, ...rest: string[]): string => {
			const dir = path.join(installation, "VC", "Redist", "MSVC", version, ...rest)

			mkdirSync(dir, { recursive: true })

			return dir
		}

		redist(enterprise, "14.9.1", "x64", "Microsoft.VC145.CRT")
		const x64 = redist(enterprise, "14.52.37029", "x64", "Microsoft.VC145.CRT")
		redist(enterprise, "14.52.37029", "x64", "Microsoft.VC145.OpenMP")
		redist(enterprise, "14.52.37029", "debug_nonredist", "arm64", "Microsoft.VC145.DebugCRT")
		redist(enterprise, "v145", "x64", "Microsoft.VC145.CRT")
		const arm64 = redist(buildTools, "14.44.35112", "arm64", "Microsoft.VC143.CRT")

		expect(newestCrtDir([buildTools, enterprise], "x64")).toBe(x64)
		expect(newestCrtDir([enterprise, buildTools], "arm64")).toBe(arm64)
		expect(() => newestCrtDir([enterprise], "arm64")).toThrow("arm64")
	})
})
