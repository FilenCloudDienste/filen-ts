// The DLL names a 64-bit PE image imports, normal and delay-loaded, in the spelling the image has. Throws for anything
// else, so a check never passes a file it could not read.

const PE32_PLUS = 0x20b
// A section header, and the import and delay-import descriptors: size, and where each holds its DLL name's RVA. The
// tables are data directories 1 and 13.
const SECTION_BYTES = 40
const TABLES = [
	{ directory: 1, bytes: 20, name: 12 },
	{ directory: 13, bytes: 32, name: 4 }
]

export function peImports(image: Buffer): string[] {
	const pe = image.length >= 0x40 && image.toString("latin1", 0, 2) === "MZ" ? image.readUInt32LE(0x3c) : -1

	if (
		pe < 0 ||
		pe + 26 > image.length ||
		image.toString("latin1", pe, pe + 4) !== "PE\0\0" ||
		image.readUInt16LE(pe + 24) !== PE32_PLUS
	) {
		throw new Error("not a 64-bit PE image")
	}

	const optional = pe + 24
	const sections = optional + image.readUInt16LE(pe + 20)
	const sectionCount = image.readUInt16LE(pe + 6)
	const directoryCount = image.readUInt32LE(optional + 108)

	const offsetOf = (rva: number): number => {
		for (let header = sections; header < sections + sectionCount * SECTION_BYTES; header += SECTION_BYTES) {
			const start = image.readUInt32LE(header + 12)

			if (rva >= start && rva < start + image.readUInt32LE(header + 16)) {
				return rva - start + image.readUInt32LE(header + 20)
			}
		}

		throw new Error(`no section holds address 0x${rva.toString(16)}`)
	}

	const names: string[] = []

	for (const { directory, bytes, name } of TABLES) {
		const table = directory < directoryCount ? image.readUInt32LE(optional + 112 + directory * 8) : 0

		if (table === 0) {
			continue
		}

		// An all-zero descriptor ends the table.
		for (let entry = offsetOf(table); image.readUInt32LE(entry + name) !== 0; entry += bytes) {
			const start = offsetOf(image.readUInt32LE(entry + name))

			names.push(image.toString("latin1", start, image.indexOf(0, start)))
		}
	}

	return names
}
