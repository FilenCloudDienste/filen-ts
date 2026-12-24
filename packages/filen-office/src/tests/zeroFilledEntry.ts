import { constants, crc32, deflateRawSync } from "node:zlib"
import { bytesSource, memorySink, writeZip, ZipArchive, type ZipPlanItem } from "@filen/office/core/opc"
import type { DeflatedChunks } from "../core/opc/zipWriter"

// A package entry that inflates past the default zip limits and takes almost no room: one flushed run of deflated
// zeros spliced in as often as its size asks for.

const MIB = 1024 * 1024
const RUN_MIB = 4

// The package `zip` with the entry `name` of `mib` MiB of zeros, in place of one it has by that name.
export async function withZeroFilledEntry(zip: Uint8Array, name: string, mib: number): Promise<Uint8Array> {
	const raw = new Uint8Array(RUN_MIB * MIB)
	const run = {
		deflated: new Uint8Array(deflateRawSync(raw, { finishFlush: constants.Z_FULL_FLUSH })),
		crc: crc32(raw),
		size: raw.length
	}
	const runs = Math.ceil(mib / RUN_MIB)
	const bytes: DeflatedChunks = {
		length: runs * raw.length,
		async *pieces() {
			for (let k = 0; k < runs; k++) yield run
		},
		async *chunks() {
			for (let k = 0; k < runs; k++) yield raw
		}
	}
	const archive = await ZipArchive.open(bytesSource(zip))
	const items: ZipPlanItem[] = archive.entries.filter(entry => entry.name !== name).map(entry => ({ kind: "copy", entry }))
	const sink = memorySink()

	await writeZip({ items: [...items, { kind: "data", name, bytes, compress: true }] }, archive, sink)

	return sink.bytes()
}
