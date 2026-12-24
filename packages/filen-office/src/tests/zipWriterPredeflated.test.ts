import { constants, crc32 as nodeCrc32, deflateRawSync, inflateRawSync } from "node:zlib"
import { unzipSync } from "fflate"
import { describe, expect, it } from "vitest"
import { ZipArchive, ZipError, bytesSource, memorySink, writeZip, type ZipPlanItem } from "@filen/office/core/opc"
import { SyncDeflate } from "../core/opc/zipWriter"

type Piece = Uint8Array | { readonly deflated: Uint8Array; readonly crc: number; readonly size: number; readonly final?: boolean }

// What a pre-deflating producer hands the writer: a fresh stream per piece, ending in a sync flush.
function predeflated(raw: Uint8Array): Piece {
	return { deflated: deflateRawSync(raw, { finishFlush: constants.Z_SYNC_FLUSH }), crc: nodeCrc32(raw), size: raw.length }
}

function markup(seed: number, size: number): Uint8Array {
	let xml = ""

	for (let k = 0; xml.length < size; k++) xml += `<w:p><w:r><w:t>Paragraph ${seed}.${k} Ж ${(k * 7919) % 104729}</w:t></w:r></w:p>`

	return new TextEncoder().encode(xml.slice(0, size))
}

function joined(raws: readonly Uint8Array[]): Uint8Array {
	const out = new Uint8Array(raws.reduce((size, raw) => size + raw.length, 0))
	let at = 0

	for (const raw of raws) {
		out.set(raw, at)
		at += raw.length
	}

	return out
}

// Content whose raw form (chunks) must not be read when it is deflated: that is the work the pieces spare.
function content(pieces: readonly Piece[], raws: readonly Uint8Array[], length = joined(raws).length) {
	return {
		length,
		chunks: async function* (): AsyncGenerator<Uint8Array> {
			yield* raws
		},
		pieces: async function* (): AsyncGenerator<Piece> {
			yield* pieces
		}
	}
}

// Runs of small values between runs of zeros, `lead` zeros first.
function sparse(lead: number, seed: number): Uint8Array {
	const out = new Uint8Array(6000)
	const below = random(seed)

	for (let at = lead; at < out.length; at += 1 + below(120)) {
		for (let run = 1 + below(6); run > 0 && at < out.length; run--) out[at++] = 1 + below(3)
	}

	return out
}

// Content whose first bytes come back again and again, each time after a run of zeros.
function reopening(seed: number): Uint8Array {
	const out = new Uint8Array(400)
	const below = random(seed)
	const head = Uint8Array.from({ length: 6 + below(8) }, () => 1 + below(3))

	for (let at = 0; at + head.length <= out.length; at += head.length + 4 + below(60)) out.set(head, at)

	return out
}

function random(seed: number): (limit: number) => number {
	let state = seed

	return limit => (state = (state * 48271) % 2147483647) % limit
}

async function zipOf(items: readonly ZipPlanItem[], forceZip64 = false, level?: 0 | 1 | 6): Promise<Uint8Array> {
	const sink = memorySink()

	await writeZip({ items }, null, sink, { forceZip64, ...(level === undefined ? {} : { level }) })

	return sink.bytes()
}

async function readBoth(zip: Uint8Array, name: string): Promise<{ fflate: Uint8Array | undefined; own: Uint8Array; crc: number }> {
	const archive = await ZipArchive.open(bytesSource(zip))
	const entry = archive.get(name)

	if (entry === undefined) throw new Error(`no entry ${name}`)

	return { fflate: unzipSync(zip)[name], own: await archive.read(entry), crc: entry.crc32 }
}

// Each mixing case deflates megabytes through every split point: seconds of work, given room on a loaded machine.
describe("writeZip with pre-deflated pieces", () => {
	it("splices a single pre-deflated piece into a valid entry with its CRC and sizes", async () => {
		const raw = markup(1, 300_000)
		const bytes = content([predeflated(raw)], [raw])
		let chunksRead = false
		const zip = await zipOf([
			{
				kind: "data",
				name: "word/document.xml",
				bytes: { ...bytes, chunks: () => ((chunksRead = true), bytes.chunks()) },
				compress: true
			}
		])
		const read = await readBoth(zip, "word/document.xml")

		expect(chunksRead).toBe(false)
		expect(read.fflate).toEqual(raw)
		expect(read.own).toEqual(raw)
		expect(read.crc).toBe(nodeCrc32(raw))
	})

	it("mixes raw and pre-deflated pieces in one deflate stream, ending on either kind", async () => {
		const [a, b, c, d, e, f] = [
			markup(2, 70_000),
			markup(3, 262_144),
			markup(4, 5),
			markup(5, 262_144),
			markup(6, 100_000),
			markup(7, 1)
		]
		const raws = [a, b, c, d, e, f]
		const endsRaw: Piece[] = [a, predeflated(b), c, predeflated(d), predeflated(e), f]
		const endsDeflated = endsRaw.slice(0, 5)
		const zip = await zipOf([
			{ kind: "data", name: "raw-end.xml", bytes: content(endsRaw, raws), compress: true },
			{ kind: "data", name: "deflated-end.xml", bytes: content(endsDeflated, raws.slice(0, 5)), compress: true }
		])

		for (const [name, expected] of [
			["raw-end.xml", joined(raws)],
			["deflated-end.xml", joined(raws.slice(0, 5))]
		] as const) {
			const read = await readBoth(zip, name)

			expect(read.fflate).toEqual(expected)
			expect(read.own).toEqual(expected)
			expect(read.crc).toBe(nodeCrc32(expected))
		}
	}, 30_000)

	it("ends a raw run before a pre-deflated piece on a byte boundary, wherever its last bit falls", async () => {
		const piece = markup(12, 3000)

		for (const level of [0, 1, 6] as const) {
			for (let size = 1; size < 400_000; size = Math.floor(size * 1.6) + 1) {
				const raw = markup(13, size)
				const zip = await zipOf(
					[{ kind: "data", name: "run.xml", bytes: content([raw, predeflated(piece)], [raw, piece]), compress: true }],
					false,
					level
				)

				expect(unzipSync(zip)["run.xml"]).toEqual(joined([raw, piece]))
			}
		}
	}, 30_000)

	it("ends a stored (level 0) deflate stream on a sync flush that other deflated content can follow", () => {
		for (const size of [0, 1, 65_535, 65_536, 140_000]) {
			const raw = markup(14, size)
			const stream = new SyncDeflate(0)

			stream.push(raw.subarray(0, size >> 1))
			stream.push(raw.subarray(size >> 1))

			const { parts, size: length } = stream.end(false)
			const flushed = joined(parts)

			expect(flushed.length).toBe(length)
			expect(Array.from(flushed.subarray(-5))).toEqual([0, 0, 0, 0xff, 0xff])
			expect(inflateRawSync(joined([flushed, new Uint8Array([0x03, 0x00])]))).toEqual(Buffer.from(raw))
		}
	})

	it("stores such content raw when the entry is not compressed", async () => {
		const raw = markup(8, 90_000)
		const zip = await zipOf([{ kind: "data", name: "stored.xml", bytes: content([predeflated(raw)], [raw]), compress: false }])
		const read = await readBoth(zip, "stored.xml")

		expect(read.own).toEqual(raw)
		expect(read.crc).toBe(nodeCrc32(raw))
	})

	it("writes pre-deflated pieces under ZIP64 fields", async () => {
		const [first, second] = [markup(9, 200_000), markup(10, 50_000)]
		const raws = [first, second]
		const zip = await zipOf(
			[{ kind: "data", name: "big.xml", bytes: content([predeflated(first), second], raws), compress: true }],
			true
		)
		const read = await readBoth(zip, "big.xml")

		expect(read.fflate).toEqual(joined(raws))
		expect(read.own).toEqual(joined(raws))
	})

	it("ends an entry on a final piece as it is, after raw content or alone", async () => {
		const [lead, tail] = [markup(15, 40_000), markup(16, 120_000)]
		const whole = new Uint8Array(deflateRawSync(tail))
		const final: Piece = { deflated: whole, crc: nodeCrc32(tail), size: tail.length, final: true }
		const zip = await zipOf([
			{ kind: "data", name: "alone.xml", bytes: content([final], [tail]), compress: true },
			{ kind: "data", name: "after.xml", bytes: content([lead, final], [lead, tail]), compress: true }
		])
		const archive = await ZipArchive.open(bytesSource(zip))
		const alone = archive.get("alone.xml")

		if (alone === undefined) throw new Error("no entry alone.xml")

		// Nothing appended: the stream is the entry's data byte for byte.
		expect(await archive.raw(alone)).toEqual(whole)

		for (const [name, expected] of [
			["alone.xml", tail],
			["after.xml", joined([lead, tail])]
		] as const) {
			const read = await readBoth(zip, name)

			expect(read.fflate).toEqual(expected)
			expect(read.own).toEqual(expected)
			expect(read.crc).toBe(nodeCrc32(expected))
		}
	})

	it("refuses content after a final piece", async () => {
		const [tail, more] = [markup(17, 1000), markup(18, 10)]
		const final: Piece = { deflated: deflateRawSync(tail), crc: nodeCrc32(tail), size: tail.length, final: true }
		const error = await zipOf([{ kind: "data", name: "after.xml", bytes: content([final, more], [tail, more]), compress: true }]).catch(
			(caught: unknown) => caught
		)

		expect(error).toBeInstanceOf(ZipError)
		expect((error as ZipError).code).toBe("corrupt")
	})

	it("refuses pieces that do not add up to the declared length", async () => {
		const raw = markup(11, 1000)
		const error = await zipOf([
			{ kind: "data", name: "short.xml", bytes: content([predeflated(raw)], [raw], 1001), compress: true }
		]).catch((caught: unknown) => caught)

		expect(error).toBeInstanceOf(ZipError)
		expect((error as ZipError).code).toBe("corrupt")
	})
})

// A back-reference must not reach before the stream's first byte, which runs of zeros provoke when the deflater's
// window starts zeroed; node's zlib refuses one, some readers do not.
describe("deflate streams over content with runs of zeros", () => {
	const raws = [0, 4, 16, 64].flatMap(lead => Array.from({ length: 20 }, (_, k) => sparse(lead, k + 1)))

	raws.push(...Array.from({ length: 60 }, (_, k) => reopening(k + 1)))

	async function inflated(zip: Uint8Array, names: readonly string[]): Promise<Uint8Array[]> {
		const archive = await ZipArchive.open(bytesSource(zip))

		return Promise.all(
			names.map(async name => {
				const entry = archive.get(name)

				if (entry === undefined) throw new Error(`no entry ${name}`)

				return new Uint8Array(inflateRawSync(await archive.raw(entry)))
			})
		)
	}

	it("writes joined bytes deflated in slices as valid entries", async () => {
		const sink = memorySink()
		const names = raws.map((_, k) => `joined${k}.bin`)

		await writeZip({ items: raws.map((bytes, k) => ({ kind: "data", name: names[k] ?? "", bytes, compress: true })) }, null, sink, {
			slicing: { pause: () => Promise.resolve(), sliceMs: 1e9, now: () => 0 }
		})

		expect(await inflated(sink.bytes(), names)).toEqual(raws)
	})

	it("writes content given in pieces as valid entries", async () => {
		const names = raws.map((_, k) => `pieces${k}.bin`)
		const zip = await zipOf(
			raws.map((raw, k) => ({
				kind: "data",
				name: names[k] ?? "",
				bytes: {
					length: raw.length,
					chunks: async function* (): AsyncGenerator<Uint8Array> {
						yield raw.subarray(0, 150)
						yield raw.subarray(150)
					}
				},
				compress: true
			}))
		)

		expect(await inflated(zip, names)).toEqual(raws)
	})

	it("ends such a stream on a sync flush or a final block", () => {
		for (const level of [1, 6] as const) {
			for (const raw of raws) {
				for (const final of [false, true]) {
					const stream = new SyncDeflate(level)

					stream.push(raw)

					const flushed = joined([...stream.end(final).parts, ...(final ? [] : [new Uint8Array([0x03, 0x00])])])

					expect(new Uint8Array(inflateRawSync(flushed))).toEqual(raw)
				}
			}
		}
	})
})
